 'use strict';

/**
 * HTTP boundary for per-document access control.
 *
 * - `enforcePadPageAccess()` is called by the pad / timeslider page routes
 *   before the editor HTML is rendered.
 * - `POST /p/:pad/access` accepts the reviewer password (form or JSON),
 *   verifies it against the current atomic policy snapshot and sets a
 *   revision-bound grant cookie.
 * - `GET /p/:pad/access` is a JSON verification endpoint for integrations and
 *   tests (password via `accessPassword`/`password` query or the grant
 *   cookie).
 *
 * Denials are explicit: wrong password and expired policies produce HTTP 403
 * with a stable `reason`; a first visit without credentials gets the password
 * gate page (HTTP 200).
 */

import express from 'express';
import log4js from 'log4js';
import {sanitizeProxyPath} from '../../utils/sanitizeProxyPath';
import {readCookieFromHeader} from '../../utils/socketOrigin';

const pac = require('../../utils/PadAccessControl');
const readOnlyManager = require('../../db/ReadOnlyManager').default ??
    require('../../db/ReadOnlyManager');
const settings = require('../../utils/Settings').default ?? require('../../utils/Settings');

const logger = log4js.getLogger('padAccess');

const PASSWORD_QUERY_KEYS = ['accessPassword', 'access_password', 'password', 'pw'];

const isEnabled = (): boolean => (settings?.padAccessControl?.enabled ?? true) !== false;

const escapeHtml = (value: unknown): string => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Maps a read-only alias pad ID to the real pad ID the policy is keyed by. */
const resolveRealPadId = async (padId: string): Promise<string> => {
  try {
    if (readOnlyManager.isReadOnlyId(padId)) {
      const real = await readOnlyManager.getPadId(padId);
      if (typeof real === 'string' && real.length > 0) return real;
    }
  } catch (err: any) {
    logger.warn(`could not resolve read-only pad id ${padId}: ${err?.message || err}`);
  }
  return padId;
};

const wantsJson = (req: any): boolean => {
  if (req.query?.json === '1' || req.query?.format === 'json') return true;
  const accept: string = req.headers?.accept || '';
  if (accept.includes('application/json') && !accept.includes('text/html')) return true;
  if (typeof req.accepts === 'function') {
    return req.accepts(['json', 'html']) === 'json';
  }
  return false;
};

/** Extracts the presented credential from query, JSON/form body, the grant
 *  cookie or HTTP Basic auth. */
export const credentialFromRequest = (req: any, padId: string): { password?: string, grant?: string } => {
  const out: { password?: string, grant?: string } = {};
  const query = req.query || {};
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  for (const key of PASSWORD_QUERY_KEYS) {
    const candidate = query[key] ?? body[key];
    if (typeof candidate === 'string' && candidate.length > 0) {
      out.password = candidate;
      break;
    }
  }

  const cookieName = pac.grantCookieName(padId);
  let grant: string | null = null;
  if (req.cookies && typeof req.cookies[cookieName] === 'string') {
    grant = req.cookies[cookieName];
  } else {
    grant = readCookieFromHeader(req.headers?.cookie, cookieName);
  }
  if (grant) out.grant = grant;

  // HTTP Basic: the password part is the document password; the username is
  // ignored (it may be the pad id or arbitrary).
  const authHeader: string = req.headers?.authorization || '';
  if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      const basicPassword = separator >= 0 ? decoded.slice(separator + 1) : decoded;
      if (basicPassword.length > 0) out.password = basicPassword;
    } catch {
      // Malformed Basic header: ignore; the normal gate handles missing creds.
    }
  }

  return out;
};

/** Strips password parameters from a redirect target and guarantees the
 *  target is a same-origin path (no protocol-relative or absolute URLs). */
const safeNextPath = (rawNext: unknown, fallback: string): string => {
  const candidate = typeof rawNext === 'string' && rawNext.startsWith('/') && !rawNext.startsWith('//')
      ? rawNext : fallback;
  try {
    const url = new URL(candidate, 'http://pad.invalid');
    for (const key of PASSWORD_QUERY_KEYS) url.searchParams.delete(key);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
};

const cookieMaxAgeMs = (decision: any): number | undefined => {
  const ttlHours = settings?.padAccessControl?.grantCookieTtlHours;
  const hours = typeof ttlHours === 'number' && Number.isFinite(ttlHours) ? ttlHours : 12;
  if (hours <= 0) return undefined; // session cookie
  const configured = hours * 60 * 60 * 1000;
  if (typeof decision.expiresAt === 'number') {
    const remaining = decision.expiresAt - Date.now();
    return remaining > 0 ? Math.min(configured, remaining) : configured;
  }
  return configured;
};

const setGrantCookie = (req: any, res: any, padId: string, decision: any): void => {
  if (decision.revision == null) return;
  const token = pac.createGrantToken(padId, decision.revision, decision.expiresAt);
  res.cookie(pac.grantCookieName(padId), token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: cookieMaxAgeMs(decision),
    secure: !!req.secure,
  });
};

/** Self-contained password gate. The page has no dependency on the legacy
 *  editor bundle so it renders even when static assets are unavailable. */
const renderGatePage = (
    req: any, res: any, rawPadId: string, padId: string, decision: any, nextPath: string,
): void => {
  const proxyPath = sanitizeProxyPath(req);
  const action = `${proxyPath}/p/${encodeURIComponent(rawPadId)}/access`;
  const denied = decision.reason === 'wrong_password' || decision.reason === 'expired';
  const banner = decision.reason === 'expired'
      ? 'This document’s access validity period has ended. Please contact the sender for a new link.'
      : decision.reason === 'wrong_password'
        ? 'The password you entered is incorrect. Please try again.'
        : decision.reason === 'invalid_grant'
          ? 'Your previous access grant was revoked because the password or validity settings changed. Please enter the current password.'
          : 'This document is protected. Enter the access password shared by the sender to continue.';
  const status = denied ? 403 : 200;
  const title = decision.reason === 'expired' ? 'Link expired' : 'Document password';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)} - Etherpad</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         background:#f4f6f8; color:#1f2933; padding:24px; }
  .card { width:100%; max-width:420px; background:#fff; border:1px solid #e4e7eb; border-radius:12px;
          padding:32px; box-shadow:0 10px 30px rgba(31,41,51,.10); }
  h1 { font-size:20px; margin:0 0 8px; }
  p.lead { margin:0 0 20px; font-size:14px; line-height:1.5; color:#52606d; }
  .banner { border-radius:8px; padding:10px 12px; font-size:13px; line-height:1.45; margin-bottom:16px; }
  .banner.error { background:#fdecea; border:1px solid #f5c6c0; color:#8a1c10; }
  .banner.info { background:#e8f1fb; border:1px solid #c3d9f2; color:#174a7c; }
  label { display:block; font-size:13px; font-weight:600; margin-bottom:6px; }
  input[type=password] { width:100%; padding:11px 12px; font-size:15px; border:1px solid #cbd2d9;
          border-radius:8px; outline:none; }
  input[type=password]:focus { border-color:#2b6cb0; box-shadow:0 0 0 3px rgba(43,108,176,.18); }
  button { margin-top:18px; width:100%; padding:12px; font-size:15px; font-weight:600; color:#fff;
          background:#2b6cb0; border:0; border-radius:8px; cursor:pointer; }
  button:hover { background:#245a94; }
  .foot { margin-top:18px; text-align:center; font-size:12px; color:#7b8794; }
  .foot a { color:#2b6cb0; text-decoration:none; }
  @media (prefers-color-scheme: dark) {
    body { background:#101820; color:#e4e7eb; }
    .card { background:#1b2632; border-color:#2d3a48; }
    p.lead, .foot { color:#9aa5b1; }
    input[type=password] { background:#101820; color:#e4e7eb; border-color:#3e4c59; }
  }
</style>
</head>
<body>
  <main class="card" role="main">
    <h1>${escapeHtml(title)}</h1>
    <p class="lead">${escapeHtml(banner)}</p>
    ${denied ? `<div class="banner error" role="alert">${escapeHtml(decision.message || banner)}</div>` : ''}
    <form method="post" action="${escapeHtml(action)}" autocomplete="off">
      <input type="hidden" name="next" value="${escapeHtml(nextPath)}">
      <label for="pad-access-password">Access password</label>
      <input id="pad-access-password" name="password" type="password" required autofocus
             autocomplete="current-password" aria-describedby="pad-access-help">
      <button type="submit">Open document</button>
    </form>
    <p class="foot" id="pad-access-help">Protected document &middot; access is checked on every visit</p>
  </main>
</body>
</html>`;
  res.status(status).set('Content-Type', 'text/html; charset=utf-8').send(html);
};

const sendDecisionJson = (res: any, decision: any, status?: number): void => {
  const httpStatus = status ?? (decision.allowed ? 200 : 403);
  res.status(httpStatus).json({
    code: decision.allowed ? 0 : 403,
    message: decision.message,
    data: decision,
    ...decision,
  });
};

/**
 * Page-route gate. Returns true when the request may continue to the pad
 * renderer; when it returns false the response has already been sent.
 */
export const enforcePadPageAccess = async (req: any, res: any): Promise<boolean> => {
  if (!isEnabled()) return true;
  const rawPadId: string = req.params?.pad ?? (req.path?.match(/^\/p\/([^/]+)/) || [])[1] ?? '';
  if (!rawPadId) return true; // Let the core route produce its normal 404/handling.
  // Express already decodes route params; the regex fallback may still be
  // percent-encoded, so decode only that path.
  const padId = await resolveRealPadId(
      req.params?.pad != null ? rawPadId : decodeURIComponentSafe(rawPadId));
  const credentials = credentialFromRequest(req, padId);
  const decision = pac.checkAccess(padId, credentials);

  if (decision.allowed) {
    if (credentials.password != null && decision.authenticatedBy === 'password') {
      setGrantCookie(req, res, padId, decision);
    }
    req.padAccessDecision = decision;
    req.padAccessPadId = padId;
    return true;
  }

  const fallbackNext = `${sanitizeProxyPath(req)}/p/${encodeURIComponent(rawPadId)}`;
  const nextPath = safeNextPath(req.query?.next ?? req.originalUrl, fallbackNext);

  if (wantsJson(req)) {
    sendDecisionJson(res, decision);
    return false;
  }
  renderGatePage(req, res, rawPadId, padId, decision, nextPath);
  return false;
};

const decodeURIComponentSafe = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Handles both the form submission and JSON verification at /p/:pad/access. */
const handleAccessSubmission = async (req: any, res: any): Promise<void> => {
  if (!isEnabled()) {
    return res.redirect(303, `${sanitizeProxyPath(req)}/p/${encodeURIComponent(req.params.pad)}`);
  }
  const rawPadId = req.params.pad;
  const padId = await resolveRealPadId(rawPadId);
  const credentials = credentialFromRequest(req, padId);
  const decision = pac.checkAccess(padId, credentials);
  const contentType: string = (req.headers?.['content-type'] || '').toLowerCase();
  const isFormPost = contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data');
  // GET /p/:pad/access is the JSON verification endpoint. For POST, honor
  // the body encoding: browser forms (urlencoded/multipart) get the
  // redirect/gate flow; JSON API clients get the decision document.
  const wantsJsonResponse = req.method === 'GET' ||
      (!isFormPost && (contentType.includes('application/json') || wantsJson(req)));

  if (decision.allowed) {
    if (credentials.password != null || decision.authenticatedBy === 'password') {
      setGrantCookie(req, res, padId, decision);
    }
    if (wantsJsonResponse) {
      sendDecisionJson(res, decision, 200);
      return;
    }
    const fallbackNext = `${sanitizeProxyPath(req)}/p/${encodeURIComponent(rawPadId)}`;
    const nextPath = safeNextPath(req.body?.next ?? req.query?.next, fallbackNext);
    return res.redirect(303, nextPath);
  }

  if (wantsJsonResponse) {
    sendDecisionJson(res, decision);
    return;
  }
  const fallbackNext = `${sanitizeProxyPath(req)}/p/${encodeURIComponent(rawPadId)}`;
  const nextPath = safeNextPath(req.body?.next ?? req.query?.next ?? req.originalUrl, fallbackNext);
  renderGatePage(req, res, rawPadId, padId, decision, nextPath);
};

export const expressCreateServer = (_hookName: string, args: any): void => {
  const app = args?.app;
  if (app == null || typeof app.get !== 'function') return;

  // JSON bodies are already parsed globally by apicalls' express.json();
  // urlencoded forms need their own parser for this route.
  const urlencoded = express.urlencoded({extended: false});
  app.post('/p/:pad/access', urlencoded, (req: any, res: any, next: Function) => {
    handleAccessSubmission(req, res).catch((err: unknown) => next(err));
  });
  app.get('/p/:pad/access', (req: any, res: any, next: Function) => {
    handleAccessSubmission(req, res).catch((err: unknown) => next(err));
  });

  // Warm the persisted policy index shortly after boot; failures are handled
  // inside the core module.
  pac.loadPersistedPolicies().catch((err: unknown) => {
    logger.warn(`policy load failed: ${(err as Error)?.message || err}`);
  });
};

export default {
  enforcePadPageAccess,
  expressCreateServer,
  credentialFromRequest,
};

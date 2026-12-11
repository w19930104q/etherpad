'use strict';

/**
 * Pad full-text search service.
 *
 * Enabled via settings.json:
 *
 *   "search": {
 *     "fullTextEnabled": true
 *   }
 *
 * When enabled, an in-memory inverted index (see FullTextIndex.ts) is kept in
 * sync with pad content through the padCreate/padUpdate/padRemove hooks, so
 * freshly saved text is searchable as soon as the save returns and deleted
 * pads stop matching immediately. On startup the index is built from the
 * existing pads in the background (batched, yielding to the event loop
 * between batches) so that indexing does not delay editing or saving.
 *
 * Query endpoint: GET /api/search?q=<text>&offset=0&limit=20
 *
 * The query is treated as a phrase. The index narrows down candidates via
 * term intersection; for multi-term queries the exact (case-insensitive)
 * phrase match is then verified against the candidates' current text read
 * from the database. Verification is lazy: candidates are checked in small
 * batches, only until enough matches are found to fill the requested page,
 * so even a query matching thousands of pads stays fast and uses little
 * memory. A single-term query needs no verification at all — the index is
 * exact for single terms — so only the pads on the requested page are read
 * (to extract snippets). The index itself never stores pad text.
 *
 * Because of lazy verification, `total` in the response is exact whenever
 * every candidate was checked (`totalExact: true`); otherwise it is the
 * number of index candidates, an upper bound on the true count
 * (`totalExact: false`).
 *
 * Access is restricted the same way as the HTTP API: a valid API key, an
 * admin JWT (same validation as APIHandler), or an authenticated admin web
 * session.
 */

import crypto from 'node:crypto';
import log4js from 'log4js';
import {jwtVerify} from 'jose';
import FullTextIndex, {tokenize} from './FullTextIndex';
import settings from '../utils/Settings';
import {apikey} from '../handler/APIKeyHandler';
import {publicKeyExported} from '../security/OAuth2Provider';
import {isApiTokenAuthorized} from '../security/OidcProviderSecurity';

const db = require('../db/DB');
const padManager = require('../db/PadManager');

const logger = log4js.getLogger('search');

type SearchSettings = {
  fullTextEnabled?: boolean;
  snippetContext?: number;
  maxSnippetsPerPad?: number;
  maxLimit?: number;
  maxQueryLength?: number;
};

const searchSettings = (): SearchSettings =>
  ((settings as any).search ?? {}) as SearchSettings;

const isEnabled = () => searchSettings().fullTextEnabled === true;

const index = new FullTextIndex();

// Initial-build progress, reported in responses so clients can tell partial
// results from complete ones while the index is warming up.
let building = false;
let buildIndexed = 0;
let buildTotal = 0;
let stopRequested = false;

// Pads touched by hooks while the initial build is running. Reconciled after
// each build pass so a pad saved during the scan cannot be left with a stale
// (or missing) index entry.
const touchedDuringBuild = new Set<string>();

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

const indexPadFromRecord = (padId: string, record: any) => {
  const text = record != null && record.atext != null ? record.atext.text : null;
  if (typeof text === 'string') {
    index.addDocument(padId, text);
  } else {
    // No pad record (deleted): make sure it is not in the index.
    index.removeDocument(padId);
  }
};

const buildIndex = async () => {
  building = true;
  buildIndexed = 0;
  buildTotal = 0;
  try {
    const {padIDs} = await padManager.listAllPads();
    buildTotal = padIDs.length;
    const BATCH = 100;
    for (let i = 0; i < padIDs.length; i += BATCH) {
      if (stopRequested) return;
      const batch = padIDs.slice(i, i + BATCH);
      await Promise.all(batch.map(async (padId: string) => {
        try {
          indexPadFromRecord(padId, await db.get(`pad:${padId}`));
        } catch (err: any) {
          logger.warn(`failed to index pad ${padId}: ${err && err.message}`);
        }
      }));
      buildIndexed = Math.min(i + BATCH, padIDs.length);
      // Yield between batches so indexing never blocks editing or saving.
      await yieldToEventLoop();
    }
    // Reconcile pads that changed while the scan was running. Bounded
    // iterations: under a constant edit stream we stop retrying and let the
    // regular padUpdate hooks keep those pads fresh from here on.
    for (let round = 0; round < 10 && touchedDuringBuild.size > 0 && !stopRequested; round++) {
      const pending = [...touchedDuringBuild];
      touchedDuringBuild.clear();
      await Promise.all(pending.map(async (padId: string) => {
        try {
          indexPadFromRecord(padId, await db.get(`pad:${padId}`));
        } catch (err: any) {
          logger.warn(`failed to re-index pad ${padId}: ${err && err.message}`);
        }
      }));
      await yieldToEventLoop();
    }
    touchedDuringBuild.clear();
    logger.info(`full-text index built: ${index.documentCount} pads, ${index.termCount} terms`);
  } finally {
    building = false;
  }
};

const reindexHook = (hookName: string, context: any) => {
  if (!isEnabled()) return;
  const pad = context.pad;
  const padId: string = pad != null ? pad.id : context.padId;
  if (padId == null || pad == null || pad.atext == null) return;
  if (building) touchedDuringBuild.add(padId);
  // Synchronous in-memory index update (sub-millisecond for typical pads).
  // Runs after the revision has been persisted, so by the time the save
  // returns the new content is searchable.
  index.addDocument(padId, pad.atext.text);
};

exports.padCreate = reindexHook;
exports.padUpdate = reindexHook;

exports.padRemove = (hookName: string, context: any) => {
  if (!isEnabled()) return;
  const pad = context.pad;
  const padId: string = pad != null ? pad.id : context.padId;
  if (padId == null) return;
  if (building) touchedDuringBuild.delete(padId);
  index.removeDocument(padId);
};

type Snippet = {
  text: string;
  // Offsets of the match within `text`, for client-side highlighting.
  matchStart: number;
  matchEnd: number;
};

/**
 * Finds occurrences of `queryLower` in `text` (case-insensitive) and returns
 * up to `maxSnippets` context windows around them.
 *
 * Matching is done on the lowercased text; offsets are used against the
 * original text. For the overwhelming majority of inputs lowercase and
 * original offsets line up 1:1; a few exotic Unicode code points change
 * length when lowercased, which can shift the snippet window slightly for
 * text containing them.
 */
const findSnippets = (
    text: string, queryLower: string, context: number, maxSnippets: number): Snippet[] => {
  const lowerText = text.toLowerCase();
  const snippets: Snippet[] = [];
  let pos = 0;
  while (snippets.length < maxSnippets) {
    const hit = lowerText.indexOf(queryLower, pos);
    if (hit < 0) break;
    const start = Math.max(0, hit - context);
    const end = Math.min(text.length, hit + queryLower.length + context);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    snippets.push({
      text: prefix + text.slice(start, end) + suffix,
      matchStart: prefix.length + (hit - start),
      matchEnd: prefix.length + (hit - start) + queryLower.length,
    });
    pos = hit + queryLower.length;
  }
  return snippets;
};

const isAuthorized = async (req: any): Promise<boolean> => {
  // Admin web session (same privilege the admin pad list requires).
  if (req.session != null && req.session.user != null && req.session.user.is_admin === true) {
    return true;
  }
  // API key, compared in constant time (same semantics as APIHandler).
  if (apikey != null && apikey.trim().length > 0) {
    const providedKey = req.query.apikey ?? req.query.api_key ??
      (typeof req.headers.authorization === 'string' &&
       !req.headers.authorization.startsWith('Bearer ')
        ? req.headers.authorization : '');
    const provided = Buffer.from(String(providedKey), 'utf8');
    const want = Buffer.from(apikey.trim(), 'utf8');
    if (provided.length === want.length && crypto.timingSafeEqual(provided, want)) return true;
  }
  // Admin JWT (same validation as APIHandler).
  const authz = req.headers.authorization;
  if (typeof authz === 'string' && publicKeyExported != null) {
    try {
      const {payload} = await jwtVerify(
          authz.replace('Bearer ', ''), publicKeyExported, {algorithms: ['RS256']});
      const clientIds: string[] = (settings as any).sso != null &&
          Array.isArray((settings as any).sso.clients)
        ? (settings as any).sso.clients.map((c: {client_id: string}) => c.client_id) : [];
      if (isApiTokenAuthorized(payload, clientIds)) return true;
    } catch (err) {
      // Fall through to unauthorized.
    }
  }
  return false;
};

const clampInt = (value: any, min: number, max: number, fallback: number): number => {
  const n = Number.parseInt(String(value), 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const handleSearch = async (req: any, res: any) => {
  if (!isEnabled()) {
    res.status(404).json({code: 1, message: 'full-text search is disabled'});
    return;
  }
  if (!(await isAuthorized(req))) {
    res.status(401).json({code: 1, message: 'no or wrong authorization'});
    return;
  }
  const cfg = searchSettings();
  const maxQueryLength = cfg.maxQueryLength ?? 500;
  const maxLimit = cfg.maxLimit ?? 100;
  const snippetContext = cfg.snippetContext ?? 40;
  const maxSnippetsPerPad = cfg.maxSnippetsPerPad ?? 3;

  const query = String(req.query.q ?? '').trim();
  const offset = clampInt(req.query.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = clampInt(req.query.limit, 1, maxLimit, 20);

  const status = () => ({
    building,
    indexed: buildIndexed,
    total: buildTotal,
    documents: index.documentCount,
  });

  if (query === '') {
    res.json({code: 0, message: 'ok', data: {total: 0, offset, limit, results: [], index: status()}});
    return;
  }
  if (query.length > maxQueryLength) {
    res.status(400).json({code: 1, message: `query too long (max ${maxQueryLength} chars)`});
    return;
  }

  const startTime = Date.now();
  const queryLower = query.toLowerCase();
  const queryTerms = [...tokenize(query)];
  if (queryTerms.length === 0) {
    res.json({code: 0, message: 'ok', data: {
      total: 0, totalExact: true, offset, limit, results: [], index: status(),
    }});
    return;
  }

  // Sorted for deterministic pagination across requests.
  const candidatePadIds = index.candidates(queryTerms).sort();

  const fetchText = async (padId: string): Promise<string | null> => {
    try {
      const record = await db.get(`pad:${padId}`);
      const text = record != null && record.atext != null ? record.atext.text : null;
      return typeof text === 'string' ? text : null;
    } catch (err) {
      return null;
    }
  };

  const matches: Array<{padId: string, snippets: Snippet[]}> = [];
  let totalExact = true;

  if (queryTerms.length === 1) {
    // A single term needs no phrase verification: the index says exactly
    // which pads contain it. Only the pads on the requested page are read
    // from the database, to extract snippets.
    for (const padId of candidatePadIds.slice(offset, offset + limit)) {
      const text = await fetchText(padId);
      if (text == null) continue; // deleted mid-search
      const snippets = findSnippets(text, queryLower, snippetContext, maxSnippetsPerPad);
      matches.push({padId, snippets});
    }
  } else {
    // Multi-term (phrase) query: the candidate set is a superset of the true
    // matches, so verify the exact phrase against the candidate texts.
    // Verification is lazy and stops as soon as the requested page is
    // filled; `total` then falls back to the candidate count (an upper
    // bound) and is flagged as inexact.
    const BATCH = 50;
    const needed = offset + limit;
    for (let i = 0; i < candidatePadIds.length; i += BATCH) {
      const batch = candidatePadIds.slice(i, i + BATCH);
      const texts = await Promise.all(batch.map(fetchText));
      for (let k = 0; k < batch.length; k++) {
        const text = texts[k];
        if (text == null) continue; // deleted mid-search
        const snippets = findSnippets(text, queryLower, snippetContext, maxSnippetsPerPad);
        if (snippets.length > 0) matches.push({padId: batch[k], snippets});
      }
      if (matches.length >= needed) {
        totalExact = i + BATCH >= candidatePadIds.length;
        break;
      }
      if (i + BATCH < candidatePadIds.length) await yieldToEventLoop();
    }
  }

  res.json({
    code: 0,
    message: 'ok',
    data: {
      total: totalExact
        ? (queryTerms.length === 1 ? candidatePadIds.length : matches.length)
        : candidatePadIds.length,
      totalExact,
      offset,
      limit,
      tookMs: Date.now() - startTime,
      results: queryTerms.length === 1 ? matches : matches.slice(offset, offset + limit),
      index: status(),
    },
  });
};

exports.expressCreateServer = async (hookName: string, {app}: any) => {
  app.get('/api/search', (req: any, res: any, next: Function) => {
    handleSearch(req, res).catch((err) => next(err || new Error(String(err))));
  });
  if (isEnabled()) {
    // Fire and forget: the build runs in the background and never blocks
    // startup, editing, or the first search (which just sees partial results
    // with building: true until the scan completes).
    buildIndex().catch((err) => logger.error(`initial index build failed: ${err && err.stack}`));
  }
};

exports.shutdown = async () => {
  stopRequested = true;
};

// Exported for tests only.
exports.exportedForTestingOnly = {
  index,
  findSnippets,
  isEnabled,
  resetBuildState: () => {
    building = false;
    buildIndexed = 0;
    buildTotal = 0;
    stopRequested = false;
    touchedDuringBuild.clear();
  },
  buildIndex,
};

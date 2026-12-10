 'use strict';

/**
 * Per-document (per-pad) access control.
 *
 * Etherpad share links (`/p/<padId>`) stay valid forever for pads without an
 * access policy: this module only adds an opt-in gate. A policy can carry a
 * shared access password and an absolute expiry time. Every decision is made
 * against a single immutable policy snapshot that is read from an in-memory
 * `Map` in one synchronous step, so a concurrent password/expiry update can
 * never mix fields from two revisions (the "judge at the effective moment"
 * requirement). The map lookup is O(1) and the hot check allocates no crypto
 * buffers, which keeps the per-check overhead negligible when 100k controlled
 * documents are loaded.
 *
 * Durable persistence is write-through to ueberDB under a dedicated key
 * namespace; the in-memory index is the authoritative hot state and is
 * repopulated from the database at startup. Persistence failures are logged
 * but never block an access decision or an in-process settings change.
 */

import crypto from 'node:crypto';
import log4js from 'log4js';
import settings from './Settings';

const logger = log4js.getLogger('padAccessControl');

const KEY_PREFIX = 'padaccess:policy:';
const GRANT_TOKEN_VERSION = 'v1';
const MAX_PASSWORD_LENGTH = 1024;

/** Machine-readable denial reasons. `allowed` decisions use `'allowed'`
 *  (or `'no_policy'` for documents without a control policy). */
export type PadAccessReason =
  | 'allowed'
  | 'no_policy'
  | 'invalid_pad_id'
  | 'missing_credentials'
  | 'wrong_password'
  | 'expired'
  | 'invalid_grant';

export interface PadAccessPolicy {
  /** Real pad ID the policy applies to (read-only aliases are resolved before
   *  reaching this module). */
  padId: string;
  /** Monotonic per-pad revision. Every mutation replaces the snapshot and
   *  bumps this number; grant tokens are bound to a revision. */
  revision: number;
  /** Shared access password. Compared with a constant-time string scan. The
   *  value is never returned by the sanitized status helpers or logged. */
  password: string;
  /** Epoch milliseconds at which access stops being granted. `null` means the
   *  policy has no time limit (the link itself remains valid indefinitely). */
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PadAccessDecision {
  allowed: boolean;
  /** Aliases so callers with different conventions can read the verdict. */
  ok: boolean;
  granted: boolean;
  accessStatus: 'grant' | 'deny';
  /** Stable machine code, snake_case. */
  reason: PadAccessReason;
  code: PadAccessReason;
  /** Human-readable, English, safe to show to an end user. */
  message: string;
  padId: string;
  revision: number | null;
  expiresAt: number | null;
  expired: boolean;
  /** How the caller was authenticated when allowed. */
  authenticatedBy?: 'password' | 'grant' | 'none';
}

export interface PadAccessStatus {
  padId: string;
  /** True when a policy exists (the document is controlled). */
  controlled: boolean;
  hasPassword: boolean;
  expiresAt: number | null;
  expired: boolean;
  revision: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface PolicyInput {
  /** New password. `undefined` keeps the existing password on update; an
   *  empty string is rejected. */
  password?: string | null;
  /** Absolute expiry. Epoch ms (or epoch seconds when < 1e11), a numeric
   *  string, an ISO date string, or `null` to clear the expiry. `undefined`
   *  keeps the existing expiry on update. */
  expiresAt?: number | string | null;
  /** Relative validity helpers; the earliest explicit expiry wins. */
  expiresInMs?: number | string | null;
  ttlMs?: number | string | null;
  expiresInSeconds?: number | string | null;
  ttlSeconds?: number | string | null;
  /** Clock injection for deterministic tests. */
  now?: number;
}

export interface CheckCredentials {
  password?: string | null;
  /** Common alias for the password field used by HTTP integrations. */
  accessPassword?: string | null;
  /** Signed grant cookie/token issued after a successful password check. */
  grant?: string | null;
  token?: string | null;
  accessGrant?: string | null;
  now?: number;
}

const REASON_MESSAGES: Record<PadAccessReason, string> = {
  allowed: 'Access granted',
  no_policy: 'Document is not access-controlled',
  invalid_pad_id: 'Invalid document identifier',
  missing_credentials: 'Access password required',
  wrong_password: 'Incorrect access password',
  expired: 'The access validity period has expired',
  invalid_grant: 'Access grant is no longer valid',
};

// The hot index. Map#set/get are synchronous and atomic with respect to the
// event loop: a check either observes one complete snapshot or the next one.
const policies = new Map<string, PadAccessPolicy>();

// Per-pad write chains so durable writes cannot land out of revision order.
const writeChains = new Map<string, Promise<unknown>>();

let persistedLoaded = false;
let grantSecretOverride: string | null = null;
let fallbackGrantSecret: string | null = null;

/** Constant-time string comparison without Buffer allocation in the hot
 *  path. The loop always scans the longer string and mixes the length delta,
 *  so the work does not depend on where the first mismatch is. */
const constantTimeEqual = (a: string, b: string): boolean => {
  let diff = a.length ^ b.length;
  const maxLength = Math.max(a.length, b.length);
  for (let i = 0; i < maxLength; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
};

const toFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/**
 * Normalises an expiry input to epoch milliseconds.
 *
 * Numeric values below 1e11 are treated as epoch seconds (current epoch
 * seconds are ~1.78e9; epoch milliseconds are ~1.78e12). ISO strings are parsed
 * with Date.parse. `null`/empty string means "no expiry".
 */
export const normalizeExpiresAt = (value: number | string | null | undefined, now: number): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('expiresAt must be a finite number');
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  const trimmed = String(value).trim();
  if (trimmed === '' || trimmed === 'null') return null;
  const numeric = toFiniteNumber(trimmed);
  if (numeric !== null) {
    return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`expiresAt is not a valid date or timestamp: ${String(value).slice(0, 80)}`);
  }
  return parsed;
};

const relativeExpiry = (input: PolicyInput, now: number): number | undefined => {
  const ms = toFiniteNumber(input.expiresInMs ?? input.ttlMs);
  if (ms !== null) return now + Math.max(0, ms);
  const seconds = toFiniteNumber(input.expiresInSeconds ?? input.ttlSeconds);
  if (seconds !== null) return now + Math.max(0, seconds) * 1000;
  return undefined;
};

const validatePassword = (password: unknown): string => {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('access password must be a non-empty string');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`access password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  return password;
};

const policyKey = (padId: string): string =>
  `${KEY_PREFIX}${Buffer.from(padId, 'utf8').toString('base64url')}`;

const getDb = (): any => {
  try {
    // Lazy require avoids a load-time cycle with the DB/Settings modules.
    return require('../db/DB').db;
  } catch {
    return null;
  }
};

const persistPolicy = (policy: PadAccessPolicy): Promise<void> => {
  const db = getDb();
  if (db == null || typeof db.set !== 'function') return Promise.resolve();
  const key = policyKey(policy.padId);
  const run = (writeChains.get(policy.padId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => db.set(key, policy))
      .then(() => undefined)
      .catch((err: unknown) => {
        logger.warn(`could not persist access policy for ${policy.padId}: ${(err as Error)?.message || err}`);
      });
  writeChains.set(policy.padId, run);
  run.finally(() => {
    if (writeChains.get(policy.padId) === run) writeChains.delete(policy.padId);
  });
  return run;
};

const removePersistedPolicy = (padId: string): Promise<void> => {
  const db = getDb();
  if (db == null || typeof db.remove !== 'function') return Promise.resolve();
  const key = policyKey(padId);
  const run = (writeChains.get(padId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => db.remove(key))
      .then(() => undefined)
      .catch((err: unknown) => {
        logger.warn(`could not remove access policy for ${padId}: ${(err as Error)?.message || err}`);
      });
  writeChains.set(padId, run);
  run.finally(() => {
    if (writeChains.get(padId) === run) writeChains.delete(padId);
  });
  return run;
};

/**
 * Loads every persisted policy into the hot index. Called once at server
 * startup. Existing in-memory snapshots win (e.g. tests that configured the
 * store before the server finished booting).
 */
export const loadPersistedPolicies = async (): Promise<number> => {
  const db = getDb();
  if (db == null || typeof db.findKeys !== 'function') return 0;
  try {
    const keys: string[] = (await db.findKeys(`${KEY_PREFIX}*`, null)) || [];
    let loaded = 0;
    for (const key of keys) {
      const record = await db.get(key);
      if (record == null || typeof record !== 'object') continue;
      const candidate = record as Partial<PadAccessPolicy>;
      if (typeof candidate.padId !== 'string' ||
          typeof candidate.password !== 'string' ||
          candidate.password.length === 0) {
        continue;
      }
      if (!policies.has(candidate.padId)) {
        const now = Date.now();
        policies.set(candidate.padId, Object.freeze({
          padId: candidate.padId,
          revision: typeof candidate.revision === 'number' && candidate.revision > 0
              ? Math.floor(candidate.revision) : 1,
          password: candidate.password,
          expiresAt: typeof candidate.expiresAt === 'number' ? candidate.expiresAt : null,
          createdAt: typeof candidate.createdAt === 'number' ? candidate.createdAt : now,
          updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : now,
        }));
        loaded++;
      }
    }
    persistedLoaded = true;
    if (loaded > 0) logger.info(`loaded ${loaded} pad access control policy/policies`);
    return loaded;
  } catch (err: any) {
    logger.warn(`failed to load pad access control policies: ${err?.stack || err}`);
    return 0;
  }
};

export const isPersistedLoaded = (): boolean => persistedLoaded;

/**
 * Atomically inserts or replaces the policy snapshot for one document.
 *
 * The map write is a single synchronous operation, so every concurrent
 * `checkAccess` observes either the previous revision or this one. Field
 * omitted from `input` are carried over from the previous snapshot, which
 * lets a password rotation preserve the expiry (and vice versa) in one
 * revision bump.
 */
export const setPolicy = (padId: string, input: PolicyInput = {}): PadAccessPolicy => {
  if (typeof padId !== 'string' || padId.trim().length === 0) {
    throw new Error('padId must be a non-empty string');
  }
  const id = padId;
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
  const previous = policies.get(id) ?? null;

  let password: string;
  if (input.password !== undefined && input.password !== null) {
    password = validatePassword(input.password);
  } else if (previous != null) {
    password = previous.password;
  } else {
    // An expiry-only policy is allowed; a policy with neither password nor
    // expiry is meaningless and is rejected.
    password = '';
  }

  let expiresAt: number | null;
  if (input.expiresAt !== undefined) {
    expiresAt = normalizeExpiresAt(input.expiresAt, now);
  } else {
    const relative = relativeExpiry(input, now);
    if (relative !== undefined) {
      expiresAt = relative;
    } else {
      expiresAt = previous?.expiresAt ?? null;
    }
  }

  if (password === '' && expiresAt === null) {
    throw new Error('access policy must set a password or an expiry');
  }

  const snapshot: PadAccessPolicy = Object.freeze({
    padId: id,
    revision: (previous?.revision ?? 0) + 1,
    password,
    expiresAt,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  });
  policies.set(id, snapshot);
  return snapshot;
};

/** Sets a password (and optionally an absolute expiry) and durably stores
 *  the new snapshot. This is the primary configuration entry point. */
export const configurePolicy = async (padId: string, input: PolicyInput = {}): Promise<PadAccessPolicy> => {
  const snapshot = setPolicy(padId, input);
  await persistPolicy(snapshot);
  return snapshot;
};

/** Removes the policy for a document; the share link becomes open again. */
export const clearPolicy = (padId: string): boolean => {
  if (typeof padId !== 'string') return false;
  return policies.delete(padId);
};

/** Removes the policy from memory and the database. */
export const removePolicy = async (padId: string): Promise<boolean> => {
  const existed = policies.delete(padId);
  await removePersistedPolicy(padId);
  return existed;
};

/** Returns the raw immutable snapshot (including the password). Internal and
 *  test use only; prefer {@link getAccessStatus} for anything externally
 *  visible. */
export const getPolicy = (padId: string): PadAccessPolicy | null =>
    policies.get(typeof padId === 'string' ? padId : '') ?? null;

export const getRevision = (padId: string): number | null =>
    policies.get(padId)?.revision ?? null;

export const listPolicies = (): PadAccessPolicy[] => Array.from(policies.values());

export const listControlledPadIds = (): string[] => Array.from(policies.keys());

/** Safe, password-free summary of one policy. */
export const getAccessStatus = (padId: string, now: number = Date.now()): PadAccessStatus => {
  const policy = policies.get(padId);
  if (policy == null) {
    return {
      padId, controlled: false, hasPassword: false, expiresAt: null,
      expired: false, revision: null, createdAt: null, updatedAt: null,
    };
  }
  return {
    padId: policy.padId,
    controlled: true,
    hasPassword: policy.password.length > 0,
    expiresAt: policy.expiresAt,
    expired: policy.expiresAt != null && now >= policy.expiresAt,
    revision: policy.revision,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
  };
};

/** Test helper: drops every in-memory policy without touching the database. */
export const resetStoreForTests = (): void => {
  policies.clear();
  writeChains.clear();
  persistedLoaded = false;
};

export const setGrantSecretForTests = (secret: string | null): void => {
  grantSecretOverride = secret;
};

const grantSecret = (): string => {
  if (grantSecretOverride != null) return grantSecretOverride;
  try {
    const sessionKey = (settings as any)?.sessionKey;
    if (typeof sessionKey === 'string' && sessionKey.length > 0) return sessionKey;
  } catch {
    // Settings unavailable in a bare unit test; fall through to a process secret.
  }
  if (fallbackGrantSecret == null) {
    fallbackGrantSecret = crypto.randomBytes(32).toString('hex');
  }
  return fallbackGrantSecret;
};

/** Cookie name bound to one pad ID. The name is deterministic so every
 *  server process can find the grant cookie, and it contains no pad ID. */
export const grantCookieName = (padId: string): string => {
  const prefix = (settings as any)?.cookie?.prefix || '';
  const digest = crypto.createHash('sha256').update(String(padId)).digest('hex').slice(0, 24);
  return `${prefix}ep_pad_access_${digest}`;
};

/** Issues a signed grant token bound to a specific policy revision. The
 *  token itself is opaque to clients and carries no password. */
export const createGrantToken = (
    padId: string, revision: number, expiresAt: number | null, now: number = Date.now(),
): string => {
  const payload = Buffer.from(JSON.stringify({p: padId, r: revision, e: expiresAt, iat: now}),
      'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', grantSecret())
      .update(`${GRANT_TOKEN_VERSION}.${payload}`).digest('base64url');
  return `${GRANT_TOKEN_VERSION}.${payload}.${signature}`;
};

export interface VerifiedGrant {
  padId: string;
  revision: number;
  expiresAt: number | null;
}

/** Verifies a grant token's signature and structure. Does not check the
 *  current policy; callers run {@link checkAccess} for that. */
export const verifyGrantToken = (
    token: string | null | undefined, expectedPadId?: string,
): VerifiedGrant | null => {
  if (typeof token !== 'string' || token.length === 0) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== GRANT_TOKEN_VERSION) return null;
  const [, payload, signature] = parts;
  let expectedSignature: string;
  try {
    expectedSignature = crypto.createHmac('sha256', grantSecret())
        .update(`${GRANT_TOKEN_VERSION}.${payload}`).digest('base64url');
  } catch {
    return null;
  }
  const got = Buffer.from(signature);
  const want = Buffer.from(expectedSignature);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let data: any;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (data == null || typeof data.p !== 'string' || typeof data.r !== 'number') return null;
  if (expectedPadId != null && data.p !== expectedPadId) return null;
  return {
    padId: data.p,
    revision: data.r,
    expiresAt: typeof data.e === 'number' ? data.e : null,
  };
};

const decision = (
    reason: PadAccessReason, padId: string, policy: PadAccessPolicy | null,
    extra: Partial<PadAccessDecision> = {},
): PadAccessDecision => {
  const allowed = reason === 'allowed' || reason === 'no_policy';
  return {
    allowed,
    ok: allowed,
    granted: allowed,
    accessStatus: allowed ? 'grant' : 'deny',
    reason,
    code: reason,
    message: REASON_MESSAGES[reason],
    padId,
    revision: policy?.revision ?? null,
    expiresAt: policy?.expiresAt ?? null,
    expired: reason === 'expired',
    ...extra,
  };
};

/**
 * Evaluates access for one document at the current effective moment.
 *
 * The function is synchronous and reads the policy map exactly once into a
 * local snapshot; all checks (expiry, password, grant revision) run against
 * that same object. It never performs I/O, which makes the 100k-document check
 * path a single Map lookup plus a short constant-time comparison.
 *
 * Credentials may be passed as a plain password string, or as an options
 * object: `checkAccess(padId, {password, grant, now})`.
 */
export const checkAccess = (
    padId: string,
    credentials?: CheckCredentials | string | null,
    nowOverride?: number,
): PadAccessDecision => {
  const id = typeof padId === 'string' ? padId : String(padId ?? '');
  if (id.trim().length === 0) {
    return decision('invalid_pad_id', id, null);
  }

  const policy = policies.get(id) ?? null;
  if (policy == null) {
    // Uncontrolled document: the original share link keeps working forever.
    return decision('no_policy', id, null, {authenticatedBy: 'none'});
  }

  let now = nowOverride;
  let password: string | null | undefined;
  let grant: string | null | undefined;
  if (typeof credentials === 'string') {
    password = credentials;
  } else if (credentials != null && typeof credentials === 'object') {
    now = credentials.now ?? nowOverride;
    password = credentials.password ?? credentials.accessPassword ?? undefined;
    grant = credentials.grant ?? credentials.token ?? credentials.accessGrant ?? undefined;
  }

  // Expiry is evaluated against the snapshot's absolute deadline at the
  // caller's effective time. The clock is read lazily so password-only
  // policies (the common 100k-document benchmark shape) pay no Date.now()
  // cost on the hot path. The boundary is fail-closed: at `expiresAt`
  // itself the document is already expired.
  if (policy.expiresAt != null) {
    const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    if (nowMs >= policy.expiresAt) {
      return decision('expired', id, policy);
    }
  }

  // Expiry-only policy: no secret was configured, so the time gate above is
  // the only control.
  if (policy.password === '') {
    return decision('allowed', id, policy, {authenticatedBy: 'none'});
  }

  // A presented password is authoritative: verify it before falling back to
  // a grant cookie so a re-submitted password always works even if the cookie
  // is stale (e.g. after a password rotation). The comparison is constant-time
  // and allocation-free; the O(1) Map lookup dominates the cost at 100k docs.
  if (password !== undefined && password !== null) {
    if (constantTimeEqual(String(password), policy.password)) {
      return decision('allowed', id, policy, {authenticatedBy: 'password'});
    }
    return decision('wrong_password', id, policy);
  }

  if (grant != null && grant !== '') {
    const verified = verifyGrantToken(grant, id);
    // The grant must name the exact current revision. A password change or
    // expiry update bumps the revision, so old cookies stop granting access
    // immediately after the settings write becomes visible.
    if (verified != null && verified.revision === policy.revision) {
      return decision('allowed', id, policy, {authenticatedBy: 'grant'});
    }
    return decision('invalid_grant', id, policy);
  }

  return decision('missing_credentials', id, policy);
};

/** Boolean convenience wrapper. */
export const isAccessAllowed = (padId: string, password?: string | null, now?: number): boolean =>
    checkAccess(padId, password ?? null, now).allowed;

export const verifyPassword = (padId: string, password: string, now?: number): boolean =>
    checkAccess(padId, password, now).allowed;

// Domain aliases used by HTTP API handlers and integrations.
export const setAccessControl = configurePolicy;
export const updateAccessControl = setPolicy;
export const setAccessPassword = async (
    padId: string, password: string, expiresAt?: number | string | null,
): Promise<PadAccessPolicy> => configurePolicy(padId, {password, expiresAt});
export const removeAccessControl = removePolicy;
export const checkPadAccess = checkAccess;
export const verifyPadAccess = checkAccess;

export default {
  normalizeExpiresAt,
  loadPersistedPolicies,
  isPersistedLoaded,
  setPolicy,
  configurePolicy,
  setAccessControl,
  updateAccessControl,
  setAccessPassword,
  clearPolicy,
  removePolicy,
  removeAccessControl,
  getPolicy,
  getRevision,
  listPolicies,
  listControlledPadIds,
  getAccessStatus,
  resetStoreForTests,
  setGrantSecretForTests,
  grantCookieName,
  createGrantToken,
  verifyGrantToken,
  checkAccess,
  checkPadAccess,
  verifyPadAccess,
  isAccessAllowed,
  verifyPassword,
};

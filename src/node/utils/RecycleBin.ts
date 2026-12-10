'use strict';

/**
 * Pad recycle bin.
 *
 * A user-initiated deletion first snapshots every database record that makes
 * up the pad (the main pad record, revisions, chat, deletion token and the
 * read-only mapping) into the recycle-bin namespace. Only after that snapshot
 * is durable does the normal Pad.remove() path disconnect clients and remove
 * the active records.
 *
 * Delete and restore for one pad share a per-pad serialisation chain. The
 * snapshot is written before the active pad is removed, and restore writes
 * the snapshot back before deleting the archive, so concurrent operations
 * cannot leave the pad in neither the active namespace nor the recycle bin.
 */

import log4js from 'log4js';
import settings from './Settings';

const db = require('../db/DB');
const padManager = require('../db/PadManager');
const authorManager = require('../db/AuthorManager');
const CustomError = require('./customError');

const logger = log4js.getLogger('recycleBin');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const FIRST_SWEEP_DELAY_MS = 60 * 1000;
const SNAPSHOT_WRITE_CONCURRENCY = 50;

const ITEM_KEY_PREFIX = 'recyclebin:item:';
const SNAPSHOT_KEY_PREFIX = 'recyclebin:snapshot:';

export type RecycleBinConfig = {
  enabled: boolean,
  retentionDays: number,
  retentionMs: number,
  sweepIntervalHours: number,
  sweepIntervalMs: number,
};

export type RecycleItemSummary = {
  id: string,
  padId: string,
  deletedAt: number,
  expiresAt: number,
  retentionDays: number,
  lastEdited: number | null,
  title: string,
  head: number | null,
  chatHead: number | null,
  keyCount: number,
};

type StoredRecycleItem = RecycleItemSummary & {
  version: 1,
};

type SnapshotEntry = {
  key: string,
  value: unknown,
};

export type RecycleDeleteResult = {
  recycled: boolean,
  permanent?: boolean,
  alreadyInRecycleBin?: boolean,
  item?: RecycleItemSummary,
};

export type RecycleRestoreResult = {
  restored: boolean,
  padId: string,
  state?: 'active',
  item?: RecycleItemSummary,
};

export type RecycleListResult = {
  total: number,
  results: RecycleItemSummary[],
};

export type RecycleSweepReport = {
  checked: number,
  expired: number,
  kept: number,
  errors: number,
  durationMs: number,
};

const isNonNegativeFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isPositiveFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * Reads settings.recycleBin. Invalid configuration throws so callers and the
 * startup scheduler can log a readable operator error instead of silently
 * choosing an unsafe retention value.
 */
export const parseConfig = (raw: any = settings.recycleBin): RecycleBinConfig => {
  const retentionDays = raw?.retentionDays ?? 30;
  if (!isNonNegativeFiniteNumber(retentionDays)) {
    throw new Error(
        `recycleBin.retentionDays must be a non-negative number, got ${JSON.stringify(retentionDays)}`);
  }

  const sweepIntervalHours = raw?.sweepIntervalHours ?? 1;
  if (!isPositiveFiniteNumber(sweepIntervalHours)) {
    throw new Error(
        `recycleBin.sweepIntervalHours must be a positive number, got ${JSON.stringify(sweepIntervalHours)}`);
  }

  return {
    enabled: raw?.enabled !== false,
    retentionDays,
    retentionMs: retentionDays * DAY_MS,
    sweepIntervalHours,
    sweepIntervalMs: sweepIntervalHours * HOUR_MS,
  };
};

// Per-pad serialisation. The chain is removed only when it is the newest
// chain for that pad; a later waiter keeps the map entry alive until it too
// settles.
const locks = new Map<string, Promise<unknown>>();

const withPadLock = <T>(lockKey: string, fn: () => Promise<T>): Promise<T> => {
  const previous = locks.get(lockKey) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tracked = run.finally(() => {
    if (locks.get(lockKey) === tracked) locks.delete(lockKey);
  });
  locks.set(lockKey, tracked);
  return run;
};

// Pad IDs can contain '$' (group pads) and legacy ':' characters. Base64url
// gives the recycle namespace a single delimiter-safe key component while
// the original ID remains stored in the item metadata.
export const itemIdForPad = (padId: string): string =>
  Buffer.from(padId, 'utf8').toString('base64url');

const itemKeyForPad = (padId: string): string =>
  `${ITEM_KEY_PREFIX}${itemIdForPad(padId)}`;

const snapshotPrefixForItem = (itemId: string): string =>
  `${SNAPSHOT_KEY_PREFIX}${itemId}:`;

const toSummary = (item: StoredRecycleItem): RecycleItemSummary => {
  const {version: _version, ...summary} = item;
  return summary;
};

const titleFromPadRecord = (padRecord: any, padId: string): string => {
  const text = padRecord?.atext?.text;
  if (typeof text === 'string') {
    const firstLine = text
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
    if (firstLine) return firstLine.slice(0, 120);
  }
  return padId;
};

const collectSnapshot = async (padId: string): Promise<{
  padRecord: any,
  entries: SnapshotEntry[],
}> => {
  const mainKey = `pad:${padId}`;
  const padRecord = await db.get(mainKey);
  if (padRecord == null || padRecord.atext == null) {
    throw new CustomError('padID does not exist', 'apierror');
  }

  const keys = new Set<string>([mainKey]);
  const subKeys: string[] = (await db.findKeys(`pad:${padId}:*`, null)) || [];
  for (const key of subKeys) keys.add(key);

  // The read-only mapping is a pair of dedicated keys. Pad.remove() deletes
  // both, so include the reverse mapping reached through pad2readonly.
  const readonlyKey = `pad2readonly:${padId}`;
  const readonlyId = await db.get(readonlyKey);
  if (typeof readonlyId === 'string' && readonlyId.length > 0) {
    keys.add(readonlyKey);
    keys.add(`readonly2pad:${readonlyId}`);
  }

  const entries: SnapshotEntry[] = [];
  for (const key of keys) {
    const value = await db.get(key);
    if (value != null) entries.push({key, value});
  }
  return {padRecord, entries};
};

const removeSnapshotKeys = async (itemId: string): Promise<void> => {
  const prefix = snapshotPrefixForItem(itemId);
  const keys: string[] = (await db.findKeys(`${prefix}*`, null)) || [];
  await Promise.all(keys.map((key) => db.remove(key)));
};

const writeSnapshot = async (itemId: string, entries: SnapshotEntry[]): Promise<void> => {
  const prefix = snapshotPrefixForItem(itemId);
  for (let start = 0; start < entries.length; start += SNAPSHOT_WRITE_CONCURRENCY) {
    const chunk = entries.slice(start, start + SNAPSHOT_WRITE_CONCURRENCY);
    await Promise.all(chunk.map(async (entry, offset) => {
      const index = start + offset;
      await db.set(`${prefix}${index}`, entry);
    }));
  }
};

const readSnapshot = async (item: StoredRecycleItem): Promise<SnapshotEntry[]> => {
  const prefix = snapshotPrefixForItem(item.id);
  const keys: string[] = (await db.findKeys(`${prefix}*`, null)) || [];
  const entries: SnapshotEntry[] = [];
  for (const key of keys) {
    const wrapper = await db.get(key);
    if (wrapper != null && typeof wrapper === 'object' &&
        typeof (wrapper as SnapshotEntry).key === 'string') {
      entries.push(wrapper as SnapshotEntry);
    }
  }
  return entries;
};

const restoreRelations = async (padId: string, restoredPad: any): Promise<void> => {
  // Pad.remove() removes this pad from each contributor's author index. The
  // author records themselves are shared with other pads, so merge the pad
  // membership back instead of restoring a stale whole-author snapshot.
  const authorIds: string[] = typeof restoredPad?.getAllAuthors === 'function'
      ? restoredPad.getAllAuthors()
      : [];
  for (const authorId of authorIds) {
    try {
      await authorManager.addPad(authorId, padId);
    } catch (err: any) {
      logger.warn(`could not restore author index for ${padId}/${authorId}: ${err?.message || err}`);
    }
  }

  // Group pads are named GROUPID$PADNAME. Re-add the membership to the live
  // group record. If the group record is gone, the pad content still restores
  // and the original ID remains usable through direct access.
  const dollar = padId.indexOf('$');
  if (dollar >= 0) {
    const groupId = padId.substring(0, dollar);
    try {
      if (await db.get(`group:${groupId}`) != null) {
        await db.setSub(`group:${groupId}`, ['pads', padId], 1);
      }
    } catch (err: any) {
      logger.warn(`could not restore group membership for ${padId}: ${err?.message || err}`);
    }
  }
};

const permanentlyRemovePad = async (padId: string, providedPad?: any): Promise<RecycleDeleteResult> => {
  if (!(await padManager.doesPadExist(padId))) {
    throw new CustomError('padID does not exist', 'apierror');
  }
  const pad = providedPad && providedPad.id === padId
      ? providedPad
      : await padManager.getPad(padId);
  await pad.remove();
  logger.info(`recycle bin disabled; permanently deleted pad ${padId}`);
  return {recycled: false, permanent: true};
};

/**
 * Moves a live pad into the recycle bin. The operation is idempotent for an
 * already-archived pad when the active record is absent.
 */
export const recyclePad = async (
    padId: string, options: {pad?: any} = {},
): Promise<RecycleDeleteResult> => {
  if (typeof padId !== 'string' || padId.length === 0) {
    throw new CustomError('padID is required', 'apierror');
  }

  const cfg = parseConfig();
  if (!cfg.enabled) return await permanentlyRemovePad(padId, options.pad);

  return await withPadLock(itemIdForPad(padId), async () => {
    const itemId = itemIdForPad(padId);
    const itemKey = `${ITEM_KEY_PREFIX}${itemId}`;
    const existing = (await db.get(itemKey)) as StoredRecycleItem | null;
    const activeExists = await padManager.doesPadExist(padId);

    if (existing != null && !activeExists) {
      return {recycled: true, alreadyInRecycleBin: true, item: toSummary(existing)};
    }

    const now = Date.now();
    const {padRecord, entries} = await collectSnapshot(padId);
    const head = typeof padRecord.head === 'number' && padRecord.head >= 0
        ? padRecord.head : null;
    const chatHead = typeof padRecord.chatHead === 'number' && padRecord.chatHead >= 0
        ? padRecord.chatHead : null;
    let lastEdited: number | null = null;
    if (head != null) {
      const timestamp = await db.getSub(`pad:${padId}:revs:${head}`, ['meta', 'timestamp']);
      if (typeof timestamp === 'number' && Number.isFinite(timestamp)) lastEdited = timestamp;
    }

    const item: StoredRecycleItem = {
      version: 1,
      id: itemId,
      padId,
      deletedAt: now,
      expiresAt: now + cfg.retentionMs,
      retentionDays: cfg.retentionDays,
      lastEdited,
      title: titleFromPadRecord(padRecord, padId),
      head,
      chatHead,
      keyCount: entries.length,
    };

    // Replace any partial archive from a failed earlier attempt. The item
    // metadata is written last and acts as the durable commit marker.
    await removeSnapshotKeys(itemId);
    await writeSnapshot(itemId, entries);
    await db.set(itemKey, item);

    const pad = options.pad && options.pad.id === padId
        ? options.pad
        : await padManager.getPad(padId);
    await pad.remove();

    logger.info(`moved pad ${padId} to recycle bin; expires at ${new Date(item.expiresAt).toISOString()}`);
    return {recycled: true, item: toSummary(item)};
  });
};

// Convenience alias for callers that prefer the domain verb.
export const deletePad = recyclePad;

/**
 * Restores a recycled pad by writing its complete snapshot back. If the pad
 * is already active and no archive exists, this is a successful no-op rather
 * than a race-induced error.
 */
export const restorePad = async (padId: string): Promise<RecycleRestoreResult> => {
  if (typeof padId !== 'string' || padId.length === 0) {
    throw new CustomError('padID is required', 'apierror');
  }

  return await withPadLock(itemIdForPad(padId), async () => {
    const itemId = itemIdForPad(padId);
    const itemKey = `${ITEM_KEY_PREFIX}${itemId}`;
    const item = (await db.get(itemKey)) as StoredRecycleItem | null;
    const activeExists = await padManager.doesPadExist(padId);

    if (item == null) {
      if (activeExists) return {restored: false, padId, state: 'active'};
      throw new CustomError('recycle bin item does not exist', 'apierror');
    }

    const entries = await readSnapshot(item);
    const mainEntry = entries.find((entry) => entry.key === `pad:${padId}`);
    if (mainEntry == null || (mainEntry.value as any)?.atext == null) {
      throw new Error(`recycle bin snapshot for pad ${padId} is missing its main pad record`);
    }

    // Restore all records before removing the archive. A failure here leaves
    // the item and snapshot in place for a retry.
    for (const entry of entries) {
      await db.set(entry.key, entry.value);
    }

    padManager.unloadPad(padId);
    const restoredPad = await padManager.getPad(padId);
    await restoreRelations(padId, restoredPad);

    await removeSnapshotKeys(item.id);
    await db.remove(itemKey);

    logger.info(`restored pad ${padId} from recycle bin (${entries.length} records)`);
    return {restored: true, padId, item: toSummary(item)};
  });
};

/** Lists recycle items newest-deleted first. */
export const listRecycleItems = async (options: {
  pattern?: string,
  offset?: number,
  limit?: number,
} = {}): Promise<RecycleListResult> => {
  const keys: string[] = (await db.findKeys(`${ITEM_KEY_PREFIX}*`, null)) || [];
  const items: RecycleItemSummary[] = [];
  for (const key of keys) {
    const item = await db.get(key);
    if (item != null && typeof item === 'object' && typeof item.padId === 'string') {
      items.push(toSummary(item as StoredRecycleItem));
    }
  }

  const pattern = (options.pattern ?? '').trim().toLowerCase();
  const filtered = pattern.length === 0
      ? items
      : items.filter((item) =>
          item.padId.toLowerCase().includes(pattern) ||
          item.title.toLowerCase().includes(pattern));
  filtered.sort((a, b) => b.deletedAt - a.deletedAt);

  const total = filtered.length;
  // HTTP query values arrive as strings; admin socket callers pass numbers.
  const parsedOffset = Number(options.offset);
  const offset = Number.isFinite(parsedOffset) && parsedOffset > 0
      ? Math.floor(parsedOffset) : 0;
  const parsedLimit = Number(options.limit);
  const requestedLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.floor(parsedLimit) : 100;
  const limit = Math.min(requestedLimit, 500);

  return {total, results: filtered.slice(offset, offset + limit)};
};

export const getRecycleItem = async (padId: string): Promise<RecycleItemSummary | null> => {
  const item = await db.get(itemKeyForPad(padId));
  return item == null ? null : toSummary(item as StoredRecycleItem);
};

const purgeStoredItem = async (item: StoredRecycleItem): Promise<void> => {
  await removeSnapshotKeys(item.id);
  await db.remove(`${ITEM_KEY_PREFIX}${item.id}`);
  logger.info(`permanently purged recycled pad ${item.padId}`);
};

/** Permanently deletes one recycle item and its snapshot. */
export const purgeRecycleItem = async (padId: string): Promise<{purged: boolean, padId: string}> => {
  return await withPadLock(itemIdForPad(padId), async () => {
    const item = await db.get(itemKeyForPad(padId)) as StoredRecycleItem | null;
    if (item == null) return {purged: false, padId};
    await purgeStoredItem(item);
    return {purged: true, padId};
  });
};

/** Permanently deletes every recycle item. */
export const emptyRecycleBin = async (): Promise<{purged: number}> => {
  const keys: string[] = (await db.findKeys(`${ITEM_KEY_PREFIX}*`, null)) || [];
  let purged = 0;
  for (const key of keys) {
    const item = await db.get(key) as StoredRecycleItem | null;
    if (item?.id == null) continue;
    try {
      await withPadLock(item.id, () => purgeStoredItem(item));
      purged++;
    } catch (err: any) {
      logger.warn(`could not empty recycle item ${item.padId}: ${err?.stack || err}`);
    }
  }
  return {purged};
};

// Domain aliases for integrations and tests that prefer the verb-object names.
export const restoreDeletedPad = restorePad;
export const listDeletedPads = listRecycleItems;
export const deleteRecycleItem = purgeRecycleItem;


/**
 * Removes recycle items whose retention period has elapsed. The current
 * configuration is used for the age calculation so changing retentionDays
 * applies to existing items on the next sweep.
 */
export const sweepExpired = async (
    now: number = Date.now(), cfg: RecycleBinConfig = parseConfig(),
): Promise<RecycleSweepReport> => {
  const started = Date.now();
  const report: RecycleSweepReport = {
    checked: 0, expired: 0, kept: 0, errors: 0, durationMs: 0,
  };
  const keys: string[] = (await db.findKeys(`${ITEM_KEY_PREFIX}*`, null)) || [];
  for (const key of keys) {
    report.checked++;
    const item = await db.get(key) as StoredRecycleItem | null;
    if (item == null) continue;

    const expiresAt = item.deletedAt + cfg.retentionMs;
    if (expiresAt > now) {
      report.kept++;
      continue;
    }

    try {
      await withPadLock(item.id, () => purgeStoredItem(item));
      report.expired++;
    } catch (err: any) {
      report.errors++;
      logger.warn(`could not purge recycled pad ${item.padId}: ${err?.stack || err}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  report.durationMs = Date.now() - started;
  logger.info(`recycle bin sweep: checked ${report.checked}, expired ${report.expired}, ` +
      `kept ${report.kept}, errors ${report.errors}, took ${report.durationMs}ms`);
  return report;
};

let timer: NodeJS.Timeout | null = null;
let sweepRunning: Promise<RecycleSweepReport> | null = null;
let activeConfig: RecycleBinConfig | null = null;

const schedule = (cfg: RecycleBinConfig, delayMs: number) => {
  timer = setTimeout(async () => {
    sweepRunning = sweepExpired().catch((err) => {
      logger.error(`recycle bin sweep failed: ${err?.stack || err}`);
      return null as unknown as RecycleSweepReport;
    });
    await sweepRunning;
    sweepRunning = null;
    if (activeConfig === cfg) schedule(cfg, cfg.sweepIntervalMs);
  }, delayMs);
  timer.unref();
};

/** Starts the periodic expiry sweep. Safe to call again after restart. */
export const start = (): void => {
  stop();
  let cfg: RecycleBinConfig;
  try {
    cfg = parseConfig();
  } catch (err: any) {
    logger.error(`${err.message}. Recycle-bin expiry sweep is OFF until this is fixed.`);
    return;
  }
  activeConfig = cfg;
  logger.info(`recycle bin ON: deleted pads are retained for ${cfg.retentionDays} day(s); ` +
      `sweep every ${cfg.sweepIntervalHours} hour(s)`);
  schedule(cfg, FIRST_SWEEP_DELAY_MS);
};

export const stop = (): void => {
  activeConfig = null;
  if (timer != null) clearTimeout(timer);
  timer = null;
};

// Hook entry points registered in src/ep.json.
export const expressCreateServer = (): void => {
  start();
};

export const shutdown = async (): Promise<void> => {
  stop();
  if (sweepRunning != null) await sweepRunning.catch(() => undefined);
};

export default {
  parseConfig,
  recyclePad,
  deletePad,
  restorePad,
  listRecycleItems,
  listDeletedPads,
  getRecycleItem,
  purgeRecycleItem,
  deleteRecycleItem,
  emptyRecycleBin,
  sweepExpired,
  restoreDeletedPad,
  start,
  stop,
  expressCreateServer,
  shutdown,
};

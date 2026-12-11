'use strict';

/**
 * Admin pad recycle bin. A trashed pad is moved out of the normal `pad:*`
 * key space without losing its revisions, chat, read-only link metadata or
 * deletion token. Keeping a separate index avoids a full key scan when the
 * admin UI opens the trash view.
 */

const db = require('./DB');
const padManager = require('./PadManager');
const padMessageHandler = require('../handler/PadMessageHandler');
const authorManager = require('./AuthorManager');

export type TrashEntry = {
  padId: string,
  originalPadKey: string,
  trashedAt: number,
  keyPrefix: string,
};

const INDEX_KEY = 'padTrash:index';
const MAIN_PREFIX = 'padTrash:pad:';

const readIndex = async (): Promise<Map<string, TrashEntry>> => {
  const raw = await db.get(INDEX_KEY);
  const entries: TrashEntry[] = Array.isArray(raw?.entries) ? raw.entries : [];
  return new Map(entries
      .filter((entry) => entry && typeof entry.padId === 'string')
      .map((entry) => [entry.padId, entry]));
};

const writeIndex = async (entries: Map<string, TrashEntry>) => {
  await db.set(INDEX_KEY, {entries: [...entries.values()]});
};

const withPadLock = async <T>(padId: string, fn: () => Promise<T>): Promise<T> => {
  const locks = locksByPad;
  const previous = locks.get(padId) ?? Promise.resolve();
  const current = previous.then(fn, fn);
  locks.set(padId, current);
  try {
    return await current;
  } finally {
    if (locks.get(padId) === current) locks.delete(padId);
  }
};

const locksByPad = new Map<string, Promise<unknown>>();

const copyKey = async (source: string, destination: string) => {
  const value = await db.get(source);
  if (value != null) await db.set(destination, value);
};

const moveKey = async (source: string, destination: string) => {
  await copyKey(source, destination);
  await db.remove(source);
};

const trashKeyPrefix = (padId: string) => `${MAIN_PREFIX}${padId}`;

exports.movePadToTrash = async (padId: string): Promise<TrashEntry> =>
    await withPadLock(padId, async () => {
      const entries = await readIndex();
      if (entries.has(padId)) return entries.get(padId)!;
      if (!await padManager.doesPadExist(padId)) {
        throw new Error(`pad ${padId} does not exist`);
      }
      padManager.removePadFromList(padId);
      if (padId.includes('$')) {
        const groupID = padId.substring(0, padId.indexOf('$'));
        const group = await db.get(`group:${groupID}`);
        if (group?.pads) {
          delete group.pads[padId];
          await db.set(`group:${groupID}`, group);
        }
      }

      // Stop active editors from applying another revision while the key set
      // is being relocated. The pad is already absent from the all-pads
      // index; unrelated pads remain fully editable.
      padMessageHandler.kickSessionsFromPad(padId);
      padManager.unloadPad(padId);

      const keyPrefix = trashKeyPrefix(padId);
      const subKeys: string[] = await db.findKeys(`pad:${padId}:*`, null) || [];
      const readonlyId = await db.get(`pad2readonly:${padId}`);
      await moveKey(`pad:${padId}`, `${keyPrefix}:pad`);
      for (const key of subKeys) {
        await moveKey(key, `${keyPrefix}${key.slice(`pad:${padId}`.length)}`);
      }
      if (readonlyId != null) {
        await moveKey(`pad2readonly:${padId}`, `${keyPrefix}:pad2readonly`);
        await moveKey(`readonly2pad:${readonlyId}`, `${keyPrefix}:readonly2pad`);
      }
      const entry: TrashEntry = {
        padId,
        originalPadKey: `pad:${padId}`,
        trashedAt: Date.now(),
        keyPrefix,
      };
      entries.set(padId, entry);
      await writeIndex(entries);
      return entry;
    });

exports.restorePad = async (padId: string): Promise<TrashEntry> =>
    await withPadLock(padId, async () => {
      const entries = await readIndex();
      const entry = entries.get(padId);
      if (!entry) throw new Error(`pad ${padId} is not in the recycle bin`);
      if (await padManager.doesPadExist(padId)) {
        throw new Error(`pad ${padId} already exists`);
      }

      const storedKeys: string[] = await db.findKeys(`${entry.keyPrefix}:*`, null) || [];
      for (const storedKey of storedKeys) {
        const suffix = storedKey.slice(entry.keyPrefix.length);
        if (suffix === ':pad') {
          await moveKey(storedKey, `pad:${padId}`);
        } else if (suffix === ':pad2readonly') {
          await moveKey(storedKey, `pad2readonly:${padId}`);
        } else if (suffix === ':readonly2pad') {
          const readonlyId = await db.get(storedKey);
          if (typeof readonlyId === 'string' && readonlyId) {
            await moveKey(storedKey, `readonly2pad:${readonlyId}`);
          } else {
            await db.remove(storedKey);
          }
        } else {
          await moveKey(storedKey, `pad:${padId}${suffix}`);
        }
      }
      // Reload through PadManager so the all-pads cache/index includes the
      // restored pad immediately, without waiting for the first editor to
      // open it.
      await padManager.getPad(padId);
      if (padId.includes('$')) {
        const groupID = padId.substring(0, padId.indexOf('$'));
        await db.setSub(`group:${groupID}`, ['pads', padId], 1);
      }

      entries.delete(padId);
      await writeIndex(entries);
      return entry;
    });

exports.deletePermanently = async (padId: string): Promise<void> => {
  await withPadLock(padId, async () => {
    const entries = await readIndex();
    const entry = entries.get(padId);
    if (!entry) return;
    const storedKeys: string[] = await db.findKeys(`${entry.keyPrefix}:*`, null) || [];
    const mainRecord = await db.get(`${entry.keyPrefix}:pad`);
    const authorIds = Object.values(mainRecord?.pool?.numToAttrib || {})
        .filter((attrib: unknown) => Array.isArray(attrib) && attrib[0] === 'author' && attrib[1])
        .map((attrib: unknown) => (attrib as [string, string])[1]);
    await Promise.all(storedKeys.map((key) => db.remove(key)));
    await Promise.all(authorIds.map((authorId: string) =>
        authorManager.removePad(authorId, padId)));
    entries.delete(padId);
    await writeIndex(entries);
  });
};

exports.listTrash = async (): Promise<TrashEntry[]> =>
    [...(await readIndex()).values()].sort((a, b) => b.trashedAt - a.trashedAt);

exports.isTrashed = async (padId: string): Promise<boolean> =>
    (await readIndex()).has(padId);

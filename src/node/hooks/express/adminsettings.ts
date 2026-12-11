'use strict';


import {PAD_FILTERS, PadFilter, PadQueryResult, PadSearchQuery} from "../../types/PadSearchQuery";
import log4js from 'log4js';
import {StreamingZipWriter, bufferToReadable} from '../../utils/StreamingZip';

const fsp = require('fs').promises;
const hooks = require('../../../static/js/pluginfw/hooks');
const plugins = require('../../../static/js/pluginfw/plugins');
import settings, {getEpVersion, getGitCommit, reloadSettings} from '../../utils/Settings';
import {getLatestVersion} from '../../utils/UpdateCheck';
import {redactSettings} from '../../utils/AdminSettingsRedact';
const padManager = require('../../db/PadManager');
const db = require('../../db/DB');
const api = require('../../db/API');
const padTrashManager = require('../../db/PadTrashManager');
import {deleteRevisions} from '../../utils/Cleanup';


const queryPadLimit = 12;
// Cap on concurrent `padManager.getPad()` calls while hydrating the pad
// universe for filter chip / non-name sort. The old per-sortBy handlers
// awaited each getPad sequentially (concurrency = 1); the unified
// pipeline used to issue Promise.all over the full candidate set, which
// can fan out to thousands of in-flight DB reads on busy deployments.
// 16 is empirically enough to saturate a single ueberDB driver without
// pushing the event loop into back-pressure.
const PAD_HYDRATE_CONCURRENCY = 16;
const logger = log4js.getLogger('adminSettings');

const bulkManagementEnabled = () =>
    !!(settings.adminBulkPads && settings.adminBulkPads.enabled);

const parseTimestamp = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const normalizeTimestampFilter = (value: unknown): number | null => {
  const timestamp = parseTimestamp(value);
  return timestamp == null ? null : timestamp;
};

const sanitizePadIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && id.length <= 200)
      .slice(0, 1000);
};

const safeZipName = (padId: string, usedNames: Set<string>): string => {
  const base = padId
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
      .replace(/^\.+/, '_')
      .slice(0, 120) || 'pad';
  let candidate = `${base}.txt`;
  let suffix = 1;
  while (usedNames.has(candidate)) {
    candidate = `${base}-${suffix++}.txt`;
  }
  usedNames.add(candidate);
  return candidate;
};

const streamPadExport = async (req: any, res: any) => {
  if (!req.session?.user?.is_admin) {
    res.status(403).json({error: 'forbidden'});
    return;
  }
  if (!bulkManagementEnabled()) {
    res.status(403).json({error: 'disabled'});
    return;
  }
  const maxExportPads = Number.isSafeInteger(settings.adminBulkPads?.maxExportPads) &&
      (settings.adminBulkPads.maxExportPads as number) > 0
    ? Math.min(1000, settings.adminBulkPads.maxExportPads as number)
    : 1000;
  const configuredConcurrency = Number(settings.adminBulkPads?.exportConcurrency) || 4;
  const concurrency = Math.max(1, Math.min(8, configuredConcurrency));
  const ids = sanitizePadIds(req.body?.padIds).slice(0, maxExportPads);
  if (ids.length === 0) {
    res.status(400).json({error: 'padIds required'});
    return;
  }
  const existence = await mapWithConcurrency(ids, PAD_HYDRATE_CONCURRENCY,
      async (padId: string) => await padManager.doesPadExist(padId));
  const existingIds = ids.filter((_, index) => existence[index]);
  if (existingIds.length === 0) {
    res.status(404).json({error: 'no pads found'});
    return;
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition',
      `attachment; filename="etherpad-export-${new Date().toISOString().slice(0, 10)}.zip"`);
  res.setHeader('Cache-Control', 'no-store');

  const zip = new StreamingZipWriter(res);
  const usedNames = new Set<string>();
  let nextPad = 0;
  const worker = async () => {
    while (nextPad < existingIds.length) {
      const padId = existingIds[nextPad++];
      const pad = await padManager.getPad(padId);
      await zip.addFile(safeZipName(padId, usedNames), bufferToReadable(pad.text()));
    }
  };
  try {
    await Promise.all(Array.from({length: Math.min(concurrency, existingIds.length)}, worker));
    await zip.close();
  } catch (err) {
    logger.error(`bulk pad export failed: ${safeErr(err)}`);
    res.destroy(err as Error);
  }
};

const resolveAuthorFilter = async (authorPattern: string): Promise<Set<string> | null> => {
  const pattern = authorPattern.trim().toLowerCase();
  if (!pattern) return null;
  const authorManager = require('../../db/AuthorManager');
  const authorKeys: string[] = await db.findKeys('globalAuthor:*', null) || [];
  const matches = new Set<string>();
  for (const key of authorKeys) {
    const authorID = key.substring('globalAuthor:'.length);
    const record = await db.get(key);
    const name = record && typeof record.name === 'string' ? record.name : '';
    if (authorID.toLowerCase().includes(pattern) || name.toLowerCase().includes(pattern)) {
      matches.add(authorID);
    }
  }
  return matches;
};

// Errors thrown while reading a pad record can embed the raw stored value
// in their message — e.g. Pad.init's `'pool' in value` TypeError stringifies
// the offending value ("Cannot use 'in' operator to search for 'pool' in
// <value>"). For a corrupt record that value may be actual pad text, so
// logging it verbatim would leak content, bloat the log, and let embedded
// newlines forge log lines. Reduce any error to its name plus a single-line,
// length-capped message before logging.
const safeErr = (err: unknown): string => {
  const e = err as {name?: unknown, message?: unknown} | null;
  const name = (e && typeof e.name === 'string' && e.name) || 'Error';
  const msg = String((e && e.message) ?? err ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 120);
  return `${name}: ${msg}`;
};

// Concurrency-limited Promise.all replacement. Preserves the input
// order in the returned array (caller slices later). Used by padLoad
// to bound DB reads during hydration.
async function mapWithConcurrency<T, R>(
    items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  const workers = Array.from({length: Math.min(limit, items.length)}, worker);
  await Promise.all(workers);
  return out;
}


exports.socketio = (hookName: string, {io}: any) => {
  io.of('/settings').on('connection', (socket: any) => {
    // @ts-ignore
    const {session: {user: {is_admin: isAdmin} = {}} = {}} = socket.conn.request;
    if (!isAdmin) {
      // Previously this branch silently returned, so a non-admin client
      // (e.g. a misrouted Traefik / OIDC session that didn't carry the
      // admin cookie) would connect, emit load/save, and get nothing
      // back — no error toast, no way to tell the save was ignored. Emit
      // a dedicated event the SPA can surface, then drop the socket.
      socket.emit('admin_auth_error',
          {message: 'Not authenticated as admin. Re-authenticate and retry.'});
      socket.disconnect(true);
      return;
    }

    // Sent on connect, independent of `load`: `load` emits nothing when the
    // settings file can't be read (e.g. running on defaults without
    // settings.json), and the update UI waits for the tier before it does
    // anything (issue #8573).
    socket.emit('updatesTier', settings.updates.tier);

    socket.on('load', async (query: string): Promise<any> => {
      let data;
      try {
        data = await fsp.readFile(settings.settingsFilename, 'utf8');
      } catch (err) {
        return logger.error(`Error loading settings: ${err}`);
      }
      const flags = {
        gdprAuthorErasure: !!(settings.gdprAuthorErasure &&
            settings.gdprAuthorErasure.enabled),
        adminBulkPads: bulkManagementEnabled(),
        // The admin UI reads the tier from here instead of probing
        // /admin/update/status, which is not registered when the tier is
        // "off" (issue #8573). Sent only to admin sockets.
        updatesTier: settings.updates.tier,
      };
      if (settings.showSettingsInAdminPage === false) {
        socket.emit('settings', {results: 'NOT_ALLOWED', flags});
      } else {
        const resolved = redactSettings(settings);
        socket.emit('settings', {results: data, resolved, flags});
      }
    });

    socket.on('saveSettings', async (newSettings: string) => {
      logger.info('Admin request to save settings through a socket on /admin/settings');
      try {
        await fsp.writeFile(settings.settingsFilename, newSettings);
        socket.emit('saveprogress', 'saved');
      } catch (err) {
        logger.error(`Error saving settings: ${err}`);
        socket.emit('saveprogress', 'error', {message: String(err)});
      }
    });


    type ShoutMessage = {
      message: string,
      sticky: boolean,
    }

    socket.on('shout', (message: ShoutMessage) => {
      const messageToSend = {
        type: "COLLABROOM",
        data: {
          type: "shoutMessage",
          payload: {
            message: message,
            timestamp: Date.now()
          }
        }
      }

      io.of('/settings').emit('shout', messageToSend);
      io.sockets.emit('shout', messageToSend);
    })


    socket.on('help', () => {
      const gitCommit = getGitCommit();
      const epVersion = getEpVersion();

      const hooks: Map<string, Map<string, string>> = plugins.getHooks('hooks', false);
      const clientHooks: Map<string, Map<string, string>> = plugins.getHooks('client_hooks', false);

      function mapToObject(map: Map<string, any>) {
        let obj = Object.create(null);
        for (let [k, v] of map) {
          if (v instanceof Map) {
            obj[k] = mapToObject(v);
          } else {
            obj[k] = v;
          }
        }
        return obj;
      }

      socket.emit('reply:help', {
        gitCommit,
        epVersion,
        installedPlugins: plugins.getPlugins(),
        installedParts: plugins.getParts(),
        installedServerHooks: mapToObject(hooks),
        installedClientHooks: mapToObject(clientHooks),
        latestVersion: getLatestVersion(),
        // False when privacy.updateCheck is off: latestVersion is then never
        // known, so the help page must not claim the install is up to date.
        versionCheck: settings.privacy.updateCheck !== false,
      })
    });


    socket.on('padLoad', async (query: PadSearchQuery) => {
     try {
      const includeTrashed = query.includeTrashed === true || query.filter === 'trash';
      let candidateNames: string[];
      const trashByName = new Map<string, any>();
      if (includeTrashed) {
        const trash = await padTrashManager.listTrash();
        trash.forEach((entry: any) => trashByName.set(entry.padId, entry));
        candidateNames = trash.map((entry: any) => entry.padId);
      } else {
        const {padIDs} = await padManager.listAllPads();
        candidateNames = padIDs;
      }
      if (query.pattern) {
        candidateNames = candidateNames.filter(
            (padName: string) => padName.includes(query.pattern));
      }

      // ── 2. Resolve filter chip ──────────────────────────────────────
      // PadPage sends a chip id; "all" (default) means no additional
      // filtering. We accept missing values from older clients gracefully.
      const filter: PadFilter =
          (query.filter && PAD_FILTERS.includes(query.filter)) ? query.filter : 'all';

      // ── 3. Decide whether we need full metadata for every candidate ──
      // The fast path — name-sort with no filter chip — only needs to
      // hydrate metadata for the 12-row page slice. Any other path
      // (filter chip OR non-name sort) requires every candidate's revs
      // / users / lastEdited up front so we can sort and slice against
      // the right universe. The expensive call is `padManager.getPad`;
      // user counts come from an in-memory map.
      const createdAfter = normalizeTimestampFilter(query.createdAfter);
      const createdBefore = normalizeTimestampFilter(query.createdBefore);
      const editedAfter = normalizeTimestampFilter(query.editedAfter);
      const editedBefore = normalizeTimestampFilter(query.editedBefore);
      const authorMatches = await resolveAuthorFilter(query.authorId || '');
      const hasAdvancedFilter = createdAfter != null || createdBefore != null ||
          editedAfter != null || editedBefore != null || authorMatches != null;
      const needsFullScan = filter !== 'all' || query.sortBy !== 'padName' || hasAdvancedFilter;

      const loadActiveMeta = async (padName: string): Promise<PadQueryResult> => {
        // A single unreadable record must not take out the whole listing.
        // `findKeys('pad:*', '*:*:*')` returns every key under the `pad:`
        // prefix, including legacy/foreign or migration-corrupted records
        // (e.g. a value stored as a JSON *string* rather than a pad object,
        // which makes Pad.init throw `'pool' in value`). Before this guard
        // one such key rejected the whole `padLoad` handler — the admin
        // "Manage pads" page then showed *no* pads at all (issue #7935) and
        // the unhandled rejection could exit the server. Surfacing the bad
        // pad with zeroed metadata lets an admin see and delete it instead.
        try {
          const pad = await padManager.getPad(padName);
          const head = pad.getHeadRevisionNumber();
          const createdAt = head >= 0 ? Number(await pad.getRevisionDate(0)) : 0;
          const lastEdited = head >= 0 ? Number(await pad.getRevisionDate(head)) : 0;
          const authorId = head >= 0 ? await pad.getRevisionAuthor(0) : '';
          const authorIds = new Set<string>(pad.getAllAuthors());
          if (authorId) authorIds.add(authorId);
          return {
            padName,
            createdAt,
            lastEdited,
            authorId,
            authorIds: [...authorIds],
            userCount: api.padUsersCount(padName).padUsersCount,
            revisionNumber: head,
          };
        } catch (err) {
          logger.warn(`padLoad: skipping unreadable pad "${padName}": ${safeErr(err)}`);
          return {
            padName, createdAt: 0, lastEdited: 0, authorId: '',
            userCount: 0, revisionNumber: 0,
          };
        }
      };

      const loadTrashMeta = async (padName: string): Promise<PadQueryResult> => {
        const trash = trashByName.get(padName);
        const mainRecord = trash ? await db.get(`${trash.keyPrefix}:pad`) : null;
        const head = typeof mainRecord?.head === 'number' ? mainRecord.head : -1;
        const rev0 = head >= 0 ? await db.get(`${trash.keyPrefix}:revs:0`) : null;
        const headRev = head >= 0 ? await db.get(`${trash.keyPrefix}:revs:${head}`) : null;
        const authorIds = Object.values(mainRecord?.pool?.numToAttrib || {})
            .filter((attrib: unknown) => Array.isArray(attrib) && attrib[0] === 'author' && attrib[1])
            .map((attrib: unknown) => (attrib as [string, string])[1]);
        return {
          padName,
          createdAt: rev0?.meta?.timestamp ?? 0,
          lastEdited: headRev?.meta?.timestamp ?? 0,
          authorId: rev0?.meta?.author ?? '',
          userCount: 0,
          revisionNumber: Math.max(head, 0),
          authorIds,
          trashedAt: trash?.trashedAt ?? Date.now(),
        };
      };

      const loadMeta = includeTrashed ? loadTrashMeta : loadActiveMeta;

      // Lazily lifted so we don't load every pad twice on the fast path.
      let hydrated: PadQueryResult[] | null = null;
      const hydrateAll = async () => {
        if (hydrated == null) {
          hydrated = await mapWithConcurrency(
              candidateNames, PAD_HYDRATE_CONCURRENCY, loadMeta);
        }
        return hydrated;
      };

      // ── 4. Filter chip — applied to hydrated metadata ────────────────
      // Bucket boundaries match the client chips in PadPage.tsx so the
      // counts on the stats cards keep meaning the same thing. Compute
      // `now` once per request so a pad doesn't slip between buckets
      // mid-loop.
      const now = Date.now();
      const isRecent = (lastEdited: number) => now - lastEdited < 86_400_000 * 7;
      const isStale  = (lastEdited: number) => now - lastEdited > 86_400_000 * 365;
      const matchesFilter = (m: PadQueryResult) => {
        if (createdAfter != null && m.createdAt < createdAfter) return false;
        if (createdBefore != null && m.createdAt > createdBefore) return false;
        if (editedAfter != null && Number(m.lastEdited) < editedAfter) return false;
        if (editedBefore != null && Number(m.lastEdited) > editedBefore) return false;
        if (authorMatches && !authorMatches.has(m.authorId) &&
            !m.authorIds?.some((id) => authorMatches.has(id))) return false;
        switch (filter) {
          case 'active': return m.userCount > 0;
          case 'recent': return isRecent(Number(m.lastEdited));
          case 'empty':  return m.revisionNumber === 0;
          case 'stale':  return isStale(Number(m.lastEdited));
          default:       return true;
        }
      };

      // ── 5. Total — i.e. the count the pagination footer reflects ────
      // For the fast path this is just the pattern-filtered name list;
      // for full-scan we report the post-chip total.
      let totalNames: string[] | null = needsFullScan ? null : candidateNames;
      let postFilterMetas: PadQueryResult[] | null = null;
      if (needsFullScan) {
        postFilterMetas = (await hydrateAll()).filter(matchesFilter);
      }
      const total = needsFullScan ? postFilterMetas!.length : totalNames!.length;

      // ── 6. Clamp offset/limit ──────────────────────────────────────
      const maxOffset = Math.max(total - 1, 0);
      if (query.offset && query.offset < 0) {
        query.offset = 0;
      } else if (query.offset > maxOffset) {
        query.offset = maxOffset;
      }
      if (query.limit && query.limit < 0) {
        query.limit = 0;
      } else if (query.limit > queryPadLimit) {
        query.limit = queryPadLimit;
      }

      // ── 7. Sort + slice ────────────────────────────────────────────
      const dir = query.ascending ? 1 : -1;
      const cmpStr = (a: string, b: string) => a < b ? -dir : a > b ? dir : 0;
      const cmpNum = (a: number, b: number) => a < b ? -dir : a > b ? dir : 0;

      let results: PadQueryResult[];
      if (needsFullScan) {
        const sorted = postFilterMetas!.sort((a, b) => {
          switch (query.sortBy) {
            case 'padName':        return cmpStr(a.padName, b.padName);
            case 'revisionNumber': return cmpNum(a.revisionNumber, b.revisionNumber);
            case 'userCount':      return cmpNum(a.userCount, b.userCount);
            case 'lastEdited':     return cmpNum(a.lastEdited, b.lastEdited);
            case 'createdAt':      return cmpNum(a.createdAt, b.createdAt);
            default:               return 0;
          }
        });
        results = sorted.slice(query.offset, query.offset + query.limit);
      } else {
        const sliceNames = totalNames!.sort(cmpStr).slice(query.offset, query.offset + query.limit);
        results = await Promise.all(sliceNames.map(loadMeta));
      }

      const data: {total: number, results?: PadQueryResult[]} = {total, results};
      socket.emit('results:padLoad', data);
     } catch (err) {
      // Never leave the SPA hanging on a missing reply (it would show an
      // empty "No results" state forever) and never let this bubble up to
      // the process-level unhandledRejection handler, which would exit the
      // whole server. Always emit a terminal reply for the request.
      logger.error(`padLoad failed: ${safeErr(err)}`);
      socket.emit('results:padLoad',
          {total: 0, results: [], error: safeErr(err)});
     }
    })

    const runBulkPadAction = async (
        socket: any,
        event: string,
        ids: string[],
        action: (padId: string) => Promise<unknown>,
    ) => {
      if (!bulkManagementEnabled()) {
        socket.emit(`results:${event}`, {
          requested: ids.length, succeeded: [],
          failed: ids.map((padId) => ({padId, error: 'disabled'})),
          error: 'disabled',
        });
        return;
      }
      const succeeded: string[] = [];
      const failed: Array<{padId: string, error: string}> = [];
      await mapWithConcurrency(ids, 8, async (padId) => {
        try {
          await action(padId);
          succeeded.push(padId);
        } catch (err) {
          logger.warn(`${event} failed for "${padId}": ${safeErr(err)}`);
          failed.push({padId, error: safeErr(err)});
        }
      });
      socket.emit(`results:${event}`, {requested: ids.length, succeeded, failed});
    };

    socket.on('archivePad', async (padId: string) => {
      try {
        if (!bulkManagementEnabled()) {
          socket.emit('results:archivePad', {padId, error: 'disabled'});
          return;
        }
        await padTrashManager.movePadToTrash(padId);
        socket.emit('results:archivePad', {padId});
      } catch (err) {
        logger.error(`archivePad failed for "${padId}": ${safeErr(err)}`);
        socket.emit('results:archivePad', {padId, error: safeErr(err)});
      }
    });

    socket.on('bulkArchivePads', async (payload: unknown) => {
      const ids = sanitizePadIds(payload);
      await runBulkPadAction(socket, 'bulkArchivePads', ids,
          (padId) => padTrashManager.movePadToTrash(padId));
    });

    socket.on('bulkRestorePads', async (payload: unknown) => {
      const ids = sanitizePadIds(payload);
      await runBulkPadAction(socket, 'bulkRestorePads', ids,
          (padId) => padTrashManager.restorePad(padId));
    });

    socket.on('bulkDeletePads', async (payload: unknown) => {
      const ids = sanitizePadIds(payload);
      await runBulkPadAction(socket, 'bulkDeletePads', ids,
          (padId) => padTrashManager.deletePermanently(padId));
    });


    socket.on('deletePad', async (padId: string) => {
      try {
        if (await padManager.doesPadExists(padId)) {
          try {
            // Healthy pad — full relational cleanup (revs, chat, readonly,
            // authors, deletion token, hooks).
            logger.info(`Deleting pad: ${padId}`);
            const pad = await padManager.getPad(padId);
            await pad.remove();
            socket.emit('results:deletePad', padId);
            return;
          } catch (err) {
            // getPad() runs isValidPadId() and rejects ids that are no longer
            // valid — e.g. legacy '.'/'..' pads created before that validation
            // was tightened. Don't give up: fall through to the raw key purge
            // below so the orphan can still be deleted from the admin UI.
            logger.warn(`Relational cleanup failed for "${padId}" ` +
                `(${safeErr(err)}); falling back to raw key purge`);
          }
        }

        // doesPadExists() is false either because nothing is stored under
        // this id, or because the record is unreadable (a non-object value
        // leaves `value.atext` undefined). The latter is exactly what
        // padLoad now surfaces with zeroed metadata — getPad()/Pad.remove()
        // would throw on it, so fall back to a raw key purge. Without this
        // the surfaced corrupt pad is undeletable from the admin UI.
        const raw = await db.get(`pad:${padId}`);
        if (raw != null) {
          logger.info(`Deleting unreadable pad record via raw key purge: ${padId}`);
          // Best-effort sweep of sub-keys (revs/chat/deletionToken/…) and
          // the readonly mapping, then the main key + pad-list/cache entry.
          const subKeys: string[] = (await db.findKeys(`pad:${padId}:*`, null)) || [];
          await Promise.all(subKeys.map((k) => db.remove(k)));
          await db.remove(`pad2readonly:${padId}`);
          await padManager.removePad(padId);
        }
        // Always emit a terminal reply (even for an already-absent id) so the
        // UI clears the row instead of silently doing nothing.
        socket.emit('results:deletePad', padId);
      } catch (err) {
        logger.error(`deletePad failed for "${padId}": ${safeErr(err)}`);
      }
    })

   type PadCreationOptions = {
     padName: string,
   }

   socket.on('createPad', async ({padName}: PadCreationOptions)=>{
    const padExists = await padManager.doesPadExists(padName);
    if (padExists) {
     socket.emit('results:createPad', {
      error: 'Pad already exists',
     });
     return;
    }
    padManager.getPad(padName);
     socket.emit('results:createPad', {
      success: `Pad created ${padName}`,
     });
     return;
   })

    socket.on('cleanupPadRevisions', async (padId: string) => {
     if (!settings.cleanup.enabled) {
      socket.emit('results:cleanupPadRevisions', {
       error: 'Cleanup disabled. Enable cleanup in settings.json: cleanup.enabled => true',
      });
      return;
     }

     const padExists = await padManager.doesPadExists(padId);
     if (padExists) {
      logger.info(`Cleanup pad revisions: ${padId}`);
      try {
       const result = await deleteRevisions(padId, settings.cleanup.keepRevisions)
       if (result) {
        socket.emit('results:cleanupPadRevisions', {
         padId: padId,
         keepRevisions: settings.cleanup.keepRevisions,
        });
        logger.info('successful cleaned up pad: ', padId)
       } else {
        socket.emit('results:cleanupPadRevisions', {
         error: 'Error cleaning up pad',
        });
       }
      } catch (err: any) {
       logger.error(`Error in pad ${padId}: ${err.stack || err}`);
       socket.emit('results:cleanupPadRevisions', {
        error: err.toString(),
       });
       return;
      }
     }
    })

    const authorManager = require('../../db/AuthorManager');

    // The admin author-erasure UI (PR #7667) is gated as a single
    // feature: when gdprAuthorErasure.enabled is false, all three
    // socket handlers refuse so the page is fully off by default per
    // project rule "new features behind a feature flag, disabled by
    // default" (Qodo Compliance ID 6). The destructive
    // anonymizeAuthor stays gated as before; the read paths
    // (authorLoad / preview) are also gated so listing data isn't
    // exposed without an explicit opt-in.
    const erasureEnabled = () =>
        !!(settings.gdprAuthorErasure && settings.gdprAuthorErasure.enabled);

    socket.on('authorLoad', async (payload: any) => {
      try {
        if (!erasureEnabled()) {
          socket.emit('results:authorLoad',
              {total: 0, results: [], error: 'disabled'});
          return;
        }
        const query = payload || {};
        const data = await authorManager.searchAuthors({
          pattern: query.pattern || '',
          offset: query.offset || 0,
          limit: query.limit || 12,
          sortBy: query.sortBy === 'lastSeen' ? 'lastSeen' : 'name',
          ascending: query.ascending !== false,
          includeErased: query.includeErased === true,
        });
        socket.emit('results:authorLoad', data);
      } catch (err: any) {
        logger.error(`authorLoad failed: ${err.stack || err}`);
        socket.emit('results:authorLoad',
            {total: 0, results: [], error: String(err.message || err)});
      }
    });

    socket.on('anonymizeAuthorPreview', async (payload: any) => {
      const authorID = payload?.authorID;
      try {
        if (!erasureEnabled()) {
          socket.emit('results:anonymizeAuthorPreview',
              {authorID, error: 'disabled'});
          return;
        }
        if (!authorID) {
          socket.emit('results:anonymizeAuthorPreview',
              {authorID, error: 'authorID is required'});
          return;
        }
        const rec = await authorManager.getAuthor(authorID);
        const counters =
            await authorManager.anonymizeAuthor(authorID, {dryRun: true});
        socket.emit('results:anonymizeAuthorPreview',
            {authorID, name: rec ? rec.name : null, ...counters});
      } catch (err: any) {
        logger.error(`anonymizeAuthorPreview failed: ${err.stack || err}`);
        socket.emit('results:anonymizeAuthorPreview',
            {authorID, error: String(err.message || err)});
      }
    });

    socket.on('anonymizeAuthor', async (payload: any) => {
      const authorID = payload?.authorID;
      try {
        if (!erasureEnabled()) {
          socket.emit('results:anonymizeAuthor', {authorID, error: 'disabled'});
          return;
        }
        if (!authorID) {
          socket.emit('results:anonymizeAuthor',
              {authorID, error: 'authorID is required'});
          return;
        }
        const counters = await authorManager.anonymizeAuthor(authorID);
        logger.info(`anonymizeAuthor (admin socket): ${authorID}`);
        socket.emit('results:anonymizeAuthor', {authorID, ...counters});
      } catch (err: any) {
        logger.error(`anonymizeAuthor failed: ${err.stack || err}`);
        socket.emit('results:anonymizeAuthor',
            {authorID, error: String(err.message || err)});
      }
    });

    socket.on('restartServer', async () => {
      logger.info('Admin request to restart server through a socket on /admin/settings');
      reloadSettings();
      await plugins.update();
      await hooks.aCallAll('loadSettings', {settings});
      await hooks.aCallAll('restartServer');
    });
  });
};

exports.expressCreateServer = (_hookName: string, {app}: any) => {
  app.post('/admin/pads/export', (req: any, res: any) => {
    streamPadExport(req, res).catch((err) => {
      logger.error(`bulk pad export failed: ${safeErr(err)}`);
      if (!res.headersSent) res.status(500).json({error: 'export failed'});
      else res.destroy(err);
    });
  });
};


const searchPad = async (query: PadSearchQuery) => {

}

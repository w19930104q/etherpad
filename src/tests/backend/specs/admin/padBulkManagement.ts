'use strict';

import {strict as assert} from 'assert';
import setCookieParser from 'set-cookie-parser';

const io = require('socket.io-client');
const common = require('../../common');
const settings = require('../../../../node/utils/Settings');
const padManager = require('../../../../node/db/PadManager');
const db = require('../../../../node/db/DB');

const adminSocket = async () => {
  settings.users = settings.users || {};
  settings.users['test-admin'] = {password: 'test-admin-password', is_admin: true};
  const savedRequireAuthentication = settings.requireAuthentication;
  settings.requireAuthentication = true;
  let res: any;
  try {
    res = await (common.agent as any)
        .get('/admin/')
        .auth('test-admin', 'test-admin-password');
  } finally {
    settings.requireAuthentication = savedRequireAuthentication;
  }
  const cookies = setCookieParser.parse(res, {map: true});
  const cookieHeader = Object.entries(cookies)
      .map(([name, cookie]: [string, any]) =>
          `${name}=${encodeURIComponent(cookie.value)}`)
      .join('; ');
  const socket = io(`${common.baseUrl}/settings`, {
    forceNew: true,
    query: {cookie: cookieHeader},
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
};

const ask = (socket: any, event: string, payload: unknown, replyEvent: string) =>
    new Promise<any>((resolve) => {
      socket.once(replyEvent, resolve);
      socket.emit(event, payload);
    });

describe(__filename, function () {
  this.timeout(120000);
  let socket: any;
  const tag = `padBulk-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const padIds = [`${tag}-alpha`, `${tag}-beta`];
  let savedFlag: any;

  before(async () => {
    await common.init();
    savedFlag = settings.adminBulkPads;
    settings.adminBulkPads = {
      ...settings.adminBulkPads,
      enabled: true,
      maxExportPads: 1000,
      exportConcurrency: 2,
    };
    socket = await adminSocket();

    const first = await padManager.getPad(padIds[0], '');
    await first.setText('alpha content\n', `author-${tag}-alpha`);
    const second = await padManager.getPad(padIds[1], '');
    await second.setText('beta content\n', `author-${tag}-beta`);
  });

  after(async () => {
    socket?.disconnect();
    settings.adminBulkPads = savedFlag;
    for (const padId of padIds) {
      const keys = [
        `pad:${padId}`,
        `padTrash:pad:${padId}:pad`,
      ];
      for (const key of keys) {
        if (await db.get(key)) await db.remove(key);
      }
      const subKeys = await db.findKeys(`pad:${padId}:*`, null) || [];
      const trashKeys = await db.findKeys(`padTrash:pad:${padId}:*`, null) || [];
      await Promise.all([...subKeys, ...trashKeys].map((key: string) => db.remove(key)));
    }
    await db.remove('padTrash:index');
  });

  it('filters by creation/last-edit window and creator', async () => {
    const baseQuery = {
      pattern: tag, offset: 0, limit: 12, sortBy: 'padName',
      ascending: true, filter: 'all',
    };
    const all = await ask(socket, 'padLoad', baseQuery, 'results:padLoad');
    assert.equal(all.total, 2);
    const createdAt = all.results[0].createdAt;

    const byAuthor = await ask(socket, 'padLoad', {
      ...baseQuery,
      authorId: `author-${tag}-alpha`,
    }, 'results:padLoad');
    assert.equal(byAuthor.total, 1);
    assert.equal(byAuthor.results[0].padName, padIds[0]);

    const byWindow = await ask(socket, 'padLoad', {
      ...baseQuery,
      createdAfter: createdAt - 1000,
      createdBefore: createdAt + 1000,
      editedAfter: createdAt - 1000,
      editedBefore: createdAt + 1000,
    }, 'results:padLoad');
    assert.equal(byWindow.total, 2);
  });

  it('archives, restores and permanently deletes through bulk socket operations', async () => {
    const archived = await ask(socket, 'bulkArchivePads', [padIds[0]], 'results:bulkArchivePads');
    assert.deepEqual(archived.succeeded, [padIds[0]]);
    assert.equal(await padManager.doesPadExist(padIds[0]), false);

    const trash = await ask(socket, 'padLoad', {
      pattern: tag, offset: 0, limit: 12, sortBy: 'padName',
      ascending: true, filter: 'trash', includeTrashed: true,
    }, 'results:padLoad');
    assert.equal(trash.total, 1);
    assert.equal(trash.results[0].padName, padIds[0]);

    const restored = await ask(socket, 'bulkRestorePads', [padIds[0]], 'results:bulkRestorePads');
    assert.deepEqual(restored.succeeded, [padIds[0]]);
    assert.equal(await padManager.doesPadExist(padIds[0]), true);

    await ask(socket, 'bulkArchivePads', [padIds[1]], 'results:bulkArchivePads');
    const deleted = await ask(socket, 'bulkDeletePads', [padIds[1]], 'results:bulkDeletePads');
    assert.deepEqual(deleted.succeeded, [padIds[1]]);
    assert.equal(await db.get(`padTrash:pad:${padIds[1]}:pad`), null);
  });

  it('streams a ZIP export without buffering the whole request body', async () => {
    const res = await (common.agent as any)
        .post('/admin/pads/export')
        .auth('test-admin', 'test-admin-password')
        .send({padIds})
        .bufferType(Buffer);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/zip');
    assert.equal(res.body.subarray(0, 2).toString('latin1'), 'PK');
  });

  it('refuses bulk operations while the feature flag is disabled', async () => {
    const saved = settings.adminBulkPads.enabled;
    settings.adminBulkPads.enabled = false;
    try {
      const response = await ask(socket, 'bulkArchivePads', padIds, 'results:bulkArchivePads');
      assert.equal(response.error, 'disabled');
      assert.deepEqual(response.succeeded, []);
    } finally {
      settings.adminBulkPads.enabled = saved;
    }
  });
});

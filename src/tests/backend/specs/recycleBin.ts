'use strict';

import {strict as assert} from 'assert';

const common = require('../common');
const settings = require('../../../node/utils/Settings');
const recycleBin = require('../../../node/utils/RecycleBin');
const padManager = require('../../../node/db/PadManager');

const makePadId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

describe(__filename, function () {
  this.timeout(120000);

  let agent: any;
  let apiVersion = '1';
  const padIds = new Set<string>();
  const originalRetentionDays = settings.recycleBin.retentionDays;
  const originalSweepIntervalHours = settings.recycleBin.sweepIntervalHours;

  const apiCall = async (functionName: string, query: Record<string, unknown> = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const qs = params.toString();
    const res = await agent
        .get(`/api/${apiVersion}/${functionName}${qs ? `?${qs}` : ''}`)
        .set('authorization', await common.generateJWTToken())
        .expect(200)
        .expect('Content-Type', /json/);
    return res.body;
  };

  const cleanupPad = async (padId: string) => {
    await recycleBin.purgeRecycleItem(padId).catch(() => undefined);
    if (await padManager.doesPadExist(padId)) {
      const pad = await padManager.getPad(padId);
      await pad.remove().catch(() => undefined);
    }
  };

  before(async function () {
    agent = await common.init();
    const root = await agent.get('/api/').expect(200);
    apiVersion = root.body.currentVersion || '1';
  });

  afterEach(async function () {
    settings.recycleBin.retentionDays = originalRetentionDays;
    settings.recycleBin.sweepIntervalHours = originalSweepIntervalHours;
    for (const padId of padIds) {
      await cleanupPad(padId);
    }
    padIds.clear();
  });

  it('moves a deleted pad to the recycle bin and restores identical content and history', async function () {
    const padId = makePadId('recycle_restore');
    padIds.add(padId);
    const documentText = `回收站完整内容 ${padId}\nSecond line with emoji 😀`;
    const expectedText = `${documentText}\n`;

    const created = await apiCall('createPad', {padID: padId});
    assert.equal(created.code, 0, JSON.stringify(created));

    const saved = await apiCall('setText', {padID: padId, text: documentText});
    assert.equal(saved.code, 0, JSON.stringify(saved));

    const beforeText = await apiCall('getText', {padID: padId});
    assert.equal(beforeText.code, 0, JSON.stringify(beforeText));
    assert.equal(beforeText.data.text, expectedText);

    const beforeRevisions = await apiCall('getRevisionsCount', {padID: padId});
    assert.equal(beforeRevisions.code, 0, JSON.stringify(beforeRevisions));
    const revisionCountBefore = beforeRevisions.data.revisions;

    const deleted = await apiCall('deletePad', {padID: padId});
    assert.equal(deleted.code, 0, JSON.stringify(deleted));

    const missing = await apiCall('getText', {padID: padId});
    assert.equal(missing.code, 1);
    assert.match(missing.message, /padID does not exist/);

    const listed = await apiCall('listRecycleBin', {pattern: padId, offset: 0, limit: 50});
    assert.equal(listed.code, 0, JSON.stringify(listed));
    const item = listed.data.results.find((candidate: any) => candidate.padId === padId);
    assert.ok(item, `recycle item missing: ${JSON.stringify(listed.data)}`);
    assert.equal(item.title, documentText.split('\n')[0].slice(0, 120));
    assert.ok(item.deletedAt > 0);
    assert.ok(item.expiresAt > item.deletedAt);
    assert.ok(item.keyCount >= 2, 'main record and at least one revision should be snapshotted');

    const restored = await apiCall('restorePad', {padID: padId});
    assert.equal(restored.code, 0, JSON.stringify(restored));
    assert.equal(restored.data.restored, true);

    const afterText = await apiCall('getText', {padID: padId});
    assert.equal(afterText.code, 0, JSON.stringify(afterText));
    assert.equal(afterText.data.text, expectedText);

    const afterRevisions = await apiCall('getRevisionsCount', {padID: padId});
    assert.equal(afterRevisions.code, 0, JSON.stringify(afterRevisions));
    assert.equal(afterRevisions.data.revisions, revisionCountBefore);

    assert.equal(await recycleBin.getRecycleItem(padId), null);
  });

  it('purges expired recycle items during the automatic sweep', async function () {
    settings.recycleBin.retentionDays = 1 / 86400; // One second, expressed in days.
    const padId = makePadId('recycle_expiry');
    padIds.add(padId);

    await padManager.getPad(padId, `expiring document ${padId}\n`);
    await recycleBin.recyclePad(padId);

    const beforeExpiry = await recycleBin.sweepExpired(Date.now());
    assert.ok(beforeExpiry.checked >= 1);
    assert.ok(await recycleBin.getRecycleItem(padId) != null);

    await new Promise((resolve) => setTimeout(resolve, 1150));

    const report = await recycleBin.sweepExpired();
    assert.equal(report.errors, 0, JSON.stringify(report));
    assert.equal(await recycleBin.getRecycleItem(padId), null);

    // The scheduler lifecycle is wired to the server hook and can be restarted.
    settings.recycleBin.sweepIntervalHours = 0.00001;
    recycleBin.start();
    recycleBin.stop();
  });

  it('serializes concurrent delete and restore so the document is never lost', async function () {
    for (let round = 0; round < 6; round++) {
      const padId = makePadId(`recycle_race_${round}`);
      padIds.add(padId);
      const documentLine = `race document ${round} ${padId}`;
      const expectedText = `${documentLine}\n`;

      await padManager.getPad(padId, documentLine);

      const outcomes = await Promise.all([
        recycleBin.recyclePad(padId),
        recycleBin.restorePad(padId),
      ]);
      assert.ok(outcomes[0].recycled);

      const activeExists = await padManager.doesPadExist(padId);
      const item = await recycleBin.getRecycleItem(padId);
      assert.ok(activeExists || item != null,
          `round ${round}: pad ${padId} was neither active nor in the recycle bin`);

      if (activeExists) {
        const pad = await padManager.getPad(padId);
        assert.equal(pad.text(), expectedText, `round ${round} active content changed`);
        await recycleBin.recyclePad(padId);
        await recycleBin.purgeRecycleItem(padId);
      } else {
        assert.ok(item, `round ${round}: missing recycle item`);
        const restored = await recycleBin.restorePad(padId);
        assert.equal(restored.restored, true);
        const pad = await padManager.getPad(padId);
        assert.equal(pad.text(), expectedText, `round ${round} restored content changed`);
        await pad.remove();
      }
    }
  });

  it('empties every recycle item, including more than one page of metadata', async function () {
    const emptyIds = [makePadId('recycle_empty'), makePadId('recycle_empty')];
    for (const padId of emptyIds) {
      padIds.add(padId);
      await padManager.getPad(padId, `empty-bin document ${padId}\n`);
      await recycleBin.recyclePad(padId);
    }

    const secondPage = await recycleBin.listRecycleItems(
        {pattern: 'recycle_empty', offset: '1', limit: '1'} as any);
    assert.equal(secondPage.total, 2);
    assert.equal(secondPage.results.length, 1);

    const result = await recycleBin.emptyRecycleBin();
    assert.equal(result.purged, 2);
    const listed = await recycleBin.listRecycleItems({pattern: 'recycle_empty', limit: 500});
    assert.equal(listed.total, 0);
  });

  it('rejects invalid retention configuration', function () {
    assert.throws(() => recycleBin.parseConfig({retentionDays: -1}), /retentionDays/);
    assert.throws(() => recycleBin.parseConfig({retentionDays: '30'}), /retentionDays/);
    assert.throws(() => recycleBin.parseConfig({sweepIntervalHours: 0}), /sweepIntervalHours/);
  });
});

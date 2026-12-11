'use strict';

/*
 * End-to-end coverage for the full-text search feature (settings.search.fullTextEnabled):
 *
 *  - GET /api/search returns the pads containing the query phrase, with hit snippets.
 *  - Newly saved content is searchable as soon as the save returns.
 *  - Deleted pads stop matching immediately.
 *  - The endpoint rejects anonymous callers and reports 404 while the feature is disabled.
 *  - The initial background build indexes pads that existed before the feature was enabled.
 */

const assert = require('assert').strict;
const common = require('../common');
const settings = require('../../../node/utils/Settings');
const searchService = require('../../../node/search/SearchService');

let agent: any;

const search = (q: string, extra = '') =>
    `/api/search?q=${encodeURIComponent(q)}${extra}`;

const searchOk = async (q: string, extra = '') => {
  const res = await agent.get(search(q, extra))
      .set('authorization', await common.generateJWTToken())
      .expect(200);
  assert.strictEqual(res.body.code, 0);
  return res.body.data;
};

const createPadWithText = async (padId: string, text: string) => {
  const res = await agent.get(
      `/api/1/createPad?padID=${encodeURIComponent(padId)}&text=${encodeURIComponent(text)}`)
      .set('authorization', await common.generateJWTToken())
      .expect(200);
  assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
};

const setText = async (padId: string, text: string) => {
  const res = await agent.get(
      `/api/1/setText?padID=${encodeURIComponent(padId)}&text=${encodeURIComponent(text)}`)
      .set('authorization', await common.generateJWTToken())
      .expect(200);
  assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
};

const deletePad = async (padId: string) => {
  const res = await agent.get(`/api/1/deletePad?padID=${encodeURIComponent(padId)}`)
      .set('authorization', await common.generateJWTToken())
      .expect(200);
  assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
};

describe(__filename, function () {
  let backupSearchSettings: any;

  before(async function () {
    agent = await common.init();
    backupSearchSettings = settings.search;
    settings.search = {...(settings.search || {}), fullTextEnabled: true};
  });

  after(async function () {
    settings.search = backupSearchSettings;
  });

  describe('feature flag', function () {
    it('returns 404 while disabled', async function () {
      settings.search = {...settings.search, fullTextEnabled: false};
      try {
        await agent.get(search('anything'))
            .set('authorization', await common.generateJWTToken())
            .expect(404);
      } finally {
        settings.search = {...settings.search, fullTextEnabled: true};
      }
    });
  });

  describe('authorization', function () {
    it('rejects anonymous callers', async function () {
      await agent.get(search('anything')).expect(401);
    });

    it('rejects a JWT without the admin claim', async function () {
      await agent.get(search('anything'))
          .set('authorization', await common.generateJWTTokenUser())
          .expect(401);
    });
  });

  describe('searching', function () {
    const padEn = `fts-${common.randomString()}-en`;
    const padZh = `fts-${common.randomString()}-zh`;
    const padOther = `fts-${common.randomString()}-other`;
    const englishSentence = 'the quick brown fox jumps over the lazy dog';
    const chineseSentence = '我曾经写过的一句话在这里';

    before(async function () {
      await createPadWithText(padEn, `some intro text. ${englishSentence}. trailing`);
      await createPadWithText(padZh, `开头。${chineseSentence}，结尾。`);
      await createPadWithText(padOther, 'completely unrelated content');
    });

    after(async function () {
      for (const padId of [padEn, padZh, padOther]) {
        try {
          await deletePad(padId);
        } catch (err) { /* already deleted */ }
      }
    });

    it('finds an English phrase and returns a snippet containing it', async function () {
      const data = await searchOk('quick brown fox');
      assert.strictEqual(data.total, 1);
      assert.strictEqual(data.totalExact, true);
      assert.strictEqual(data.results[0].padId, padEn);
      const snippet = data.results[0].snippets[0];
      assert(snippet.text.includes('quick brown fox'),
          `snippet should contain the phrase: ${snippet.text}`);
      const highlighted = snippet.text.slice(snippet.matchStart, snippet.matchEnd);
      assert.strictEqual(highlighted, 'quick brown fox');
    });

    it('finds a Chinese sentence (CJK phrase search)', async function () {
      const data = await searchOk(chineseSentence);
      assert.strictEqual(data.total, 1);
      assert.strictEqual(data.results[0].padId, padZh);
      assert(data.results[0].snippets[0].text.includes(chineseSentence));
    });

    it('matches case-insensitively', async function () {
      const data = await searchOk('QUICK BROWN FOX');
      assert.strictEqual(data.total, 1);
      assert.strictEqual(data.results[0].padId, padEn);
    });

    it('does not match when the words appear in a different order', async function () {
      const data = await searchOk('fox brown quick');
      assert.strictEqual(data.total, 0);
    });

    it('does not match unrelated pads', async function () {
      const data = await searchOk('unrelated');
      assert(!data.results.some((r: any) => r.padId === padEn));
      assert(!data.results.some((r: any) => r.padId === padZh));
    });

    it('paginates with offset and limit', async function () {
      const data = await searchOk('the', '&limit=1&offset=0');
      assert.strictEqual(data.results.length, 1);
      assert.strictEqual(data.totalExact, true);
      assert(data.total >= 1);
      if (data.total > 1) {
        const page2 = await searchOk('the', `&limit=1&offset=${data.total - 1}`);
        assert.strictEqual(page2.results.length, 1);
        assert.notStrictEqual(page2.results[0].padId, data.results[0].padId);
      }
    });

    it('rejects overly long queries', async function () {
      await agent.get(search('x'.repeat(501)))
          .set('authorization', await common.generateJWTToken())
          .expect(400);
    });

    it('newly saved content is searchable immediately after the save returns', async function () {
      const marker = `neversaidbefore${common.randomString().toLowerCase()}`;
      await setText(padOther, `rewritten content with ${marker} inside`);
      const data = await searchOk(marker);
      assert.strictEqual(data.total, 1);
      assert.strictEqual(data.results[0].padId, padOther);
      // ...and the old content no longer matches.
      const stale = await searchOk('completely unrelated content');
      assert(!stale.results.some((r: any) => r.padId === padOther));
    });

    it('deleted pads stop matching immediately', async function () {
      const marker = `tobedeleted${common.randomString().toLowerCase()}`;
      const padId = `fts-${common.randomString()}-del`;
      await createPadWithText(padId, `this pad contains ${marker} and will be deleted`);
      let data = await searchOk(marker);
      assert.strictEqual(data.total, 1);
      await deletePad(padId);
      data = await searchOk(marker);
      assert.strictEqual(data.total, 0);
    });
  });

  describe('initial index build', function () {
    it('indexes pads that existed before the build ran', async function () {
      const marker = `preexisting${common.randomString().toLowerCase()}`;
      const padId = `fts-${common.randomString()}-pre`;
      await createPadWithText(padId, `an old pad mentioning ${marker}`);
      try {
        // Simulate a restart: wipe the in-memory index, then run the background
        // build that expressCreateServer kicks off on startup.
        searchService.exportedForTestingOnly.index.clear();
        searchService.exportedForTestingOnly.resetBuildState();
        await searchService.exportedForTestingOnly.buildIndex();
        const data = await searchOk(marker);
        assert.strictEqual(data.total, 1);
        assert.strictEqual(data.results[0].padId, padId);
        assert.strictEqual(data.index.building, false);
        assert(data.index.documents >= 1);
      } finally {
        await deletePad(padId);
      }
    });
  });
});

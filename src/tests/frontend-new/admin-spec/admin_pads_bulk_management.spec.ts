import {expect, Page, test} from "@playwright/test";
import {loginToAdmin} from "../helper/adminhelper";
import {goToPad, writeToPad} from "../helper/padHelper";

const NS = '/settings';
const PREFIX = `42${NS},`;

const parseFrame = (msg: string | Buffer) => {
  if (typeof msg !== 'string' || !msg.startsWith(PREFIX)) return null;
  const match = /^(\d*)(\[[\s\S]*)$/.exec(msg.slice(PREFIX.length));
  if (!match) return null;
  return {ack: match[1], payload: JSON.parse(match[2]) as unknown[]};
};

const enableBulkManagement = async (page: Page) => {
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      const frame = parseFrame(msg);
      if (frame?.payload[0] === 'settings') {
        const data = frame.payload[1] as {flags?: Record<string, unknown>};
        data.flags = {...(data.flags ?? {}), adminBulkPads: true};
        ws.send(`${PREFIX}${frame.ack}${JSON.stringify(frame.payload)}`);
        return;
      }
      ws.send(msg);
    });
  });
};

test.describe('admin bulk pad management', () => {
  test('exposes advanced filters and bulk actions behind the feature flag', async ({page}) => {
    const padId = `pw-bulk-pads-${Date.now()}`;
    await goToPad(page, padId);
    await writeToPad(page, 'bulk management fixture');
    await enableBulkManagement(page);
    await loginToAdmin(page, 'admin', 'changeme1');
    await page.goto('http://localhost:9001/admin/pads');

    await expect(page.getByRole('heading', {name: 'Manage pads'})).toBeVisible({timeout: 30000});
    await page.getByPlaceholder('Search for pads').fill(padId);
    await expect(page.locator('.pm-pad-title', {hasText: padId})).toBeVisible({timeout: 15000});
    await expect(page.getByLabel('Advanced pad filters')).toBeVisible();
    await expect(page.getByText('Created after')).toBeVisible();
    await expect(page.getByText('Last edited')).toBeVisible();

    await page.locator('.pm-check input').first().check();
    await expect(page.getByRole('button', {name: /Export selected/})).toBeVisible();
    await expect(page.getByRole('button', {name: /Move to recycle bin/})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Recycle bin'})).toBeVisible();
  });
});

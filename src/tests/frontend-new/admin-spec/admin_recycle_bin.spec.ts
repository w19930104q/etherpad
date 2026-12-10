import {expect, test} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {loginToAdmin} from '../helper/adminhelper';

const ADMIN_URL = 'http://localhost:9001/admin';

test.describe.configure({mode: 'serial'});

test.describe('Admin recycle bin', () => {
  test('deletes a pad into the recycle bin, restores it, and purges it', async ({page}) => {
    const prefix = `pw-recycle-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const padName = `${prefix}-document`;

    await loginToAdmin(page, 'admin', 'changeme1');

    // The new sidebar destination and translated heading are structural/i18n
    // affordances required by the admin UI conventions.
    await page.goto(`${ADMIN_URL}/recycle-bin`);
    await expect(page.getByRole('heading', {name: 'Recycle bin', level: 1})).toBeVisible({timeout: 30000});
    await expect(page.getByRole('link', {name: 'Recycle bin'})).toBeVisible();

    // Create the document through the existing Manage pads flow.
    await page.goto(`${ADMIN_URL}/pads`);
    await expect(page.getByRole('heading', {name: 'Manage pads'})).toBeVisible({timeout: 30000});
    await page.getByRole('button', {name: /New Pad/i}).click();
    await page.locator('input[name="padName"]').fill(padName);
    await page.locator('input[type="submit"]').click();
    await expect(page.locator('.pm-pad-title', {hasText: padName})).toBeVisible({timeout: 15000});

    // Delete it from the active pad list. The confirmation now routes through
    // the recycle-bin backend instead of hard deletion.
    const activeRow = page.locator('tr', {has: page.locator('.pm-pad-title', {hasText: padName})});
    await activeRow.locator('.pm-btn-icon--danger').click();
    await page.getByRole('button', {name: 'OK', exact: true}).click();
    await expect(page.locator('.pm-pad-title', {hasText: padName})).toHaveCount(0, {timeout: 15000});

    // The recycle page finds the snapshot and exposes a localized restore
    // control plus a permanent-delete control.
    await page.goto(`${ADMIN_URL}/recycle-bin`);
    await page.getByPlaceholder('Search deleted pads').fill(prefix);
    const recycleRow = page.locator('tr', {has: page.locator('.pm-pad-title', {hasText: padName})});
    await expect(recycleRow).toBeVisible({timeout: 15000});
    await expect(recycleRow.getByRole('button', {name: 'Restore'})).toBeVisible();
    await expect(recycleRow.getByRole('button', {name: 'Delete forever'})).toBeVisible();

    await recycleRow.getByRole('button', {name: 'Restore'}).click();
    await expect(page.locator('.ToastRootSuccess[data-state="open"]'))
        .toContainText(padName, {timeout: 15000});
    await expect(recycleRow).toHaveCount(0, {timeout: 15000});

    // The restored document is back in the active pad list.
    await page.goto(`${ADMIN_URL}/pads`);
    await page.getByPlaceholder('Search for pads').fill(prefix);
    await expect(page.locator('.pm-pad-title', {hasText: padName})).toBeVisible({timeout: 15000});

    // Move it back to the bin and permanently purge the snapshot so the
    // test leaves no recycle data behind.
    const restoredRow = page.locator('tr', {has: page.locator('.pm-pad-title', {hasText: padName})});
    await restoredRow.locator('.pm-btn-icon--danger').click();
    await page.getByRole('button', {name: 'OK', exact: true}).click();
    await expect(page.locator('.pm-pad-title', {hasText: padName})).toHaveCount(0, {timeout: 15000});

    await page.goto(`${ADMIN_URL}/recycle-bin`);
    await page.getByPlaceholder('Search deleted pads').fill(prefix);
    const binRow = page.locator('tr', {has: page.locator('.pm-pad-title', {hasText: padName})});
    await expect(binRow).toBeVisible({timeout: 15000});
    await binRow.getByRole('button', {name: 'Delete forever'}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Confirm'}).click();
    await expect(binRow).toHaveCount(0, {timeout: 15000});
  });
});

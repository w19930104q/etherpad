import {describe, expect, it} from 'vitest';
import settings from '../../../node/utils/Settings';

describe('admin bulk pads settings', () => {
  it('is disabled by default with a 1000-pad export cap', () => {
    expect(settings.adminBulkPads.enabled).toBe(false);
    expect(settings.adminBulkPads.maxExportPads).toBe(1000);
    expect(settings.adminBulkPads.exportConcurrency).toBe(4);
  });
});

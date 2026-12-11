# Pad administration

## Bulk pad management

Bulk pad management is disabled by default. Enable it in `settings.json`:

```json
"adminBulkPads": {
  "enabled": true,
  "maxExportPads": 1000,
  "exportConcurrency": 4
}
```

When enabled, the admin **Manage pads** page can filter active pads by:

- creation time;
- last edit time;
- author ID or author name;
- the existing active, recent, empty and stale filters.

Selected pads can be exported together as a ZIP containing one UTF-8 text
file per pad. The export is streamed, uses at most `exportConcurrency`
concurrent pad reads, and is capped at 1000 pads even if the configured cap is
larger.

**Move to recycle bin** removes pads from the normal pad list and routes while
preserving their revisions, chat, read-only metadata and deletion tokens under
the `padTrash:*` database key space. Use the **Recycle bin** filter to restore
pads or delete them permanently. Archived pads cannot be edited, while all
other active pads remain available.

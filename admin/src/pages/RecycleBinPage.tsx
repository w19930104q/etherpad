import {Trans, useTranslation} from 'react-i18next';
import {useEffect, useMemo, useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {VisuallyHidden} from '@radix-ui/react-visually-hidden';
import {
  ArchiveRestore,
  ChevronLeft,
  ChevronRight,
  Recycle,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {useStore} from '../store/store.ts';
import {useDebounce} from '../utils/useDebounce.ts';

type RecycleItem = {
  id: string;
  padId: string;
  deletedAt: number;
  expiresAt: number;
  retentionDays: number;
  lastEdited: number | null;
  title: string;
  head: number | null;
  chatHead: number | null;
  keyCount: number;
};

type RecycleListResponse = {
  total: number;
  results: RecycleItem[];
  error?: string;
};

type ConfirmState =
  | {kind: 'closed'}
  | {kind: 'purge'; item: RecycleItem}
  | {kind: 'empty'};

const LIMIT = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function sanitizeLocale(lng?: string): string {
  if (!lng) return 'en';
  const normalized = lng.trim().replace(/_/g, '-');
  if (!normalized) return 'en';
  try {
    const [supported] = Intl.DateTimeFormat.supportedLocalesOf([normalized]);
    return supported ?? 'en';
  } catch {
    return 'en';
  }
}

function formatDateTime(locale: string, timestamp: number): string {
  return new Date(timestamp).toLocaleString(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const RecycleBinPage = () => {
  const {t, i18n} = useTranslation();
  const settingsSocket = useStore((state) => state.settingsSocket);
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState({pattern: '', offset: 0, limit: LIMIT});
  const [data, setData] = useState<RecycleListResponse | null>(null);
  const [busyPadId, setBusyPadId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState>({kind: 'closed'});
  const locale = sanitizeLocale(i18n.resolvedLanguage ?? i18n.language);

  const pages = useMemo(
    () => data ? Math.ceil(data.total / query.limit) : 0,
    [data, query.limit],
  );

  useDebounce(() => {
    setPage(0);
    setQuery((current) => ({...current, pattern: searchTerm, offset: 0}));
  }, 300, [searchTerm]);

  useEffect(() => {
    if (!settingsSocket) return;
    settingsSocket.emit('recycleBinLoad', query);
  }, [settingsSocket, query]);

  useEffect(() => {
    if (!settingsSocket) return;

    const reloadFirstPage = () => {
      setPage(0);
      setQuery((current) => ({...current, offset: 0}));
    };
    const showError = (error: unknown) => {
      useStore.getState().setToastState({
        open: true,
        success: false,
        title: t('admin_recycle.error', {error: String(error ?? 'Unknown error')}),
      });
    };

    const onLoad = (payload: RecycleListResponse) => {
      setData(payload);
      if (payload.error) showError(payload.error);
    };
    const onRestore = (payload: {ok: boolean, padId?: string, error?: string}) => {
      setBusyPadId(null);
      if (payload.ok && payload.padId) {
        useStore.getState().setToastState({
          open: true,
          success: true,
          title: t('admin_recycle.restored_toast', {padID: payload.padId}),
        });
        reloadFirstPage();
      } else {
        showError(payload.error);
      }
    };
    const onPurge = (payload: {ok: boolean, padId?: string, error?: string}) => {
      setBusyPadId(null);
      setConfirm({kind: 'closed'});
      if (payload.ok && payload.padId) {
        useStore.getState().setToastState({
          open: true,
          success: true,
          title: t('admin_recycle.purged_toast', {padID: payload.padId}),
        });
        reloadFirstPage();
      } else {
        showError(payload.error);
      }
    };
    const onEmpty = (payload: {ok: boolean, purged?: number, error?: string}) => {
      setBusyPadId(null);
      setConfirm({kind: 'closed'});
      if (payload.ok) {
        useStore.getState().setToastState({
          open: true,
          success: true,
          title: t('admin_recycle.emptied_toast', {count: payload.purged ?? 0}),
        });
        reloadFirstPage();
      } else {
        showError(payload.error);
      }
    };

    settingsSocket.on('results:recycleBinLoad', onLoad);
    settingsSocket.on('results:restoreRecyclePad', onRestore);
    settingsSocket.on('results:purgeRecyclePad', onPurge);
    settingsSocket.on('results:emptyRecycleBin', onEmpty);
    return () => {
      settingsSocket.off('results:recycleBinLoad', onLoad);
      settingsSocket.off('results:restoreRecyclePad', onRestore);
      settingsSocket.off('results:purgeRecyclePad', onPurge);
      settingsSocket.off('results:emptyRecycleBin', onEmpty);
    };
  }, [settingsSocket, t]);

  const changePage = (nextPage: number) => {
    const safePage = Math.max(0, Math.min(nextPage, Math.max(pages - 1, 0)));
    setPage(safePage);
    setQuery((current) => ({...current, offset: safePage * current.limit}));
  };

  const restoreItem = (item: RecycleItem) => {
    setBusyPadId(item.padId);
    settingsSocket?.emit('restoreRecyclePad', {padId: item.padId});
  };

  const purgeItem = (item: RecycleItem) => {
    setBusyPadId(item.padId);
    settingsSocket?.emit('purgeRecyclePad', {padId: item.padId});
  };

  const emptyBin = () => {
    setBusyPadId('__empty__');
    settingsSocket?.emit('emptyRecycleBin');
  };

  const remainingLabel = (item: RecycleItem): string => {
    const ms = item.expiresAt - Date.now();
    if (ms <= 0) return t('admin_recycle.expired');
    const days = Math.ceil(ms / DAY_MS);
    if (days >= 1) return t('admin_recycle.days_left', {count: days});
    return t('admin_recycle.hours_left', {count: Math.max(1, Math.ceil(ms / HOUR_MS))});
  };

  const confirmCount = data?.total ?? 0;

  return (
    <div className="pm-page">
      <Dialog.Root open={confirm.kind !== 'closed'} onOpenChange={(open) => {
        if (!open && busyPadId == null) setConfirm({kind: 'closed'});
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-confirm-overlay"/>
          <Dialog.Content className="dialog-confirm-content">
            <VisuallyHidden asChild>
              <Dialog.Title>
                {confirm.kind === 'empty'
                  ? t('admin_recycle.confirm_empty_title')
                  : t('admin_recycle.confirm_purge_title')}
              </Dialog.Title>
            </VisuallyHidden>
            <Dialog.Description asChild>
              <div>
                {confirm.kind === 'empty'
                  ? t('admin_recycle.confirm_empty_body', {count: confirmCount})
                  : confirm.kind === 'purge'
                    ? t('admin_recycle.confirm_purge_body', {padID: confirm.item.padId})
                    : ''}
              </div>
            </Dialog.Description>
            <div className="settings-button-bar">
              <button onClick={() => setConfirm({kind: 'closed'})} disabled={busyPadId != null}>
                <Trans i18nKey="admin_pads.cancel"/>
              </button>
              <button
                className="pm-btn pm-btn-danger"
                disabled={busyPadId != null}
                onClick={() => {
                  if (confirm.kind === 'purge') purgeItem(confirm.item);
                  if (confirm.kind === 'empty') emptyBin();
                }}
              >
                {busyPadId != null ? t('admin_recycle.purging') : t('admin_recycle.confirm')}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="pm-header">
        <div>
          <div className="pm-crumbs">
            Admin <span className="pm-crumbs-sep">›</span> <Trans i18nKey="admin_recycle.nav"/>
          </div>
          <h1 className="pm-title">
            <Recycle size={22} style={{verticalAlign: '-3px', marginRight: 8}}/>
            <Trans i18nKey="admin_recycle.title"/>
          </h1>
          <p className="pm-subtitle"><Trans i18nKey="admin_recycle.subtitle"/></p>
        </div>
        <div className="pm-header-actions">
          <button
            className="pm-btn pm-btn-ghost"
            onClick={() => settingsSocket?.emit('recycleBinLoad', query)}
          >
            <RefreshCw size={14}/> <Trans i18nKey="admin_recycle.refresh"/>
          </button>
          <button
            className="pm-btn pm-btn-danger"
            disabled={!data || data.total === 0 || busyPadId != null}
            onClick={() => setConfirm({kind: 'empty'})}
          >
            <Trash2 size={14}/> <Trans i18nKey="admin_recycle.empty"/>
          </button>
        </div>
      </div>

      <section className="pm-section">
        <div className="pm-section-header">
          <h2><Trans i18nKey="admin_recycle.nav"/></h2>
          <span className="pm-count-badge">{data?.total ?? 0}</span>
          <div className="pm-spacer"/>
          <div className="pm-toolbar">
            <div className="pm-search">
              <Search size={14} className="pm-search-icon"/>
              <input
                className="pm-search-input"
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder={t('admin_recycle.search.placeholder')}
                aria-label={t('admin_recycle.search.placeholder')}
              />
              {searchTerm && (
                <button
                  className="pm-search-clear"
                  onClick={() => setSearchTerm('')}
                  aria-label={t('admin_pads.cancel')}
                  title={t('admin_pads.cancel')}
                >
                  <X size={12}/>
                </button>
              )}
            </div>
          </div>
        </div>

        {data && data.results.length > 0 ? (
          <div className="pm-table-wrap">
            <table>
              <thead>
                <tr>
                  <th><Trans i18nKey="admin_recycle.col.document"/></th>
                  <th style={{width: 210}}><Trans i18nKey="admin_recycle.col.deleted"/></th>
                  <th style={{width: 170}}><Trans i18nKey="admin_recycle.col.expires"/></th>
                  <th style={{width: 210, textAlign: 'right'}}>
                    <Trans i18nKey="admin_recycle.col.actions"/>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.results.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <div className="pm-pad-name">
                        <span className="pm-pad-mark"><Recycle size={13}/></span>
                        <div>
                          <div className="pm-pad-title">{item.padId}</div>
                          <div className="pm-pad-sub">
                            {item.title !== item.padId ? <>{item.title} · </> : null}
                            {t('admin_recycle.records_count', {count: item.keyCount})}
                            {item.head != null ? ` · ${t('admin_pads.revisions_count', {count: item.head + 1})}` : ''}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="pm-time">
                        <span className="pm-time-rel">
                          {item.lastEdited ? formatDateTime(locale, item.lastEdited) : formatDateTime(locale, item.deletedAt)}
                        </span>
                        <span className="pm-time-abs">{formatDateTime(locale, item.deletedAt)}</span>
                      </div>
                    </td>
                    <td>
                      <div className="pm-time">
                        <span className="pm-time-rel">{remainingLabel(item)}</span>
                        <span className="pm-time-abs">{formatDateTime(locale, item.expiresAt)}</span>
                      </div>
                    </td>
                    <td className="pm-cell-action">
                      <div className="pm-row-actions">
                        <button
                          className="pm-btn pm-btn-primary pm-btn--sm"
                          disabled={busyPadId != null}
                          onClick={() => restoreItem(item)}
                          aria-label={t('admin_recycle.restore', {padID: item.padId})}
                          title={t('admin_recycle.restore')}
                        >
                          <ArchiveRestore size={13}/>
                          {busyPadId === item.padId
                            ? t('admin_recycle.restoring')
                            : <Trans i18nKey="admin_recycle.restore"/>}
                        </button>
                        <button
                          className="pm-btn-icon pm-btn-icon--danger"
                          disabled={busyPadId != null}
                          onClick={() => setConfirm({kind: 'purge', item})}
                          aria-label={t('admin_recycle.purge', {padID: item.padId})}
                          title={t('admin_recycle.purge')}
                        >
                          <Trash2 size={14}/>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="pm-empty">
            <div className="pm-empty-icon"><Recycle size={32}/></div>
            <div className="pm-empty-title"><Trans i18nKey="admin_recycle.empty_state"/></div>
            <div className="pm-empty-hint"><Trans i18nKey="admin_recycle.empty_hint"/></div>
          </div>
        )}

        <div className="pm-pagination">
          <button
            className="pm-btn pm-btn-ghost"
            disabled={page === 0 || busyPadId != null}
            onClick={() => changePage(page - 1)}
          >
            <ChevronLeft size={14}/> <Trans i18nKey="admin_pads.pagination.previous"/>
          </button>
          <span className="pm-pagination-info">{page + 1} / {pages || 1}</span>
          <button
            className="pm-btn pm-btn-ghost"
            disabled={pages === 0 || page + 1 >= pages || busyPadId != null}
            onClick={() => changePage(page + 1)}
          >
            <Trans i18nKey="admin_pads.pagination.next"/> <ChevronRight size={14}/>
          </button>
        </div>
      </section>
    </div>
  );
};

export default RecycleBinPage;

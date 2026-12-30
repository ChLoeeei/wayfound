import React, { useEffect, useState } from 'react';
import { Copy, Loader2, Pencil, Share2, Trash2 } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { useT } from '../i18n';
import { deleteCloudTrip, duplicateCloudTrip, hydrateIfNeeded, listCloudTrips, loadCloudTrip, renameCloudTrip, type CloudTripRow } from '../lib/trips';
import { shareItinerary } from '../supabase';
import { track } from '../lib/productEvents';
import PageShell from './PageShell';
import { openSignIn } from './AccountMenu';

/** "My trips" (plan item 15): open and keep editing, copy, rename, share, delete. */
export default function MyTripsPage() {
  const t = useT();
  const auth = useAuth();
  const [rows, setRows] = useState<CloudTripRow[] | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [shared, setShared] = useState<{ id: string; url: string } | null>(null);

  const reload = () =>
    listCloudTrips()
      .then(setRows)
      .catch(e => setError(t('account.errors.generic', { error: String(e?.message ?? e) })));
  useEffect(() => {
    if (auth.user) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.user?.id]);

  const act = async (id: string, work: () => Promise<unknown>) => {
    setBusyId(id);
    setError('');
    try {
      await work();
      await reload();
    } catch (e: any) {
      setError(t('account.errors.generic', { error: String(e?.message ?? e) }));
    } finally {
      setBusyId(null);
    }
  };

  if (!auth.ready) return null;
  if (!auth.user) {
    return (
      <PageShell title={t('account.myTrips')}>
        <p className="m-0 text-text-muted">{t('account.signInForTrips')}</p>
        <button type="button" onClick={openSignIn} className="w-fit min-h-[44px] px-4 rounded-lg bg-text-main text-white text-sm font-medium">
          {t('account.signIn')}
        </button>
      </PageShell>
    );
  }

  const btn = 'inline-flex items-center gap-1 min-h-[36px] px-2.5 rounded-lg border border-border-strong text-[13px] hover:bg-bg-base disabled:opacity-50';
  return (
    <PageShell title={t('account.myTrips')}>
      {error && <p className="m-0 text-[13px] text-delete">{error}</p>}
      {rows === null && <Loader2 size={18} className="animate-spin text-text-muted" />}
      {rows?.length === 0 && <p className="m-0 text-text-muted" data-testid="trips-empty">{t('account.noTrips')}</p>}
      <ul className="m-0 p-0 list-none flex flex-col gap-2.5" data-testid="trips-list">
        {rows?.map(r => (
          <li key={r.id} className="bg-surface border border-border rounded-[14px] p-3.5 flex flex-col gap-2.5" data-testid={`trip-${r.id}`}>
            {renaming?.id === r.id ? (
              <form
                className="flex gap-2"
                onSubmit={e => {
                  e.preventDefault();
                  const value = renaming.value;
                  setRenaming(null);
                  void act(r.id, () => renameCloudTrip(r.id, value));
                }}
              >
                <input autoFocus value={renaming.value} onChange={e => setRenaming({ id: r.id, value: e.target.value })} className="flex-1 min-w-0 bg-surface border border-border-strong rounded-lg py-2 px-3 text-sm" data-testid="rename-input" />
                <button type="submit" className={btn}>
                  {t('account.saveName')}
                </button>
              </form>
            ) : (
              <a href={`#/trip/${r.id}`} className="no-underline !text-text-main" data-testid="trip-open">
                <div className="font-semibold">{r.name || r.title || r.destination}</div>
                <div className="text-[13px] text-text-muted">
                  {r.destination} · {r.startDate} – {r.endDate} · {t('topbar.days', { count: r.days })}
                </div>
              </a>
            )}
            <div className="flex flex-wrap gap-1.5">
              <a href={`#/trip/${r.id}`} className={`${btn} no-underline !text-text-main`}>
                {t('account.open')}
              </a>
              <button type="button" disabled={busyId === r.id} onClick={() => setRenaming({ id: r.id, value: r.name || r.title })} className={btn} data-testid="trip-rename">
                <Pencil size={13} /> {t('account.rename')}
              </button>
              <button type="button" disabled={busyId === r.id} onClick={() => void act(r.id, () => duplicateCloudTrip(r.id, auth.user!.id, t('account.copySuffix')))} className={btn} data-testid="trip-copy">
                <Copy size={13} /> {t('account.copy')}
              </button>
              <button
                type="button"
                disabled={busyId === r.id}
                onClick={() =>
                  void act(r.id, async () => {
                    const it = await hydrateIfNeeded(await loadCloudTrip(r.id));
                    const id = await shareItinerary(it);
                    if (!id) throw new Error(t('actions.shareFailed'));
                    const url = `${window.location.origin}${window.location.pathname}#/share/${id}`;
                    setShared({ id: r.id, url });
                    track('share');
                    await navigator.clipboard?.writeText(url).catch(() => {});
                  })
                }
                className={btn}
                data-testid="trip-share"
              >
                <Share2 size={13} /> {t('account.share')}
              </button>
              <button
                type="button"
                disabled={busyId === r.id}
                onClick={() => {
                  if (window.confirm(t('account.confirmDeleteTrip', { name: r.name || r.title }))) void act(r.id, () => deleteCloudTrip(r.id));
                }}
                className={`${btn} text-delete`}
                data-testid="trip-delete"
              >
                <Trash2 size={13} /> {t('account.delete')}
              </button>
              {busyId === r.id && <Loader2 size={16} className="animate-spin text-text-muted self-center" />}
            </div>
            {shared?.id === r.id && (
              <p className="m-0 text-[12px] text-text-muted break-all" data-testid="trip-share-url">
                {t('actions.shareCopied')}: {shared.url}
              </p>
            )}
          </li>
        ))}
      </ul>
    </PageShell>
  );
}

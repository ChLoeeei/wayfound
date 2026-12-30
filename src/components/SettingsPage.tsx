import React, { useEffect, useState } from 'react';
import { Download, Loader2, Trash2 } from 'lucide-react';
import { useAuth, authHeaders } from '../lib/auth';
import { useT } from '../i18n';
import { exportAccountData } from '../lib/trips';
import { emptyMemory, loadMemory, type TravelMemory } from '../lib/memory';
import { loadRemoteMemory, persistMemory, wipeMemory } from '../lib/memoryStore';
import PageShell from './PageShell';
import PreferencesTab from './PreferencesTab';
import { openSignIn } from './AccountMenu';

/** Settings (plan item 19): remembered preferences (edit / delete), export everything, delete the account. */
export default function SettingsPage() {
  const t = useT();
  const auth = useAuth();
  const [memory, setMemory] = useState<TravelMemory>(() => loadMemory());
  const [busy, setBusy] = useState<'export' | 'delete' | null>(null);
  const [error, setError] = useState('');
  const [confirmText, setConfirmText] = useState('');

  useEffect(() => {
    if (!auth.user) return;
    loadRemoteMemory(auth.user.id)
      .then(m => m && setMemory(m))
      .catch(() => {});
  }, [auth.user?.id]);

  if (!auth.ready) return null;
  if (!auth.user) {
    return (
      <PageShell title={t('account.settings')}>
        <button type="button" onClick={openSignIn} className="w-fit min-h-[44px] px-4 rounded-lg bg-text-main text-white text-sm font-medium">
          {t('account.signIn')}
        </button>
      </PageShell>
    );
  }
  const user = auth.user;

  const doExport = async () => {
    setBusy('export');
    setError('');
    try {
      const data = await exportAccountData(user.id);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `wayfound-data-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e: any) {
      setError(t('account.errors.generic', { error: String(e?.message ?? e) }));
    } finally {
      setBusy(null);
    }
  };

  const doDelete = async () => {
    setBusy('delete');
    setError('');
    try {
      const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/account`, { method: 'DELETE', headers: await authHeaders() });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
      try {
        window.localStorage.removeItem('wayfound.trips');
      } catch {
        // nothing kept
      }
      await auth.signOut();
      window.location.hash = '#/';
    } catch (e: any) {
      setError(t('account.errors.generic', { error: String(e?.message ?? e) }));
      setBusy(null);
    }
  };

  const section = 'bg-surface border border-border rounded-[14px] p-4 flex flex-col gap-3';
  const deleteWord = t('account.deleteWord');
  return (
    <PageShell title={t('account.settings')}>
      {error && <p className="m-0 text-[13px] text-delete">{error}</p>}
      <section className={section}>
        <h2 className="m-0 text-base font-semibold">{t('account.preferences')}</h2>
        <PreferencesTab
          memory={memory}
          onChange={next => {
            setMemory(next);
            void persistMemory(user.id, next);
          }}
          onClearMemory={() => {
            setMemory(emptyMemory());
            void wipeMemory(user.id);
          }}
          userEmail={user.email ?? null}
        />
      </section>
      <section className={section}>
        <h2 className="m-0 text-base font-semibold">{t('account.exportTitle')}</h2>
        <p className="m-0 text-[13px] text-text-muted">{t('account.exportHint')}</p>
        <button type="button" onClick={() => void doExport()} disabled={!!busy} className="w-fit inline-flex items-center gap-2 min-h-[40px] px-3.5 rounded-lg border border-border-strong text-sm hover:bg-bg-base disabled:opacity-50" data-testid="export-data">
          {busy === 'export' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} {t('account.exportButton')}
        </button>
      </section>
      <section className={section}>
        <h2 className="m-0 text-base font-semibold text-delete">{t('account.deleteTitle')}</h2>
        <p className="m-0 text-[13px] text-text-muted">{t('account.deleteHint', { word: deleteWord })}</p>
        <div className="flex flex-wrap gap-2">
          <input value={confirmText} onChange={e => setConfirmText(e.target.value)} placeholder={deleteWord} className="bg-surface border border-border-strong rounded-lg py-2 px-3 text-sm" data-testid="delete-confirm" />
          <button
            type="button"
            onClick={() => void doDelete()}
            disabled={!!busy || confirmText.trim() !== deleteWord}
            className="inline-flex items-center gap-2 min-h-[40px] px-3.5 rounded-lg bg-delete text-white text-sm disabled:opacity-40"
            data-testid="delete-account"
          >
            {busy === 'delete' ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} {t('account.deleteButton')}
          </button>
        </div>
      </section>
    </PageShell>
  );
}

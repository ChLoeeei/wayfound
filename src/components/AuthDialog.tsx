import React, { useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { useT } from '../i18n';

/** Sign in or create an account: Google, or email and password (plan item 19). */
export default function AuthDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const auth = useAuth();
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (mode === 'signin') {
        await auth.signInWithEmail(email.trim(), password);
        onClose();
      } else {
        const mustConfirm = await auth.signUpWithEmail(email.trim(), password);
        if (mustConfirm) setNotice(t('account.checkInbox'));
        else onClose();
      }
    } catch (err: any) {
      const msg = String(err?.message ?? '');
      setError(/invalid login/i.test(msg) ? t('account.errors.wrongPassword') : /already registered/i.test(msg) ? t('account.errors.exists') : /password/i.test(msg) ? t('account.errors.weakPassword') : t('account.errors.generic', { error: msg }));
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full bg-surface border border-border-strong rounded-lg py-2.5 px-3 text-sm focus:outline-none focus:border-accent';
  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onClick={onClose} data-testid="auth-dialog">
      <div role="dialog" aria-modal="true" aria-label={t('account.signIn')} className="w-full max-w-sm bg-surface border border-border rounded-[14px] p-5 flex flex-col gap-3" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="m-0 text-lg font-semibold">{mode === 'signin' ? t('account.signIn') : t('account.signUp')}</h2>
          <button type="button" aria-label={t('xhs.dismiss')} onClick={onClose} className="w-8 h-8 rounded-md flex items-center justify-center text-text-muted hover:bg-bg-base">
            <X size={16} />
          </button>
        </div>
        <button
          type="button"
          onClick={() => void auth.signInWithGoogle().catch(err => setError(t('account.errors.generic', { error: String(err?.message ?? err) })))}
          className="min-h-[44px] rounded-lg border border-border-strong text-sm font-medium hover:bg-bg-base"
          data-testid="auth-google"
        >
          {t('account.withGoogle')}
        </button>
        <p className="m-0 text-[12px] text-text-muted text-center">{t('account.googleNote')}</p>
        <form onSubmit={submit} className="flex flex-col gap-2.5">
          <input type="email" required autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} placeholder={t('account.email')} className={field} data-testid="auth-email" />
          <input
            type="password"
            required
            minLength={8}
            autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
            value={password}
            onChange={e => setPassword(e.target.value)}
            placeholder={t('account.password')}
            className={field}
            data-testid="auth-password"
          />
          {error && (
            <p className="m-0 text-[12px] text-delete" data-testid="auth-error">
              {error}
            </p>
          )}
          {notice && <p className="m-0 text-[12px] text-text-muted">{notice}</p>}
          <button type="submit" disabled={busy} className="min-h-[44px] rounded-lg bg-text-main text-white text-sm font-medium disabled:opacity-50 flex items-center justify-center gap-2" data-testid="auth-submit">
            {busy && <Loader2 size={14} className="animate-spin" />}
            {mode === 'signin' ? t('account.signIn') : t('account.signUp')}
          </button>
        </form>
        <button type="button" onClick={() => setMode(m => (m === 'signin' ? 'signup' : 'signin'))} className="text-[13px] text-text-muted hover:text-text-main" data-testid="auth-switch">
          {mode === 'signin' ? t('account.noAccount') : t('account.haveAccount')}
        </button>
      </div>
    </div>
  );
}

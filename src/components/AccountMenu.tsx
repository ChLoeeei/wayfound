import React, { useEffect, useRef, useState } from 'react';
import { LogOut, Map as MapIcon, Settings } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { useT } from '../i18n';
import FloatingMenu from './FloatingMenu';
import AuthDialog from './AuthDialog';

/** Anything can ask for the sign-in dialog (e.g. "sign in to keep this trip"). */
export const openSignIn = () => window.dispatchEvent(new Event('wayfound:signin'));

/**
 * Top right (plan Sprint 6): "Sign in" for guests; signed in, a round button
 * with the first letter of the email and a menu: My trips, Settings, Sign out.
 */
export default function AccountMenu() {
  const t = useT();
  const auth = useAuth();
  const [dialog, setDialog] = useState(false);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const show = () => setDialog(true);
    window.addEventListener('wayfound:signin', show);
    return () => window.removeEventListener('wayfound:signin', show);
  }, []);

  if (!auth.available || !auth.ready) return null;
  const item = 'flex items-center gap-2.5 w-full min-h-[40px] px-3 text-left text-sm hover:bg-bg-base rounded-lg no-underline !text-text-main';
  return (
    <>
      {auth.user ? (
        <>
          <button
            ref={ref}
            type="button"
            aria-label={t('account.menu')}
            aria-expanded={open}
            onClick={() => setOpen(v => !v)}
            className="w-10 h-10 rounded-full bg-accent text-white font-semibold flex items-center justify-center"
            data-testid="account-button"
          >
            {(auth.user.email ?? '?').slice(0, 1).toUpperCase()}
          </button>
          <FloatingMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} width={240} className="p-1.5" testId="account-menu">
            <div className="flex flex-col" onClick={() => setOpen(false)}>
              <div className="px-3 py-2 text-[12px] text-text-muted truncate">{auth.user.email}</div>
              <a href="#/trips" className={item} data-testid="menu-my-trips">
                <MapIcon size={16} /> {t('account.myTrips')}
              </a>
              <a href="#/settings" className={item} data-testid="menu-settings">
                <Settings size={16} /> {t('account.settings')}
              </a>
              <button type="button" onClick={() => void auth.signOut()} className={`${item} text-delete`} data-testid="menu-sign-out">
                <LogOut size={16} /> {t('account.signOut')}
              </button>
            </div>
          </FloatingMenu>
        </>
      ) : (
        <button type="button" onClick={() => setDialog(true)} className="min-h-[40px] px-3.5 rounded-full border border-border-strong bg-surface font-medium hover:bg-bg-base" data-testid="sign-in-button">
          {t('account.signIn')}
        </button>
      )}
      {dialog && <AuthDialog onClose={() => setDialog(false)} />}
    </>
  );
}

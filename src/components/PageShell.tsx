import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { Logo } from './TopBar';
import LanguageToggle from './LanguageToggle';
import AccountMenu from './AccountMenu';
import { useT } from '../i18n';

/** Header and a narrow column for the account pages (my trips, settings). */
export default function PageShell({ title, children }: { title: string; children: React.ReactNode }) {
  const t = useT();
  return (
    <div className="min-h-screen bg-bg-base">
      <header className="flex items-center gap-3 px-4 md:px-6 py-3 bg-surface border-b border-border">
        <Logo />
        <div className="flex-1" />
        <LanguageToggle />
        <AccountMenu />
      </header>
      <main className="w-full max-w-3xl mx-auto p-4 md:p-6 flex flex-col gap-4">
        <a href="#/" className="inline-flex items-center gap-1.5 text-[13px] !text-text-muted no-underline hover:!text-text-main w-fit">
          <ArrowLeft size={14} /> {t('account.backToPlanner')}
        </a>
        <h1 className="m-0 text-xl font-semibold">{title}</h1>
        {children}
      </main>
    </div>
  );
}

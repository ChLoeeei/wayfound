import React, { useState } from 'react';
import { Loader2, X, BadgeCheck, CircleHelp } from 'lucide-react';
import type { SlotPeriod } from '../types';
import type { XhsCandidate, XhsState } from '../lib/xhs';
import { useT } from '../i18n';

interface Props {
  state: XhsState;
  /** select: before generation, tick the places to plan with. add: an existing trip, add a place to a day. */
  mode: 'select' | 'add';
  selected?: Set<string>;
  onToggle?: (key: string) => void;
  availableDays?: number[];
  defaultDay?: number;
  onAdd?: (c: XhsCandidate, dayNumber: number, period: SlotPeriod) => void;
  onDismiss?: () => void;
  busy?: boolean;
}

const PERIODS: SlotPeriod[] = ['morning', 'afternoon', 'evening'];

/**
 * Places found in Xiaohongshu screenshots or a link (plan Sprint 5): the
 * verified ones (found by the map search) with the note's tips and how often
 * they were mentioned; the unverified ones listed separately in grey, never
 * planned. Before generation each verified place can be unticked; on an
 * existing trip each can be added to a day.
 */
export default function XhsCandidatesCard({ state, mode, selected, onToggle, availableDays = [], defaultDay, onAdd, onDismiss, busy }: Props) {
  const t = useT();
  const [day, setDay] = useState<number>(defaultDay ?? availableDays[0] ?? 1);
  const [period, setPeriod] = useState<SlotPeriod>('afternoon');
  const sourceLabel = t(state.source === 'link' ? 'xhs.fromLink' : 'xhs.fromScreenshots');

  return (
    <div className="border border-border rounded-xl p-3 flex flex-col gap-2.5 bg-surface" data-testid="xhs-card">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold">{sourceLabel}</span>
        {onDismiss && (
          <button type="button" aria-label={t('xhs.dismiss')} onClick={onDismiss} className="w-7 h-7 rounded-md flex items-center justify-center text-text-muted hover:bg-bg-base">
            <X size={14} />
          </button>
        )}
      </div>

      {state.status === 'reading' && (
        <p className="m-0 flex items-center gap-2 text-[13px] text-text-muted" data-testid="xhs-reading">
          <Loader2 size={14} className="animate-spin" /> {t(state.source === 'link' ? 'xhs.readingLink' : 'xhs.readingScreenshots', { count: state.count ?? 1 })}
        </p>
      )}
      {state.status === 'failed' && (
        <p className="m-0 text-[13px] text-delete" data-testid="xhs-error">
          {state.error}
        </p>
      )}
      {state.status === 'ready' && state.result.titleOnly && (
        <p className="m-0 text-[12px] text-text-muted" data-testid="xhs-title-only">
          {t('xhs.titleOnly')}
        </p>
      )}
      {state.status === 'ready' && state.result.verified.length === 0 && state.result.unverified.length === 0 && (
        <p className="m-0 text-[13px] text-text-muted" data-testid="xhs-none">
          {state.added ? t('xhs.allAdded') : t('xhs.none')}
        </p>
      )}

      {state.status === 'ready' && state.result.verified.length > 0 && (
        <>
          {mode === 'add' && (
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-text-muted">
              {t('xhs.addTo')}
              <select value={day} onChange={e => setDay(Number(e.target.value))} className="bg-surface border border-border-strong rounded-md px-2 py-1 text-text-main" data-testid="xhs-day">
                {availableDays.map(n => (
                  <option key={n} value={n}>
                    {t('itinerary.dayLabel', { day: n })}
                  </option>
                ))}
              </select>
              <select value={period} onChange={e => setPeriod(e.target.value as SlotPeriod)} className="bg-surface border border-border-strong rounded-md px-2 py-1 text-text-main" data-testid="xhs-period">
                {PERIODS.map(p => (
                  <option key={p} value={p}>
                    {t(`period.${p}`)}
                  </option>
                ))}
              </select>
            </div>
          )}
          <ul className="m-0 p-0 list-none flex flex-col gap-1.5" data-testid="xhs-verified">
            {state.result.verified.map(c => (
              <li key={c.key} className="flex items-start gap-2 text-[13px]">
                {mode === 'select' ? (
                  <input type="checkbox" checked={selected?.has(c.key) ?? true} onChange={() => onToggle?.(c.key)} className="mt-1" aria-label={c.name} data-testid={`xhs-pick-${c.key}`} />
                ) : (
                  <BadgeCheck size={14} className="mt-0.5 text-accent shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="font-medium">
                    {c.name}
                    {c.mentions > 1 && <span className="ml-1.5 text-[11px] text-text-muted">{t('xhs.mentions', { count: c.mentions })}</span>}
                  </div>
                  {c.poi?.address && <div className="text-[12px] text-text-muted truncate">{c.poi.address}</div>}
                  {c.hints.length > 0 && <div className="text-[12px] text-text-main/80">{c.hints.join(' · ')}</div>}
                </div>
                {mode === 'add' && (
                  <button type="button" disabled={busy} onClick={() => onAdd?.(c, day, period)} className="shrink-0 px-2.5 py-1 rounded-lg border border-border-strong text-[12px] hover:bg-bg-base disabled:opacity-50" data-testid={`xhs-add-${c.key}`}>
                    {t('xhs.add')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {state.status === 'ready' && state.result.unverified.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="xhs-unverified">
          <span className="flex items-center gap-1 text-[12px] text-text-muted">
            <CircleHelp size={12} /> {t('xhs.unverified')}
          </span>
          <ul className="m-0 pl-4 text-[12px] text-text-muted/80">
            {state.result.unverified.map(c => (
              <li key={c.key}>{c.name}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

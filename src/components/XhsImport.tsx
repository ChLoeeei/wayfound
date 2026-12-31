import React, { useRef, useState } from 'react';
import { ImagePlus, Link2, Loader2 } from 'lucide-react';
import type { UserCandidate } from '../types';
import { useT } from '../i18n';
import { describeApiError } from '../lib/apiError';
import { ACCEPTED_TYPES } from '../lib/photo';
import { MAX_SCREENSHOTS, readLink, readScreenshots, toUserCandidate, xhsErrorKey, type XhsState } from '../lib/xhs';
import XhsCandidatesCard from './XhsCandidatesCard';

interface Props {
  destination: string;
  onChange: (candidates: UserCandidate[]) => void;
}

/**
 * Before generation (plan items 13, 40): up to 9 Xiaohongshu screenshots or a
 * note link. The verified places are ticked by default and travel with the
 * request as places to plan with; unticked ones and unverified ones do not.
 */
export default function XhsImport({ destination, onChange }: Props) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [link, setLink] = useState('');
  const [state, setState] = useState<XhsState | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const publish = (s: XhsState | null, keys: Set<string>) => {
    onChange(s?.status === 'ready' ? s.result.verified.filter(c => keys.has(c.key)).map(toUserCandidate) : []);
  };
  const run = async (source: 'screenshot' | 'link', work: () => ReturnType<typeof readLink>, count?: number) => {
    setState({ status: 'reading', source, count });
    try {
      const result = await work();
      const keys = new Set(result.verified.map(c => c.key));
      const next: XhsState = { status: 'ready', source, result };
      setState(next);
      setSelected(keys);
      publish(next, keys);
    } catch (e) {
      const key = xhsErrorKey(e);
      setState({ status: 'failed', source, error: key ? t(key) : describeApiError(e, t) });
      publish(null, new Set());
    }
  };

  const disabled = !destination.trim() || state?.status === 'reading';
  return (
    <div className="flex flex-col gap-2" data-testid="xhs-import">
      <span className="text-[13px] text-text-muted">
        {t('xhs.importTitle')} <span className="text-text-muted/70">{t('form.optional')}</span>
      </span>
      <p className="m-0 -mt-1 text-[12px] text-text-muted" data-testid="xhs-import-hint">{t('xhs.importHint')}</p>
      <div className="flex flex-wrap gap-2">
        <input
          ref={fileRef}
          type="file"
          multiple
          accept={ACCEPTED_TYPES.join(',')}
          className="hidden"
          data-testid="xhs-files"
          onChange={e => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length) void run('screenshot', () => readScreenshots(files, destination.trim()), files.length);
          }}
        />
        <button type="button" disabled={disabled} onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1.5 min-h-[34px] px-3 rounded-lg border border-border-strong text-[13px] hover:bg-bg-base disabled:opacity-50" data-testid="xhs-screenshots-btn">
          <ImagePlus size={14} /> {t('xhs.chooseScreenshots', { max: MAX_SCREENSHOTS })}
        </button>
        <div className="flex flex-1 min-w-[12rem] gap-1.5">
          <input
            type="text"
            value={link}
            onChange={e => setLink(e.target.value)}
            placeholder={t('xhs.linkPlaceholder')}
            data-testid="xhs-link"
            className="flex-1 min-w-0 bg-surface border border-border-strong rounded-lg py-1.5 px-3 text-[13px] focus:outline-none focus:border-accent"
          />
          <button type="button" disabled={disabled || !link.trim()} onClick={() => void run('link', () => readLink(link.trim(), destination.trim()))} className="shrink-0 inline-flex items-center gap-1 px-3 rounded-lg border border-border-strong text-[13px] hover:bg-bg-base disabled:opacity-50" data-testid="xhs-link-btn">
            {state?.status === 'reading' && state.source === 'link' ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />} {t('xhs.read')}
          </button>
        </div>
      </div>
      {!destination.trim() && <p className="m-0 text-[12px] text-text-muted">{t('xhs.needDestination')}</p>}
      {state && (
        <XhsCandidatesCard
          state={state}
          mode="select"
          selected={selected}
          onToggle={key => {
            const next = new Set(selected);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            setSelected(next);
            publish(state, next);
          }}
          onDismiss={() => {
            setState(null);
            publish(null, new Set());
          }}
        />
      )}
    </div>
  );
}

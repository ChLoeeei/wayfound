import React, { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import type { Itinerary } from '../types';
import { useT } from '../i18n';
import { authHeaders } from '../lib/auth';
import { anonId } from '../lib/anon';

export const RATING_REASONS = ['too_rushed', 'wrong_places', 'bad_route', 'not_my_taste', 'other'] as const;

interface Saved {
  stars: number;
  reasons: string[];
  comment: string | null;
  consent: boolean;
}

/**
 * Under the plan (plan item 39): 1–5 stars, no pop-up. After a star: optional
 * reasons, one line of text, and "allow this trip to help improve Wayfound"
 * (unticked by default). One rating per trip, changeable; no account needed.
 */
export default function RatingBar({ itinerary }: { itinerary: Itinerary }) {
  const t = useT();
  const tripKey = itinerary.tripKey;
  const [stars, setStars] = useState(0);
  const [hover, setHover] = useState(0);
  const [reasons, setReasons] = useState<string[]>([]);
  const [comment, setComment] = useState('');
  const [consent, setConsent] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setStars(0);
    setReasons([]);
    setComment('');
    setConsent(false);
    setSaved(null);
    setOpen(false);
    if (!tripKey) return;
    let alive = true;
    (async () => {
      try {
        const q = new URLSearchParams({ tripKey, rater: anonId() });
        const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/rating?${q}`, { headers: await authHeaders() });
        const data = await res.json().catch(() => null);
        const r = data?.rating as Saved | null;
        if (alive && r) {
          setSaved(r);
          setStars(r.stars);
          setReasons(r.reasons ?? []);
          setComment(r.comment ?? '');
          setConsent(r.consent);
        }
      } catch {
        // shows as not rated
      }
    })();
    return () => {
      alive = false;
    };
  }, [tripKey]);

  if (!tripKey) return null;

  const send = async (next: { stars: number; reasons: string[]; comment: string; consent: boolean }) => {
    setError('');
    try {
      const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/rating`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ tripKey, rater: anonId(), session: anonId(), ...next, ...(next.consent ? { trip: itinerary } : {}) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSaved(await res.json());
    } catch {
      setError(t('rating.failed'));
    }
  };

  const pick = (n: number) => {
    setStars(n);
    setOpen(true);
    void send({ stars: n, reasons, comment, consent });
  };

  return (
    <div className="mt-4 pt-3 border-t border-border flex flex-col gap-2.5 print:hidden" data-testid="rating-bar">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-text-muted">{t('rating.prompt')}</span>
        <div className="flex" onMouseLeave={() => setHover(0)} role="radiogroup" aria-label={t('rating.prompt')}>
          {[1, 2, 3, 4, 5].map(n => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={stars === n}
              aria-label={t('rating.stars', { count: n })}
              onMouseEnter={() => setHover(n)}
              onClick={() => pick(n)}
              className="w-9 h-9 flex items-center justify-center"
              data-testid={`rate-${n}`}
            >
              <Star size={20} className={(hover || stars) >= n ? 'fill-accent text-accent' : 'text-border-strong'} />
            </button>
          ))}
        </div>
        {saved && !open && (
          <button type="button" onClick={() => setOpen(true)} className="text-[12px] text-text-muted underline" data-testid="rating-saved">
            {t('rating.thanks')}
          </button>
        )}
      </div>
      {open && stars > 0 && (
        <form
          className="flex flex-col gap-2"
          onSubmit={e => {
            e.preventDefault();
            void send({ stars, reasons, comment, consent }).then(() => setOpen(false));
          }}
        >
          <div className="flex flex-wrap gap-1.5">
            {RATING_REASONS.map(r => {
              const on = reasons.includes(r);
              return (
                <button
                  key={r}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setReasons(on ? reasons.filter(x => x !== r) : [...reasons, r])}
                  className={`min-h-[34px] px-3 rounded-full border text-[13px] ${on ? 'border-text-main bg-text-main text-white' : 'border-border-strong'}`}
                  data-testid={`reason-${r}`}
                >
                  {t(`rating.reasons.${r}`)}
                </button>
              );
            })}
          </div>
          <input value={comment} maxLength={500} onChange={e => setComment(e.target.value)} placeholder={t('rating.commentPlaceholder')} className="bg-surface border border-border-strong rounded-lg py-2 px-3 text-sm" data-testid="rating-comment" />
          <label className="flex items-start gap-2 text-[13px] text-text-muted">
            <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} className="mt-0.5" data-testid="rating-consent" />
            {t('rating.consent')}
          </label>
          <button type="submit" className="w-fit min-h-[36px] px-3.5 rounded-lg border border-border-strong text-[13px] hover:bg-bg-base" data-testid="rating-submit">
            {t('rating.submit')}
          </button>
        </form>
      )}
      {error && <p className="m-0 text-[12px] text-delete">{error}</p>}
    </div>
  );
}

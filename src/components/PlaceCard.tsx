import React, { useCallback, useRef, useState } from 'react';
import FloatingMenu from './FloatingMenu';
import { AlertTriangle, Star, ExternalLink, Trash2, GripVertical, Lock, LockOpen, RefreshCw, MoreHorizontal } from 'lucide-react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Itinerary, Place, SlotPeriod } from '../types';
import { proxyImageUrl } from '../lib/itineraryOps';
import { useT } from '../i18n';
import { placeMapLink } from '../lib/mapLinks';
import { normalizePlaceType } from '../lib/placeTypes';
import { usePlacePhoto } from '../lib/placePhotos';
import { useLang } from '../i18n';

interface PlaceCardProps {
  place: Place;
  index: number;
  /** Period the card currently lives in. Used by the slot picker. */
  period: SlotPeriod;
  isSelected: boolean;
  onSelect: () => void;
  onDelete?: () => void;
  /** The day this stop is on, all days of the trip, and "move to day N" (periods change by dragging). */
  dayNumber?: number;
  dayNumbers?: number[];
  onMoveToDay?: (dayNumber: number) => void;
  /** Disable drag-and-drop (read-only views). */
  disableDrag?: boolean;
  /** Hide the buttons and the drag grip (whole-trip export / print). */
  hideActions?: boolean;
  /** Partial replanning (feature C): keep / replace this stop. Buttons hidden when absent. */
  onToggleLock?: () => void;
  onReplace?: () => void;
  /** The last edit changed this stop: amber highlight and an "Updated" tag. */
  changed?: boolean;
  /** Disable replace while another edit is running. */
  editBusy?: boolean;
  /** Plan-check problems still on this stop after the repair rounds, already in the UI language (follow-up C). */
  checkNotes?: string[];
  /** The trip's map provider and destination: which map the "Open in …" link goes to (plan item 44). */
  trip?: Pick<Itinerary, 'mapProvider' | 'destination'>;
}

const ICON_BUTTON = 'w-8 h-8 rounded-lg border border-border-strong bg-surface flex items-center justify-center text-text-muted hover:text-text-main hover:bg-bg-base';
const MENU_ITEM = 'w-full flex items-center gap-2 px-3 py-2 text-left text-[13px] text-text-main hover:bg-bg-base disabled:opacity-40';

/**
 * One stop in the day's list (plan item 48): an image of about 96×96 on the
 * left when there is one (no empty space otherwise), then number, name,
 * estimated time, rating, `type · cost · stay`, a one-line note and a small
 * "Open in …" link line. One row of buttons: replace stays out, the rest
 * (lock, move to another day, delete) sit under "···"; periods change by
 * dragging. Clicking the photo (or the note) opens the large photo with its
 * credits and the full note; clicking the card selects it, which also lets
 * a Google trip fetch Google's photo. The whole card is the drag source (a few
 * pixels of movement on desktop, a long press on touch, so scrolling and
 * clicking still work); the grip on the left is the visible hint and the
 * keyboard handle.
 */
export default function PlaceCard({
  place,
  index,
  period,
  isSelected,
  onSelect,
  onDelete,
  dayNumber,
  dayNumbers = [],
  onMoveToDay,
  disableDrag,
  hideActions,
  onToggleLock,
  onReplace,
  changed,
  editBusy,
  checkNotes = [],
  trip,
}: PlaceCardProps) {
  const mapLink = placeMapLink(place, trip ?? { destination: '' });
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const [imageFailed, setImageFailed] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);

  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: place.id,
    disabled: disableDrag,
  });


  const dragStyle: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  // Trips saved before types were normalised may carry a provider's own type ("ramen_restaurant").
  const meta = [t(`place.types.${normalizePlaceType(place.type)}`), place.estimatedCost > 0 ? `¥${place.estimatedCost}` : t('place.free')];
  if (place.duration > 0) meta.push(t('place.hours', { hours: Math.round((place.duration / 60) * 10) / 10 }));
  const border = isSelected ? 'border-accent shadow-sm' : changed ? 'border-updated-line' : place.locked ? 'border-border-strong' : 'border-border hover:border-border-strong';
  const [lang] = useLang();
  // Selecting the card (a click) counts as opening it: a Google trip may then fetch Google's photo.
  const photo = usePlacePhoto(place, trip, expanded || isSelected, lang);
  // Amap photos go through our proxy (no CORS there); Wikimedia and Google URLs are loaded as they are (no key in either).
  const image = photo && !imageFailed ? (photo.source === 'amap' ? proxyImageUrl(photo.url) : photo.url) : null;
  const canDrag = !disableDrag && !hideActions;
  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  return (
    <article
      ref={setNodeRef}
      style={dragStyle}
      data-testid={`place-card-${place.id}`}
      data-changed={changed ? 'true' : undefined}
      data-locked={place.locked ? 'true' : undefined}
      aria-selected={isSelected}
      className={`group relative flex flex-col p-2.5 md:p-3 border rounded-xl cursor-pointer transition-colors ${canDrag ? 'touch-manipulation' : ''} ${changed ? 'bg-updated-tint' : 'bg-surface'} ${border}`}
      onClick={onSelect}
      // The whole card drags (pointer: after a few pixels; touch: long press; see ItineraryPane sensors).
      {...(canDrag ? listeners : {})}
    >
      <div className="flex gap-3 min-w-0">
        {canDrag && (
          <button
            type="button"
            ref={setActivatorNodeRef}
            aria-label={t('place.drag')}
            data-testid={`place-drag-${place.id}`}
            {...attributes}
            {...listeners}
            onClick={e => e.stopPropagation()}
            className="-ml-1 self-center w-5 h-10 flex-none flex items-center justify-center text-text-muted/60 hover:text-text-main cursor-grab active:cursor-grabbing"
          >
            <GripVertical size={16} />
          </button>
        )}

        {image && (
          <img
            src={image}
            alt={t('place.enlargePhoto', { name: place.name })}
            role="button"
            tabIndex={0}
            onClick={e => {
              e.stopPropagation();
              setExpanded(v => !v);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setExpanded(v => !v);
              }
            }}
            className="flex-none w-24 h-24 rounded-lg object-cover border border-border bg-bg-base cursor-zoom-in"
            crossOrigin="anonymous"
            referrerPolicy="no-referrer"
            loading="lazy"
            data-testid={`place-thumb-${place.id}`}
            onError={() => setImageFailed(true)}
          />
        )}

        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="flex items-start gap-2 min-w-0">
            <span
              className={`flex-none inline-flex items-center justify-center w-6 h-6 mt-px rounded-full text-white text-[11px] font-semibold ${isSelected ? 'bg-accent' : changed ? 'bg-updated' : 'bg-text-main'}`}
              aria-hidden="true"
            >
              {index + 1}
            </span>
            <h4 className="m-0 flex-1 min-w-0 font-semibold leading-snug break-words">{place.name}</h4>

            {!hideActions && (
              <div className="flex-none flex items-center gap-1.5 -mt-0.5" data-testid={`place-actions-${place.id}`}>
                {onReplace && (
                  <button
                    type="button"
                    aria-label={t('place.replace')}
                    title={t('place.replace')}
                    data-testid={`place-replace-${place.id}`}
                    disabled={!!place.locked || editBusy}
                    onClick={stop(onReplace)}
                    className={`${ICON_BUTTON} hover:text-accent hover:border-accent-line disabled:opacity-40 disabled:hover:text-text-muted disabled:hover:border-border-strong`}
                  >
                    <RefreshCw size={14} />
                  </button>
                )}
                <div className="relative">
                  <button
                    ref={moreRef}
                    type="button"
                    onClick={stop(() => setMenuOpen(v => !v))}
                    aria-label={t('place.more')}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    data-testid={`place-more-${place.id}`}
                    className={ICON_BUTTON}
                  >
                    <MoreHorizontal size={15} />
                  </button>
                  {/* Floats above the page so the scrolling plan column cannot cut it off. React events
                      from the portal still bubble to the card, hence the stopPropagation. */}
                  <FloatingMenu anchorRef={moreRef} open={menuOpen} onClose={closeMenu} width={224} className="py-1" testId={`place-menu-${place.id}`}>
                    <div onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
                      {onToggleLock && (
                        <button
                          type="button"
                          role="menuitem"
                          aria-pressed={!!place.locked}
                          data-testid={`place-lock-${place.id}`}
                          onClick={() => {
                            onToggleLock();
                            setMenuOpen(false);
                          }}
                          className={MENU_ITEM}
                        >
                          {place.locked ? <LockOpen size={14} /> : <Lock size={14} />}
                          {place.locked ? t('place.unlock') : t('place.lock')}
                        </button>
                      )}
                      {onMoveToDay && (
                        <label className="flex items-center justify-between gap-2 px-3 py-2 text-[13px] text-text-main">
                          {t('place.moveToDay')}
                          <select
                            data-testid={`place-day-${place.id}`}
                            value={dayNumber}
                            onChange={e => {
                              const next = Number(e.target.value);
                              if (next !== dayNumber) onMoveToDay(next);
                              setMenuOpen(false);
                            }}
                            className="bg-surface border border-border-strong rounded-md px-2 py-1 text-text-main focus:outline-none focus:border-accent"
                          >
                            {dayNumbers.map(n => (
                              <option key={n} value={n}>
                                {t('itinerary.dayLabel', { day: n })}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {onDelete && (
                        <button
                          type="button"
                          role="menuitem"
                          data-testid={`place-delete-${place.id}`}
                          onClick={() => {
                            setMenuOpen(false);
                            onDelete();
                          }}
                          className={`${MENU_ITEM} text-delete hover:bg-delete-tint`}
                        >
                          <Trash2 size={14} /> {t('place.delete')}
                        </button>
                      )}
                    </div>
                  </FloatingMenu>
                </div>
              </div>
            )}
          </div>

          <div className="text-text-muted text-[13px] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {place.start && place.end && (
              <span className="tabular-nums" data-testid={`place-time-${place.id}`} title={t('itinerary.travel.estimated')}>
                {t('itinerary.approx', { time: `${place.start}–${place.end}` })}
              </span>
            )}
            {place.rating != null && place.ratingSource && (
              <span className="inline-flex items-center gap-1 text-accent font-medium" data-testid={`place-rating-${place.id}`} title={t(`place.ratingFrom.${place.ratingSource}`)}>
                <Star size={11} className="fill-current" />
                {place.rating}
                <span className="text-text-muted font-normal text-[11px]">{t(`place.ratingFrom.${place.ratingSource}`)}</span>
              </span>
            )}
            <span>{meta.join(' · ')}</span>
          </div>

          {(changed || place.locked || place.unverified || place.hoursWarning || place.reservation || place.fromUser) && (
            <div className="flex flex-wrap gap-1.5">
              {changed && (
                <span className="text-xs font-semibold text-updated-text bg-updated-chip px-2 py-0.5 rounded-full" data-testid={`place-updated-${place.id}`}>
                  {t('itinerary.updated')}
                </span>
              )}
              {place.locked && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-text-muted bg-bg-base px-2 py-0.5 rounded-full" data-testid={`place-locked-${place.id}`}>
                  <Lock size={10} /> {t('place.locked')}
                </span>
              )}
              {place.hoursWarning && (
                <span className="text-xs font-semibold text-delete bg-delete-tint px-2 py-0.5 rounded-full" title={place.openingHours} data-testid={`place-hours-${place.id}`}>
                  {t(place.hoursWarning === 'closed' ? 'place.hoursClosed' : 'place.hoursOutside')}
                </span>
              )}
              {place.reservation && (
                <span className="text-xs font-medium text-accent-deep bg-accent-tint px-2 py-0.5 rounded-full" data-testid={`place-reservation-${place.id}`}>
                  {t('place.reservation')}
                </span>
              )}
              {place.fromUser && (
                <span className="text-xs font-medium text-text-muted bg-bg-base px-2 py-0.5 rounded-full" data-testid={`place-from-${place.id}`}>
                  {t(place.fromUser === 'screenshot' ? 'place.fromScreenshot' : 'place.fromLink')}
                </span>
              )}
              {place.unverified && (
                <span className="text-xs font-semibold text-updated-text bg-updated-chip px-2 py-0.5 rounded-full" title={t('itinerary.unverifiedHint')} data-testid={`place-unverified-${place.id}`}>
                  {t('itinerary.unverified')}
                </span>
              )}
            </div>
          )}

          {checkNotes.length > 0 && (
            <ul className="m-0 p-0 list-none flex flex-col gap-0.5" data-testid={`place-check-${place.id}`}>
              {checkNotes.map((n, i) => (
                <li key={i} className="flex items-start gap-1 text-[12px] text-updated-text">
                  <AlertTriangle size={12} className="mt-[2px] shrink-0" />
                  {n}
                </li>
              ))}
            </ul>
          )}

          {place.aiNote && !expanded && (
            // One line here; the whole note when expanded. Printed / exported in full.
            <p
              className={`m-0 text-[13px] text-text-main/80 leading-snug ${hideActions ? '' : 'truncate cursor-pointer'} print:whitespace-normal print:overflow-visible`}
              data-testid={`place-note-${place.id}`}
              title={hideActions ? undefined : t('place.showMore')}
              onClick={
                hideActions
                  ? undefined
                  : e => {
                      e.stopPropagation();
                      setExpanded(true);
                    }
              }
            >
              {place.aiNote}
            </p>
          )}

          {!hideActions && (
            // Small link line on the card itself, as before (plan item 44: the trip's own map service).
            <div className="flex flex-wrap items-center gap-x-3 text-xs" data-testid={`place-links-${place.id}`}>
              <a
                href={mapLink.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={e => e.stopPropagation()}
                className="inline-flex items-center gap-1"
                data-testid={`place-map-link-${place.id}`}
              >
                {t(mapLink.labelKey)} <ExternalLink size={11} />
              </a>
              {place.externalUrl && (
                <a href={place.externalUrl} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} className="inline-flex items-center gap-1">
                  {t('place.viewDetails')} <ExternalLink size={11} />
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      {expanded && (
        <div className="mt-2.5 pt-2.5 border-t border-border flex flex-col gap-2.5 cursor-default" onClick={e => e.stopPropagation()} data-testid={`place-details-${place.id}`}>
          {image && (
            <figure className="m-0 flex flex-col gap-1" data-testid={`place-photo-${place.id}`}>
              <img
                src={image}
                alt={place.name}
                onClick={() => setExpanded(false)}
                className="w-full max-h-80 rounded-lg object-cover border border-border cursor-zoom-out"
                crossOrigin="anonymous"
                referrerPolicy="no-referrer"
              />
              {photo && photo.credits.length > 0 && (
                // Wikimedia: author, licence, Commons. Google: the photographer(s) and the photo on Google Maps (both required).
                <figcaption className="text-[11px] text-text-muted" data-testid={`place-photo-credit-${place.id}`}>
                  {t('place.photoBy')}{' '}
                  {photo.credits.map((c, i) => (
                    <React.Fragment key={i}>
                      {i > 0 && ' · '}
                      {c.href ? (
                        <a href={c.href} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:underline">
                          {c.text}
                        </a>
                      ) : (
                        c.text
                      )}
                    </React.Fragment>
                  ))}
                </figcaption>
              )}
            </figure>
          )}
          {place.aiNote && <p className="m-0 text-sm text-text-main/90 leading-relaxed">{place.aiNote}</p>}
          {place.openingHours && <p className="m-0 text-[12px] text-text-muted">{t('place.openingHours', { hours: place.openingHours })}</p>}
        </div>
      )}
    </article>
  );
}

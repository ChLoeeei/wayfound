import React, { useMemo, useState } from 'react';
import { ShieldAlert, Loader2, RefreshCw, Plus, Info, Check, AlertTriangle, BookOpen, Search, Undo2, Footprints, TrainFront, Car } from 'lucide-react';
import {
  DndContext,
  MouseSensor,
  TouchSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
  type DragStartEvent,
  DragOverlay,
  useDroppable,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { repackTimes } from '../lib/schedule';
import type { Day, Itinerary, Place, SlotPeriod } from '../types';
import {
  orderedSlots,
  PERIOD_TIME_HINT,
  findPlace,
  movePlace,
  deletePlace,
  dayCostPerPerson,
  isWithinDailyBudget,
} from '../lib/itineraryOps';
import PlaceCard from './PlaceCard';
import { issueTextKey, pageIssues, type PlanIssue } from '../lib/planCheck';
import { useT } from '../i18n';
import { useFeatures } from '../lib/appConfig';

interface ItineraryPaneProps {
  itinerary: Itinerary;
  /** Day shown; the pane renders one day at a time (day tabs). */
  activeDay: number;
  onChangeDay: (dayNumber: number) => void;
  selectedPlaceId: string | null;
  onSelectPlace: (id: string) => void;
  onUpdateItinerary: (next: Itinerary) => void;
  onRequestDelete: (place: Place, dayNumber: number, period: SlotPeriod, atIndex: number) => void;
  onAddPlaceToSlot: (dayNumber: number, period: SlotPeriod) => void;
  /** Render in read-only mode (shared view). Disables editing affordances. */
  readOnly?: boolean;
  /** Optional ref so parents (export) can capture the rendered list as DOM. */
  rootRef?: React.Ref<HTMLDivElement>;
  /** Per-person daily budget cap from the request, for the day summary row. */
  budgetCap?: number;
  /** Extra controls for the day header row (the "more" menu). */
  headerActions?: React.ReactNode;
  /**
   * Render every day stacked instead of the tabbed single day. Used while
   * exporting an image and while printing, so both cover the whole trip.
   */
  allDays?: boolean;
  /** Opens the agent panel on the lessons this plan used (the "Used N lessons" chip). */
  onShowLessons?: () => void;
  /** Partial replanning (feature C). */
  changedPlaceIds?: string[];
  onToggleLock?: (placeId: string) => void;
  onReplace?: (place: Place, dayNumber: number, period: SlotPeriod) => void;
  onUndoEdit?: () => void;
  canUndoEdit?: boolean;
  editBusy?: boolean;
}

const TRAVEL_ICON = { walk: Footprints, transit: TrainFront, drive: Car } as const;

/** Server attribution strings (server/tools/attributions.ts) → locale keys. Unknown strings render as sent. */
const ATTRIBUTION_KEYS: Record<string, string> = {
  'Place data © OpenStreetMap contributors, ODbL': 'osm',
  'Destination context from Wikivoyage, CC BY-SA 4.0': 'wikivoyage',
};

interface VerifyIssue {
  severity: 'low' | 'medium' | 'high';
  message: string;
  suggestion: string;
}

interface DroppableSlotProps {
  dayNumber: number;
  period: SlotPeriod;
  placeIds: string[];
  children: React.ReactNode;
}

function DroppableSlot({ dayNumber, period, placeIds, children }: DroppableSlotProps) {
  const { setNodeRef, isOver } = useDroppable({
    id: `slot-${dayNumber}-${period}`,
    data: { dayNumber, period, kind: 'slot' },
  });
  return (
    <div
      ref={setNodeRef}
      data-testid={`slot-${dayNumber}-${period}`}
      className={`flex flex-col gap-2.5 rounded-xl transition-colors ${isOver ? 'bg-accent-soft ring-1 ring-accent-line' : ''}`}
    >
      <SortableContext items={placeIds} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </div>
  );
}

/**
 * The itinerary section of the plan view: day tabs, one day's stops as
 * cards grouped by period, and the day summary. Drag-and-drop moves stops
 * between periods of the shown day; moving a stop to another day goes
 * through the card's expand menu (slot picker) or the search modal.
 */
/** Neither a flight / train time nor a hotel (booked or "not booked yet") was filled in. */
export function nothingGiven(it: Pick<Itinerary, 'logistics'>): boolean {
  const l = it.logistics;
  return !l?.arrival && !l?.departure && !l?.lodging && !l?.lodgingStatus;
}

export default function ItineraryPane({
  itinerary,
  activeDay,
  onChangeDay,
  selectedPlaceId,
  onSelectPlace,
  onUpdateItinerary,
  onRequestDelete,
  onAddPlaceToSlot,
  readOnly,
  rootRef,
  budgetCap,
  headerActions,
  allDays,
  onShowLessons,
  changedPlaceIds = [],
  onToggleLock,
  onReplace,
  onUndoEdit,
  canUndoEdit,
  editBusy,
}: ItineraryPaneProps) {
  const t = useT();
  const features = useFeatures();
  // Whole-trip mode is for export and print, so it carries no edit controls.
  const editable = !readOnly && !allDays;
  const [verifying, setVerifying] = useState(false);
  const [issues, setIssues] = useState<VerifyIssue[]>([]);
  // "AI check" (follow-up C): the rule check's result at the time of the click, then the AI's suggestions.
  const [checkRun, setCheckRun] = useState<{ rules: PlanIssue[]; ai: 'pending' | 'done' | 'failed' } | null>(null);
  // Problems the repair rounds left, recomputed on every edit (same rules as the server's plan check).
  const checks = useMemo(() => pageIssues(itinerary, budgetCap), [itinerary, budgetCap]);
  const issueText = (i: PlanIssue) => t(issueTextKey(i), i.params ?? {});
  const notesFor = (placeId: string) => checks.filter(i => i.placeId === placeId).map(issueText);
  const dayNotes = (n: number) => checks.filter(i => i.day === n && !i.placeId && i.kind !== 'over_budget');
  const [activeDragId, setActiveDragId] = useState<string | null>(null);

  // The whole card is the drag source (PlaceCard): mouse after 6 px, touch after a 250 ms press
  // (so a swipe still scrolls the page), keyboard on the grip.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragStart = (e: DragStartEvent) => {
    setActiveDragId(String(e.active.id));
  };

  const handleDragEnd = (e: DragEndEvent) => {
    setActiveDragId(null);
    const { active, over } = e;
    if (!over) return;

    const placeId = String(active.id);
    const targetData = over.data.current as { dayNumber?: number; period?: SlotPeriod; kind?: string } | undefined;

    // Dropped on another card → reorder within the same slot, or move to that card's slot
    if (over.id !== active.id && !targetData?.kind) {
      const overFound = findPlace(itinerary, String(over.id));
      const fromFound = findPlace(itinerary, placeId);
      if (overFound && fromFound) {
        const sameSlot = overFound.day.dayNumber === fromFound.day.dayNumber && overFound.slot.period === fromFound.slot.period;
        if (sameSlot && overFound.placeIndex === fromFound.placeIndex) return;
        const next = movePlace(itinerary, placeId, overFound.day.dayNumber, overFound.slot.period, overFound.placeIndex);
        // Re-pack the estimated times and travel in the new order (stop 4 must not show a later time than stop 5).
        onUpdateItinerary(repackTimes(next));
      }
      return;
    }

    // Dropped on a slot container directly (empty slot or below cards)
    if (targetData?.kind === 'slot' && typeof targetData.dayNumber === 'number' && targetData.period) {
      const next = movePlace(itinerary, placeId, targetData.dayNumber, targetData.period);
      onUpdateItinerary(repackTimes(next));
    }
  };

  const handleDragCancel = () => setActiveDragId(null);

  /** "Move to day N" (periods are changed by dragging): same period, appended at its end. */
  const handleMoveToDay = (placeId: string, dayNumber: number) => {
    const found = findPlace(itinerary, placeId);
    if (!found || found.day.dayNumber === dayNumber) return;
    onUpdateItinerary(repackTimes(movePlace(itinerary, placeId, dayNumber, found.slot.period)));
  };


  const handleDelete = (place: Place, dayNumber: number, period: SlotPeriod, atIndex: number) => {
    onRequestDelete(place, dayNumber, period, atIndex);
    onUpdateItinerary(repackTimes(deletePlace(itinerary, place.id)));
  };

  const verifyItinerary = async () => {
    setVerifying(true);
    setIssues([]);
    setCheckRun({ rules: checks, ai: 'pending' });
    let ok = false;
    try {
      const res = await fetch(`${process.env.API_BASE_URL}/api/verify-itinerary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itinerary }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setIssues(Array.isArray(data) ? data : []);
      ok = true;
    } catch (e) {
      console.error(e);
    } finally {
      setVerifying(false);
      setCheckRun(prev => (prev ? { ...prev, ai: ok ? 'done' : 'failed' } : prev));
    }
  };

  const activePlace = activeDragId ? findPlace(itinerary, activeDragId)?.place : null;
  const day = itinerary.days.find(d => d.dayNumber === activeDay) ?? itinerary.days[0];
  const shownDays = allDays ? itinerary.days : day ? [day] : [];
  const dayTitle = (d: Day) =>
    d.theme ? t('itinerary.dayHeading', { n: d.dayNumber, theme: d.theme }) : t('itinerary.day', { n: d.dayNumber });

  // "N of M stops matched search results", from the server's grounding
  // check (same rule as the eval's hallucination score). Hidden on
  // itineraries that never carried the field (saved / shared ones).
  const ungroundedCounts = new Map<string, number>();
  for (const n of itinerary.ungroundedPlaceNames ?? []) ungroundedCounts.set(n, (ungroundedCounts.get(n) ?? 0) + 1);
  const dayGrounding = (d: Day) => {
    if (!itinerary.ungroundedPlaceNames) return null;
    const counts = new Map(ungroundedCounts);
    let total = 0;
    let matched = 0;
    for (const slot of d.slots) {
      for (const p of slot.places) {
        total++;
        const left = counts.get(p.name) ?? 0;
        if (left > 0) counts.set(p.name, left - 1);
        else matched++;
      }
    }
    if (total === 0) return null;
    const all = matched === total;
    return (
      <div className="flex items-center gap-1.5 text-[13px]" data-testid={allDays ? `day-grounding-${d.dayNumber}` : 'day-grounding'}>
        {all ? <Check size={16} className="text-accent shrink-0" strokeWidth={2.2} /> : <Search size={15} className="text-updated shrink-0" />}
        {t(all ? 'itinerary.groundedAll' : 'itinerary.groundedSome', { matched, total })}
      </div>
    );
  };

  const usedLessons = itinerary.usedLessonIds;
  // The chip opens the Lessons tab, which only developer configurations have.
  const lessonsChip =
    usedLessons && !allDays && features.agentPanelTabs.includes('lessons') ? (
      <button
        type="button"
        onClick={onShowLessons}
        disabled={!onShowLessons}
        title={t('itinerary.usedLessonsHint')}
        data-testid="used-lessons"
        className={`inline-flex items-center gap-1.5 min-h-[28px] px-2.5 rounded-full text-[12px] font-medium border print:hidden ${
          usedLessons.length > 0 ? 'bg-accent-tint border-accent-line text-accent-deep' : 'bg-bg-base border-border text-text-muted'
        } disabled:cursor-default`}
      >
        <BookOpen size={13} />
        {usedLessons.length > 0 ? t('itinerary.usedLessons', { count: usedLessons.length }) : t('itinerary.noLessonsUsed')}
      </button>
    ) : null;

  const dayBudget = (d: Day) => {
    if (budgetCap == null) return null;
    const total = Math.round(dayCostPerPerson(d));
    const within = isWithinDailyBudget(total, budgetCap);
    return (
      <div className="flex items-center gap-1.5 text-[13px]" data-testid={allDays ? `day-budget-${d.dayNumber}` : 'day-budget'}>
        {within ? (
          <Check size={16} className="text-accent shrink-0" strokeWidth={2.2} />
        ) : (
          <AlertTriangle size={16} className="text-updated shrink-0" strokeWidth={2.2} />
        )}
        {t(within ? 'itinerary.dayTotalUnder' : 'itinerary.dayTotalOver', {
          total,
          cap: budgetCap,
        })}
      </div>
    );
  };

  return (
    <div ref={rootRef} className={`flex flex-col gap-3.5 ${allDays ? 'p-4' : ''}`} data-testid="itinerary-pane">
      {!allDays && (
        <nav aria-label={t('itinerary.days')} className="flex flex-wrap gap-1.5 print:hidden" data-testid="day-tabs">
          {itinerary.days.map(d => {
            const active = d.dayNumber === day?.dayNumber;
            return (
              <button
                key={d.dayNumber}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => onChangeDay(d.dayNumber)}
                data-testid={`day-tab-${d.dayNumber}`}
                className={`min-h-[36px] px-3.5 rounded-full border transition-colors ${
                  active
                    ? 'bg-text-main text-white border-text-main font-medium'
                    : 'bg-surface text-text-main border-border hover:bg-bg-base'
                }`}
              >
                {t('itinerary.day', { n: d.dayNumber })}
                {checks.some(i => i.day === d.dayNumber && i.kind !== 'over_budget') && (
                  <span className="inline-block w-1.5 h-1.5 ml-1.5 mb-0.5 rounded-full bg-updated align-middle" aria-label={t('check.title')} data-testid={`day-tab-check-${d.dayNumber}`} />
                )}
              </button>
            );
          })}
        </nav>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <h1 className="m-0 font-display text-2xl font-semibold min-w-0">{allDays || !day ? itinerary.title : dayTitle(day)}</h1>
        {lessonsChip}
        <div className="flex-1" />
        {editable && canUndoEdit && onUndoEdit && (
          <button
            type="button"
            onClick={onUndoEdit}
            disabled={editBusy}
            className="flex items-center gap-1.5 min-h-[34px] px-3 border border-updated-line bg-updated-tint text-updated-text rounded-full text-[13px] hover:bg-updated-chip disabled:opacity-50 print:hidden"
            data-testid="undo-edit"
          >
            <Undo2 size={14} />
            {t('itinerary.undoLast')}
          </button>
        )}
        {editable && (
          <button
            type="button"
            onClick={verifyItinerary}
            disabled={verifying}
            className="flex items-center gap-1.5 min-h-[34px] px-3 border border-border-strong rounded-full bg-surface text-[13px] hover:bg-bg-base disabled:opacity-50 print:hidden"
            data-testid="ai-check"
          >
            {verifying ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            {t('itinerary.aiCheck')}
          </button>
        )}
        {!allDays && headerActions}
      </div>

      {itinerary.stayArea && (
        <p className="m-0 text-[13px] text-text-main" data-testid="stay-area">
          {t('logistics.stayArea', { text: itinerary.stayArea })}
        </p>
      )}

      {itinerary.summary && <p className="m-0 text-text-muted text-[13px]">{itinerary.summary}</p>}

      {itinerary.defaultTimes && (
        <p className="m-0 flex items-start gap-1.5 text-[13px] text-text-muted" data-testid="default-times-note">
          <Info size={14} className="mt-0.5 shrink-0" />
          {t(nothingGiven(itinerary) ? 'logistics.defaultTimesNothing' : 'logistics.defaultTimes')}
        </p>
      )}
      {itinerary.groundingWarning && (
        <p className="m-0 flex items-start gap-1.5 text-[12px] text-updated-text" data-testid="grounding-warning">
          <Info size={14} className="mt-[1px] shrink-0" />
          {t('itinerary.groundingWarning')}
        </p>
      )}

      {checkRun && (
        <div className="p-3.5 border border-border rounded-xl flex flex-col gap-3" data-testid="ai-issues">
          <div data-testid="rule-check">
            <h4 className="m-0 mb-1.5 flex items-center gap-2 text-text-main font-medium text-sm">
              <ShieldAlert size={15} />
              {t('check.title')}
            </h4>
            {checkRun.rules.length === 0 ? (
              <p className="m-0 text-[13px] text-text-muted">{t('check.none')}</p>
            ) : (
              <ul className="m-0 p-0 list-none flex flex-col gap-1">
                {checkRun.rules.map((iss, i) => (
                  <li key={i} className="text-[13px] text-text-main">
                    <span className="text-text-muted">{t('check.itemPrefix', { where: `${t('check.dayLabel', { n: iss.day })}${iss.place ? ` · ${iss.place}` : ''}` })}</span>
                    {issueText(iss)}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div data-testid="ai-suggestions">
            <h4 className="m-0 mb-1.5 text-text-main font-medium text-sm">{t('check.aiTitle')}</h4>
            {checkRun.ai === 'pending' ? (
              <Loader2 size={14} className="animate-spin text-text-muted" />
            ) : checkRun.ai === 'failed' ? (
              <p className="m-0 text-[13px] text-text-muted">{t('check.aiFailed')}</p>
            ) : issues.length === 0 ? (
              <p className="m-0 text-[13px] text-text-muted">{t('check.aiNone')}</p>
            ) : (
              <ul className="m-0 p-0 list-none flex flex-col gap-2">
                {issues.map((iss, i) => (
                  <li key={i} className="text-[13px]">
                    <div className="font-medium text-text-main">{iss.message}</div>
                    <div className="text-text-muted mt-0.5">{iss.suggestion}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {shownDays.length > 0 && (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          {shownDays.map(d => {
            let runningIndex = 0;
            return (
              <section key={d.dayNumber} className="flex flex-col gap-4" data-testid={`day-${d.dayNumber}`}>
                {allDays && <h2 className="m-0 font-display text-lg font-semibold">{dayTitle(d)}</h2>}
                {dayNotes(d.dayNumber).length > 0 && (
                  <ul className="m-0 p-0 list-none flex flex-col gap-0.5" data-testid={`day-check-${d.dayNumber}`}>
                    {dayNotes(d.dayNumber).map((iss, i) => (
                      <li key={i} className="flex items-start gap-1.5 text-[13px] text-updated-text">
                        <AlertTriangle size={14} className="mt-[2px] shrink-0" />
                        {issueText(iss)}
                      </li>
                    ))}
                  </ul>
                )}
                {orderedSlots(d).map(slot => (
                  <div key={slot.period} className="flex flex-col gap-2">
                    <div className="flex items-baseline justify-between">
                      <h4 className="m-0 text-[13px] font-medium text-text-muted">{t(`period.${slot.period}`)}</h4>
                      <span className="text-[12px] text-text-muted tabular-nums">{PERIOD_TIME_HINT[slot.period]}</span>
                    </div>

                    <DroppableSlot dayNumber={d.dayNumber} period={slot.period} placeIds={slot.places.map(p => p.id)}>
                      {slot.places.length === 0 && <p className="m-0 text-xs text-text-muted px-3 py-2">{t('itinerary.emptySlot')}</p>}

                      {slot.places.map((place, placeIdx) => {
                        const idx = runningIndex++;
                        const travel = place.travelFromPrev;
                        const TravelIcon = travel ? TRAVEL_ICON[travel.mode] : null;
                        return (
                          <React.Fragment key={place.id}>
                            {travel && TravelIcon && (
                              <div className="flex items-center gap-1.5 px-3 text-[12px] text-text-muted" data-testid={`travel-${place.id}`}>
                                <TravelIcon size={13} className="shrink-0" />
                                {t(`itinerary.travel.${travel.mode}`, { minutes: travel.minutes })} · {(travel.distanceM / 1000).toFixed(1)} km · {t('itinerary.travel.estimated')}
                              </div>
                            )}
                            <PlaceCard
                              place={place}
                              trip={itinerary}
                              index={idx}
                              period={slot.period}
                              isSelected={selectedPlaceId === place.id}
                              onSelect={() => onSelectPlace(place.id)}
                              onDelete={!editable ? undefined : () => handleDelete(place, d.dayNumber, slot.period, placeIdx)}
                              dayNumber={d.dayNumber}
                              dayNumbers={itinerary.days.map(x => x.dayNumber)}
                              onMoveToDay={!editable || itinerary.days.length < 2 ? undefined : day => handleMoveToDay(place.id, day)}
                              disableDrag={!editable}
                              hideActions={allDays}
                              onToggleLock={editable && onToggleLock ? () => onToggleLock(place.id) : undefined}
                              onReplace={editable && onReplace ? () => onReplace(place, d.dayNumber, slot.period) : undefined}
                              changed={changedPlaceIds.includes(place.id)}
                              editBusy={editBusy}
                              checkNotes={notesFor(place.id)}
                            />
                          </React.Fragment>
                        );
                      })}

                      {editable && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            onAddPlaceToSlot(d.dayNumber, slot.period);
                          }}
                          className="w-full min-h-[40px] border border-dashed border-border-strong rounded-xl flex items-center justify-center gap-2 text-text-muted hover:text-accent hover:border-accent-line transition-colors text-[13px] print:hidden"
                          data-testid={`add-place-${d.dayNumber}-${slot.period}`}
                        >
                          <Plus size={14} />
                          {t('itinerary.addPlace')}
                        </button>
                      )}
                    </DroppableSlot>
                  </div>
                ))}
                {allDays && dayBudget(d)}
            {allDays && dayGrounding(d)}
              </section>
            );
          })}

          <DragOverlay>
            {activePlace ? (
              <div className="opacity-90 rotate-1 scale-[1.02] shadow-xl rounded-xl border border-accent bg-surface px-4 py-3 text-sm">
                {activePlace.name}
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}

      <div className="flex flex-wrap gap-2.5 pt-2 border-t border-border text-[13px]" data-testid="day-summary">
        {!allDays && day && dayBudget(day)}
        {!allDays && day && dayGrounding(day)}
        {itinerary.sourceAttributions && itinerary.sourceAttributions.length > 0 && (
          <div className="text-[12px] text-text-muted w-full" data-testid="source-attributions">
            {itinerary.sourceAttributions.map(a => (ATTRIBUTION_KEYS[a] ? t(`itinerary.attribution.${ATTRIBUTION_KEYS[a]}`) : a)).join(' · ')}
          </div>
        )}
      </div>
    </div>
  );
}

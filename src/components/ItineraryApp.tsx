import React, { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { MoreHorizontal, Loader2, Share2, Download, FileImage, Cloud } from 'lucide-react';
import { PlanningInput, ClarificationQuestion, Itinerary, Place, SlotPeriod } from '../types';
import MapPane from './MapPane';
import ItineraryPane from './ItineraryPane';
import TopBar from './TopBar';
import FloatingMenu from './FloatingMenu';
import ConversationPane, { type Stage } from './ConversationPane';
import AgentPanel, { type AgentPanelTab, loadPanelOpen, savePanelOpen } from './AgentPanel';
import type { LessonFilter } from '../lib/lessons';
import UndoSnack from './UndoSnack';
import PlaceSearchModal from './PlaceSearchModal';
import { diffDays } from './PlanningForm';
import { insertPlace } from '../lib/itineraryOps';
import { type ChatTurn, type EditPlan, type ReplanResponse, firstTargetDay, namesOfSlots, newTurn, pushHistory, replacePlan, toggleLock } from '../lib/editFlow';
import { downloadAsPng } from '../lib/export';
import { candidateToPlace, readLink, readScreenshots, xhsErrorKey, type XhsCandidate, type XhsResult, type XhsState } from '../lib/xhs';
import { apiErrorFrom, describeApiError } from '../lib/apiError';
import { shareItinerary } from '../supabase';
import { authHeaders, useAuth } from '../lib/auth';
import { hydrateIfNeeded, loadCloudTrip, localTrips, localTripsNotInAccount, moveLocalTripsToAccount, saveLocalTrip, upsertCloudTrip, withTripKey } from '../lib/trips';
import { track } from '../lib/productEvents';
import { isReturnVisit } from '../lib/anon';
import RatingBar from './RatingBar';
import { openSignIn } from './AccountMenu';
import {
  loadMemory,
  emptyMemory,
  freeTextAnswers,
  applyExtractedPreferences,
  type ExtractedPreferences,
  recordPlanningSession,
  recordPlaceDeleted,
  buildMemoryPromptContext,
  type TravelMemory,
} from '../lib/memory';
import { persistMemory, resolveMemoryOnLogin, wipeMemory } from '../lib/memoryStore';
import { useLang, useT } from '../i18n';

export const LIBRARY_STORAGE_KEY = 'wayfound.library';

/** Experience library on/off for new plans; on unless this browser turned it off. */
export function loadLibraryOn(): boolean {
  try {
    return window.localStorage.getItem(LIBRARY_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function saveLibraryOn(on: boolean): void {
  try {
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, on ? 'on' : 'off');
  } catch {
    // not fatal
  }
}

/**
 * The plan view: top bar, conversation (left), map + itinerary (middle),
 * agent panel (right, collapsed by default). Columns are flex items with a
 * basis, so at phone width they wrap into one stacked column.
 */
export default function ItineraryApp({ openTripId }: { openTripId?: string } = {}) {
  const t = useT();
  const [lang] = useLang();
  const [stage, setStage] = useState<Stage>('idle');
  const [pendingInput, setPendingInput] = useState<PlanningInput | null>(null);
  const [clarifyQuestions, setClarifyQuestions] = useState<ClarificationQuestion[]>([]);
  const [formOpen, setFormOpen] = useState(true);

  const [itinerary, setItinerary] = useState<Itinerary | null>(null);
  const [activeDay, setActiveDay] = useState(1);
  const [error, setError] = useState('');

  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [memory, setMemory] = useState<TravelMemory>(() => loadMemory());
  const [memoryNotice, setMemoryNotice] = useState<string | null>(null);
  const auth = useAuth();
  const user = auth.user;
  const userId = user?.id ?? null;
  // Latest memory for async steps (extraction finishes after other updates).
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const updateMemory = (next: TravelMemory) => {
    memoryRef.current = next;
    setMemory(next);
    void persistMemory(userId, next);
  };
  // Signed in: the trip is kept in "my trips" as it changes ('saving' / 'saved'); guests keep it in this browser.
  const [cloudState, setCloudState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [movePrompt, setMovePrompt] = useState(0);

  const [panelOpen, setPanelOpen] = useState<boolean>(() => loadPanelOpen());
  const [panelTab, setPanelTab] = useState<AgentPanelTab>('lessons');
  const [lessonFilter, setLessonFilter] = useState<LessonFilter | undefined>(undefined);
  // Experience library on/off for the next plan; sent as `useLibrary`. Remembered per browser.
  const [libraryOn, setLibraryOn] = useState<boolean>(() => loadLibraryOn());

  const [undo, setUndo] = useState<
    | { place: Place; dayNumber: number; period: SlotPeriod; atIndex: number }
    | null
  >(null);
  const [searchTarget, setSearchTarget] = useState<
    { dayNumber: number; period: SlotPeriod } | null
  >(null);

  // Partial replanning (feature C): chat turns, previous versions for undo,
  // and the stops the last edit changed (amber in the list and on the map).
  const [messages, setMessages] = useState<ChatTurn[]>([]);
  const [history, setHistory] = useState<Itinerary[]>([]);
  const [changedPlaceIds, setChangedPlaceIds] = useState<string[]>([]);
  const [editBusy, setEditBusy] = useState(false);
  const [xhs, setXhs] = useState<XhsState | null>(null);
  // Where the card sits in the conversation: after this many turns (it stays there as new turns come in).
  const [xhsAfter, setXhsAfter] = useState(0);
  const itineraryRef = useRef<Itinerary | null>(null);
  // The generation / replan request in flight. Starting a new one aborts it:
  // the server then cancels that run (its pending tool calls are logged as
  // cancelled) and its late answer is never applied over the newer plan.
  const inflightRef = useRef<AbortController | null>(null);
  const startRequest = () => {
    inflightRef.current?.abort();
    const controller = new AbortController();
    inflightRef.current = controller;
    return controller;
  };
  useEffect(() => () => inflightRef.current?.abort(), []);
  itineraryRef.current = itinerary;

  const [exporting, setExporting] = useState(false);
  // While true the itinerary pane renders every day, so the image export and
  // print / PDF cover the whole trip rather than the day tab that is open.
  const [exportAll, setExportAll] = useState(false);

  useEffect(() => {
    const before = () => flushSync(() => setExportAll(true));
    const after = () => setExportAll(false);
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', after);
    return () => {
      window.removeEventListener('beforeprint', before);
      window.removeEventListener('afterprint', after);
    };
  }, []);
  const [sharing, setSharing] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const itineraryPaneRef = useRef<HTMLDivElement>(null);

  // Opening: a trip from "my trips" (#/trip/<id>), else the last trip kept in this browser (a refresh keeps it).
  useEffect(() => {
    if (isReturnVisit()) track('return_visit');
    let alive = true;
    (async () => {
      try {
        const kept = openTripId ? await loadCloudTrip(openTripId) : localTrips()[0]?.itinerary;
        if (!kept || !alive) return;
        const it = withTripKey(await hydrateIfNeeded(kept));
        if (!alive) return;
        sanitiseItinerary(it);
        lastSavedRef.current = JSON.stringify({ ...it, id: undefined });
        setItinerary(it);
        setActiveDay(it.days[0]?.dayNumber ?? 1);
        setStage('ready');
        setFormOpen(false);
      } catch (err: any) {
        if (alive) setError(err?.code === 'google_unavailable' ? t('account.errors.googleLater') : t('account.errors.openFailed'));
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTripId]);

  // Keep the trip: this browser always (last 5); the account too when signed in, a moment after the last change.
  const lastSavedRef = useRef('');
  useEffect(() => {
    if (!itinerary?.tripKey) return;
    saveLocalTrip(itinerary);
    if (!userId) return;
    const snapshot = JSON.stringify({ ...itinerary, id: undefined });
    if (snapshot === lastSavedRef.current && itinerary.id) return;
    const timer = setTimeout(async () => {
      setCloudState('saving');
      try {
        const id = await upsertCloudTrip(itinerary, userId);
        lastSavedRef.current = snapshot;
        if (!itinerary.id) setItinerary(prev => (prev && prev.tripKey === itinerary.tripKey ? { ...prev, id } : prev));
        setCloudState('saved');
      } catch (err) {
        console.error('[trips] save to account failed', err);
        setCloudState('failed');
      }
    }, 1200);
    return () => clearTimeout(timer);
  }, [itinerary, userId]);

  // On sign-in: offer to move the trips kept in this browser into the account (once per account per tab).
  useEffect(() => {
    if (!userId) return;
    const flag = `wayfound.moveAsked.${userId}`;
    try {
      if (window.sessionStorage.getItem(flag)) return;
      window.sessionStorage.setItem(flag, '1');
    } catch {
      // ask anyway
    }
    const n = localTripsNotInAccount().filter(t => t.tripKey !== itineraryRef.current?.tripKey).length;
    if (n > 0) setMovePrompt(n);
  }, [userId]);

  // Memory follows the session: the account row when signed in (guest memory
  // migrates on the account's first login), localStorage otherwise.
  useEffect(() => {
    let cancelled = false;
    if (!userId) {
      setMemory(loadMemory());
      return;
    }
    resolveMemoryOnLogin(userId, loadMemory())
      .then(({ memory: next, migrated }) => {
        if (cancelled) return;
        memoryRef.current = next;
        setMemory(next);
        if (migrated) setMemoryNotice(t('panel.preferences.migrated'));
      })
      .catch(err => console.error('[memory] load for account failed', err));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const toggleLibrary = () => {
    setLibraryOn(on => {
      saveLibraryOn(!on);
      return !on;
    });
  };

  const showUsedLessons = () => {
    setPanelTab('lessons');
    setLessonFilter('used');
    if (!panelOpen) {
      savePanelOpen(true);
      setPanelOpen(true);
    }
  };

  const togglePanel = () => {
    setPanelOpen(open => {
      savePanelOpen(!open);
      return !open;
    });
  };

  const runGeneration = async (input: PlanningInput) => {
    const request = startRequest();
    setEditBusy(false); // a replan this supersedes no longer clears it itself
    setStage('generating');
    setError('');
    setCloudState('idle');
    setItinerary(null);
    track('generate_start');
    setSelectedPlaceId(null);

    try {
      const days = diffDays(input.startDate, input.endDate);
      const memoryContext = buildMemoryPromptContext(memory, input.destination);
      const res = await fetch(`${process.env.API_BASE_URL}/api/generate-itinerary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
        signal: request.signal,
        body: JSON.stringify({
          destination: input.destination,
          days,
          people: input.people,
          preferences: input.vibes,
          groupType: input.groupType,
          budget: input.budget,
          specialNeeds: input.specialNeeds,
          startDate: input.startDate,
          endDate: input.endDate,
          clarifications: input.clarifications,
          memoryContext: memoryContext || undefined,
          language: lang,
          useLibrary: libraryOn,
          ...(input.logistics ? { logistics: input.logistics } : {}),
          ...(input.userCandidates?.length ? { userCandidates: input.userCandidates } : {}),
        }),
      });

      const data = await res.json().catch(() => null);
      if (request.signal.aborted) return;
      if (!res.ok) throw apiErrorFrom(res, data, t('actions.generateFailed'));

      const it = withTripKey(data as Itinerary);
      ensurePlaceIds(it);
      sanitiseItinerary(it);
      setItinerary(it);
      track('generate_done');
      setMessages([]);
      setHistory([]);
      setChangedPlaceIds([]);
      setActiveDay(it.days[0]?.dayNumber ?? 1);
      setStage('ready');
      setFormOpen(false);

      const updatedMemory = recordPlanningSession(memoryRef.current, input);
      updateMemory(updatedMemory);
      void extractFromSession(input);
    } catch (err: any) {
      if (request.signal.aborted) return;
      track('generate_failed');
      setError(describeApiError(err, t));
      setStage('idle');
    }
  };

  // Extraction step (feature A): only the free text the user typed goes to
  // the server, and only quoted statements come back (server/preferences.ts).
  const extractFromSession = async (input: PlanningInput) => {
    const texts = freeTextAnswers(input);
    if (texts.length === 0) return;
    setMemoryNotice(t('panel.preferences.extracting'));
    try {
      const res = await fetch(`${process.env.API_BASE_URL}/api/extract-preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts, language: lang }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { preferences: ExtractedPreferences; items: unknown[] };
      if (data.items.length > 0) {
        updateMemory(applyExtractedPreferences(memoryRef.current, data.preferences, texts));
        setMemoryNotice(t('panel.preferences.extracted', { count: data.items.length }));
      } else {
        setMemoryNotice(null);
      }
    } catch (err) {
      console.error('[memory] extraction failed; the typed text stays as a note', err);
      setMemoryNotice(null);
    }
  };

  // ---- Partial replanning (feature C) ----
  const say = (text: string, kind?: ChatTurn['kind']) => setMessages(prev => [...prev, newTurn('assistant', text, kind)]);
  const periodName = (p: SlotPeriod) => t(`period.${p}`);

  const runReplan = async (plan: EditPlan) => {
    const current = itineraryRef.current;
    if (!current) return;
    const request = startRequest();
    setEditBusy(true);
    try {
      const res = await fetch(`${process.env.API_BASE_URL}/api/replan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
        signal: request.signal,
        body: JSON.stringify({
          itinerary: current,
          plan,
          language: lang,
          avoid: memoryRef.current.avoid,
          budgetCap: pendingInput?.budget.max,
          people: pendingInput?.people,
          preferences: pendingInput?.vibes,
          specialNeeds: pendingInput?.specialNeeds,
        }),
      });
      const data = (await res.json().catch(() => null)) as ReplanResponse & { error?: string };
      if (request.signal.aborted) return;
      if (!res.ok) throw apiErrorFrom(res, data, `HTTP ${res.status}`);
      if (data.ok === true) {
        ensurePlaceIds(data.itinerary);
        sanitiseItinerary(data.itinerary);
        setHistory(h => pushHistory(h, current));
        setItinerary({ ...data.itinerary, id: current.id, tripKey: current.tripKey });
        track('edit');
        setChangedPlaceIds(data.changedPlaceIds);
        setSelectedPlaceId(data.changedPlaceIds[0] ?? null);
        const day = firstTargetDay(plan);
        if (day) setActiveDay(day);
        if (plan.intent === 'remove') say(t('conversation.editRemoved', { count: data.removedPlaceIds.length }), 'done');
        else say(t('conversation.editDone', { count: data.changedPlaceIds.length, day: day ?? '' }), 'done');
      } else if (data.reason === 'locked') {
        say(t('conversation.editLocked', { names: namesOfSlots(current, data.lockedSlotIds).join(', ') }), 'error');
      } else if (data.reason === 'invalid') {
        say(t('conversation.editInvalid', { issues: data.issues.join(' ') }), 'error');
      } else {
        say(t('conversation.editFailed', { error: data.message }), 'error');
      }
    } catch (err: any) {
      if (request.signal.aborted) return;
      say(t('conversation.editFailed', { error: describeApiError(err, t) }), 'error');
    } finally {
      if (inflightRef.current === request) setEditBusy(false);
    }
  };

  const handleSendMessage = async (text: string) => {
    const current = itineraryRef.current;
    if (!current) return;
    setMessages(prev => [...prev, newTurn('user', text)]);
    setEditBusy(true);
    let plan: EditPlan;
    try {
      const res = await fetch(`${process.env.API_BASE_URL}/api/parse-edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itinerary: current, message: text, language: lang, activeDay }),
      });
      const data = (await res.json().catch(() => null)) as { plan?: EditPlan; error?: string } | null;
      if (!res.ok || !data?.plan) throw apiErrorFrom(res, data, `HTTP ${res.status}`);
      plan = data.plan;
    } catch (err: any) {
      setEditBusy(false);
      say(t('conversation.editFailed', { error: describeApiError(err, t) }), 'error');
      return;
    }
    if (plan.intent === 'unclear') {
      setEditBusy(false);
      say(plan.question || t('conversation.editUnclear'), 'question');
      return;
    }
    const targets = plan.targetSlots
      .map(x => (x.slotId ? t('conversation.targetStop', { day: x.dayNumber, period: periodName(x.period) }) : t('conversation.targetPeriod', { day: x.dayNumber, period: periodName(x.period) })))
      .join(', ');
    say(t('conversation.replanning', { targets }), 'status');
    await runReplan(plan);
  };

  const handleReplace = (place: Place, dayNumber: number, period: SlotPeriod) => {
    const instruction = t('conversation.replaceRequest', { name: place.name });
    setMessages(prev => [...prev, newTurn('user', instruction)]);
    void runReplan(replacePlan(place, dayNumber, period, instruction));
  };

  const handleToggleLock = (placeId: string) => {
    setItinerary(it => (it ? toggleLock(it, placeId) : it));
  };

  const handleUndoEdit = () => {
    setHistory(h => {
      const prev = h[h.length - 1];
      if (prev) {
        setItinerary(prev);
        setChangedPlaceIds([]);
        setSelectedPlaceId(null);
      }
      return h.slice(0, -1);
    });
  };

  // ---- Xiaohongshu screenshots and links on an existing trip (plan Sprint 5; the camera button) ----
  const readXhs = async (source: 'screenshot' | 'link', work: () => Promise<XhsResult>, count?: number) => {
    setXhs({ status: 'reading', source, count });
    try {
      setXhs({ status: 'ready', source, result: await work() });
    } catch (err) {
      const key = xhsErrorKey(err);
      setXhs({ status: 'failed', source, error: key ? t(key) : describeApiError(err, t) });
    }
  };
  const handleXhsFiles = (files: File[]) => {
    const current = itineraryRef.current;
    if (!current || files.length === 0) return;
    setMessages(prev => {
      const next = [...prev, newTurn('user', t('xhs.sentScreenshots', { count: files.length }))];
      setXhsAfter(next.length);
      return next;
    });
    void readXhs('screenshot', () => readScreenshots(files, current.destination, current.mapProvider), files.length);
  };
  const handleXhsLink = (url: string) => {
    const current = itineraryRef.current;
    if (!current) return;
    setMessages(prev => {
      const next = [...prev, newTurn('user', url)];
      setXhsAfter(next.length);
      return next;
    });
    void readXhs('link', () => readLink(url, current.destination, current.mapProvider));
  };

  /** Adds a verified place to a day (positions from the search), then re-packs times like any edit. */
  const handleXhsAdd = async (candidate: XhsCandidate, dayNumber: number, period: SlotPeriod) => {
    const current = itineraryRef.current;
    if (!current || !candidate.poi) return;
    const place = candidateToPlace(candidate);
    const inserted = insertPlace(current, place, dayNumber, period);
    setEditBusy(true);
    try {
      const res = await fetch(`${process.env.API_BASE_URL}/api/restructure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itinerary: inserted }),
      });
      const next = (res.ok ? await res.json() : inserted) as Itinerary;
      setHistory(h => pushHistory(h, current));
      setItinerary(next);
      setChangedPlaceIds([place.id]);
      setSelectedPlaceId(place.id);
      setActiveDay(dayNumber);
      say(t('photo.added', { name: candidate.name, day: dayNumber, period: t(`period.${period}`) }), 'done');
      // Take the added one off the list; the rest stay available.
      setXhs(prev => (prev?.status === 'ready' ? { ...prev, result: { ...prev.result, verified: prev.result.verified.filter(c => c.key !== candidate.key) }, added: (prev.added ?? 0) + 1 } : prev));
    } finally {
      setEditBusy(false);
    }
  };

  const handleFormSubmit = async (input: PlanningInput) => {
    setPendingInput(input);
    setStage('clarifying');
    setClarifyQuestions([]);
    setFormOpen(false);

    try {
      const res = await fetch(`${process.env.API_BASE_URL}/api/clarify-input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
      });
      const data = await res.json();
      const questions: ClarificationQuestion[] = data.questions ?? [];

      if (questions.length === 0) {
        await runGeneration(input);
      } else {
        setClarifyQuestions(questions);
      }
    } catch {
      await runGeneration(input);
    }
  };

  const handleClarifyResolve = async (answers: Record<string, string>, skipped: boolean) => {
    if (!pendingInput) return;
    const merged: PlanningInput = skipped
      ? pendingInput
      : { ...pendingInput, clarifications: { ...(pendingInput.clarifications ?? {}), ...answers } };
    setClarifyQuestions([]);
    setPendingInput(merged);
    await runGeneration(merged);
  };

  const handleRequestDelete = (place: Place, dayNumber: number, period: SlotPeriod, atIndex: number) => {
    setUndo({ place, dayNumber, period, atIndex });
    updateMemory(recordPlaceDeleted(memoryRef.current, place.type));
  };

  const handleClearMemory = () => {
    void wipeMemory(userId);
    memoryRef.current = emptyMemory();
    setMemory(emptyMemory());
    setMemoryNotice(null);
  };

  const handleExportPng = async () => {
    if (!itinerary) return;
    if (!itineraryPaneRef.current) {
      setError(t('actions.exportNotMounted'));
      console.error('[export] itineraryPaneRef.current is null');
      return;
    }
    setExporting(true);
    setError('');
    flushSync(() => {
      setMenuOpen(false);
      setExportAll(true);
    });
    try {
      if (!itineraryPaneRef.current) throw new Error(t('actions.exportNotMounted'));
      await downloadAsPng(itineraryPaneRef.current, itinerary.title);
      track('export');
    } catch (e: any) {
      setError(e.message ?? t('actions.exportFailed'));
      console.error('[export] PNG failed:', e);
    } finally {
      setExportAll(false);
      setExporting(false);
    }
  };

  const handleExportPdf = () => {
    if (!itinerary) return;
    flushSync(() => setMenuOpen(false));
    track('export');
    window.print();
  };

  const handleShare = async () => {
    if (!itinerary) return;
    setSharing(true);
    setShareUrl(null);
    try {
      const id = await shareItinerary(itinerary);
      if (!id) throw new Error(t('actions.shareFailed'));
      const url = `${window.location.origin}${window.location.pathname}#/share/${id}`;
      setShareUrl(url);
      track('share');
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        // clipboard may be denied; URL is still rendered for the user to copy.
      }
      setTimeout(() => setShareUrl(null), 8000);
    } catch (e: any) {
      setError(e.message ?? t('actions.shareFailed'));
    } finally {
      setSharing(false);
    }
  };

  const onSelectPlace = useCallback((id: string) => setSelectedPlaceId(id), []);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);

  const menuItem = 'flex items-center gap-2.5 w-full min-h-[40px] px-3 text-left text-sm hover:bg-bg-base disabled:opacity-50 rounded-lg';
  const moreMenu = itinerary ? (
    <div className="relative print:hidden">
      <button
        ref={moreButtonRef}
        type="button"
        aria-label={t('itinerary.more')}
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen(v => !v)}
        data-testid="more-menu"
        className="w-9 h-9 rounded-lg border border-border-strong bg-surface flex items-center justify-center hover:bg-bg-base"
      >
        <MoreHorizontal size={16} />
      </button>
      {/* Floats above the page: inside the scrolling plan column it was cut off at the column edge. */}
      <FloatingMenu anchorRef={moreButtonRef} open={menuOpen} onClose={closeMenu} width={240} className="p-1.5" testId="more-menu-list">
        <div className="flex flex-col" onClick={() => setMenuOpen(false)}>
          {user ? (
            <a href="#/trips" className={`${menuItem} no-underline !text-text-main`} data-testid="save-btn">
              {cloudState === 'saving' ? <Loader2 size={16} className="animate-spin" /> : <Cloud size={16} />}
              {cloudState === 'failed' ? t('account.saveFailed') : cloudState === 'saving' ? t('account.saving') : t('account.inMyTrips')}
            </a>
          ) : auth.available ? (
            <button type="button" onClick={openSignIn} className={menuItem} data-testid="save-btn">
              <Cloud size={16} /> {t('account.signInToKeep')}
            </button>
          ) : null}
          <button type="button" onClick={handleExportPng} disabled={exporting} className={menuItem} data-testid="export-png-btn">
            {exporting ? <Loader2 size={16} className="animate-spin" /> : <FileImage size={16} />}
            {t('actions.exportImage')}
          </button>
          <button type="button" onClick={handleExportPdf} disabled={exporting} className={menuItem} data-testid="export-pdf-btn">
            <Download size={16} />
            {t('actions.exportPdf')}
          </button>
          <button type="button" onClick={handleShare} disabled={sharing} className={menuItem} data-testid="share-btn">
            {sharing ? <Loader2 size={16} className="animate-spin" /> : <Share2 size={16} />}
            {shareUrl ? t('actions.shareCopied') : t('actions.share')}
          </button>
        </div>
      </FloatingMenu>
    </div>
  ) : null;

  return (
    // Layout (plan items 47, 49): from lg up the page is one screen tall and each column scrolls on
    // its own (chat on the left with the input pinned, map + plan on the right); below lg the whole
    // page scrolls and the input is pinned to the bottom of the screen. Print / export lift every limit.
    <div className="min-h-screen flex flex-col bg-bg-base lg:h-screen lg:overflow-hidden print:h-auto print:overflow-visible" data-testid="app-root">
      <TopBar
        itinerary={itinerary}
        libraryOn={libraryOn}
        onToggleLibrary={toggleLibrary}
        panelOpen={panelOpen}
        onTogglePanel={togglePanel}
      />

      {movePrompt > 0 && userId && (
        <div className="flex flex-wrap items-center gap-2 px-4 md:px-6 py-2.5 bg-accent-tint border-b border-accent-line text-[13px]" data-testid="move-trips-prompt">
          <span>{t('account.moveTrips', { count: movePrompt })}</span>
          <button
            type="button"
            className="min-h-[32px] px-3 rounded-lg bg-text-main text-white"
            data-testid="move-trips-yes"
            onClick={() => {
              setMovePrompt(0);
              void moveLocalTripsToAccount(userId).catch(err => console.error('[trips] move failed', err));
            }}
          >
            {t('account.moveYes')}
          </button>
          <button type="button" className="min-h-[32px] px-3 rounded-lg border border-border-strong" onClick={() => setMovePrompt(0)} data-testid="move-trips-no">
            {t('account.moveNo')}
          </button>
        </div>
      )}

      <main
        className="w-full max-w-[1440px] mx-auto p-4 pb-28 md:p-6 md:pb-28 flex flex-wrap gap-4 items-stretch lg:pb-6 lg:flex-nowrap lg:flex-1 lg:min-h-0 print:block print:p-0"
        data-testid="app-shell"
      >
        <ConversationPane
          stage={stage}
          input={pendingInput}
          itinerary={itinerary}
          error={error}
          clarifyQuestions={clarifyQuestions}
          onClarifyResolve={handleClarifyResolve}
          onSubmit={handleFormSubmit}
          memory={memory}
          formOpen={formOpen}
          onToggleForm={() => setFormOpen(v => !v)}
          messages={messages}
          xhsAfter={xhsAfter}
          onSendMessage={handleSendMessage}
          editBusy={editBusy}
          xhs={xhs}
          onXhsFiles={handleXhsFiles}
          onXhsLink={handleXhsLink}
          onXhsAdd={handleXhsAdd}
          onXhsDismiss={() => setXhs(null)}
          activeDay={activeDay}
        />

        <div
          className="[flex:2.6_1_520px] min-w-0 flex flex-col gap-4 lg:h-full lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain lg:pr-1 print:block print:h-auto print:overflow-visible"
          data-testid="plan-column"
        >
          <section aria-label={t('map.title')} className="bg-surface border border-border rounded-[14px] p-3 flex flex-col gap-2.5 print:hidden">
            <div className="relative h-[280px] md:h-[320px] rounded-[10px] overflow-hidden bg-[#E7ECE8]" data-testid="map-container">
              <MapPane itinerary={itinerary} activeDay={activeDay} selectedPlaceId={selectedPlaceId} onSelectPlace={onSelectPlace} changedPlaceIds={changedPlaceIds} />
              {!itinerary && (
                <div className="absolute inset-0 flex items-center justify-center text-text-muted text-[13px] pointer-events-none">
                  {t('map.empty')}
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-3 text-[12px] text-text-muted">
              {/* Under the map, not on it: Google's logo sits on the map's bottom edge and must stay visible. */}
              <span data-testid="map-provider-note">{t(mapProviderNoteKey(itinerary))}</span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-text-main" />
                {t('map.legendUnchanged')}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-accent" />
                {t('map.legendSelected')}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-updated" />
                {t('map.legendChanged')}
              </span>
            </div>
          </section>

          <section aria-label={t('itinerary.title')} className="bg-surface border border-border rounded-[14px] p-4 md:p-[18px] flex-1">
            {itinerary ? (
              <ItineraryPane
                itinerary={itinerary}
                activeDay={activeDay}
                onChangeDay={day => {
                  setActiveDay(day);
                  setSelectedPlaceId(null);
                }}
                selectedPlaceId={selectedPlaceId}
                onSelectPlace={onSelectPlace}
                onUpdateItinerary={setItinerary}
                onRequestDelete={handleRequestDelete}
                onAddPlaceToSlot={(dayNumber, period) => setSearchTarget({ dayNumber, period })}
                rootRef={itineraryPaneRef}
                budgetCap={pendingInput?.budget.max}
                headerActions={moreMenu}
                allDays={exportAll}
                onShowLessons={showUsedLessons}
                changedPlaceIds={changedPlaceIds}
                onToggleLock={handleToggleLock}
                onReplace={handleReplace}
                onUndoEdit={handleUndoEdit}
                canUndoEdit={history.length > 0}
                editBusy={editBusy}
              />
            ) : (
              <div className="min-h-[240px] h-full flex flex-col items-center justify-center text-center" data-testid="itinerary-empty">
                <p className="m-0 font-display text-xl font-semibold">{t('itinerary.empty')}</p>
                <p className="m-0 mt-1 text-[13px] text-text-muted">{t('itinerary.emptyHint')}</p>
              </div>
            )}
            {itinerary && <RatingBar itinerary={itinerary} />}
            {shareUrl && (
              <p className="mt-3 text-[11px] text-text-muted break-all" data-testid="share-url-display">
                {shareUrl}
              </p>
            )}
          </section>
        </div>

        {panelOpen && (
          <AgentPanel
            onClose={togglePanel}
            memory={memory}
            onClearMemory={handleClearMemory}
            requestId={itinerary?.requestId}
            usedLessonIds={itinerary?.usedLessonIds}
            tab={panelTab}
            onTabChange={next => {
              setPanelTab(next);
              if (next !== 'lessons') setLessonFilter(undefined);
            }}
            lessonFilter={lessonFilter}
            onUpdateMemory={updateMemory}
            userEmail={user?.email ?? null}
            memoryNotice={memoryNotice}
          />
        )}
      </main>

      {undo && itinerary && (
        <UndoSnack
          message={t('undo.deleted', { name: undo.place.name })}
          onUndo={() => {
            const restored = insertPlace(itinerary, undo.place, undo.dayNumber, undo.period, undo.atIndex);
            setItinerary(restored);
            setUndo(null);
          }}
          onDismiss={() => setUndo(null)}
        />
      )}

      {searchTarget && itinerary && (
        <PlaceSearchModal
          destination={itinerary.destination}
          mapProvider={itinerary.mapProvider}
          initialDayNumber={searchTarget.dayNumber}
          initialPeriod={searchTarget.period}
          availableDays={itinerary.days.map(d => d.dayNumber)}
          onClose={() => setSearchTarget(null)}
          onAdd={(place, dayNumber, period) => {
            setItinerary(insertPlace(itinerary, place, dayNumber, period));
          }}
        />
      )}
    </div>
  );
}

function ensurePlaceIds(it: Itinerary) {
  it.days?.forEach(day => {
    day.slots?.forEach(slot => {
      slot.places?.forEach(place => {
        if (!place.id) place.id = Math.random().toString(36).slice(2, 10);
      });
    });
  });
}

/**
 * Defensive normalisation of agent output before it hits the renderer.
 * The model occasionally:
 *   - omits required arrays (slots / places)
 *   - emits unrecognised slot periods (e.g. "night", "lunch")
 *   - drops coordinates on a place
 * Without this, missing arrays crash itineraryOps' .map calls and blank
 * the page.
 */
function sanitiseItinerary(it: Itinerary) {
  if (!Array.isArray(it.days)) it.days = [];
  it.days.forEach((day, idx) => {
    if (typeof day.dayNumber !== 'number') day.dayNumber = idx + 1;
    if (!Array.isArray(day.slots)) day.slots = [];

    day.slots = day.slots
      .map(slot => {
        const period = normalisePeriod((slot as any)?.period);
        return {
          period,
          places: Array.isArray(slot?.places)
            ? slot.places.filter(p => p && p.id && p.name).map(p => ({
                ...p,
                coordinates:
                  p.coordinates && typeof p.coordinates.lat === 'number' && typeof p.coordinates.lng === 'number'
                    ? p.coordinates
                    : { lat: 0, lng: 0 },
                duration: typeof p.duration === 'number' ? p.duration : 60,
                estimatedCost: typeof p.estimatedCost === 'number' ? p.estimatedCost : 0,
                type: (p.type ?? 'attraction') as Itinerary['days'][number]['slots'][number]['places'][number]['type'],
              }))
            : [],
        };
      })
      .filter(s => s.period !== null) as Itinerary['days'][number]['slots'];
  });
}

function normalisePeriod(raw: unknown): 'morning' | 'afternoon' | 'evening' | null {
  if (raw === 'morning' || raw === 'afternoon' || raw === 'evening') return raw;
  const s = String(raw ?? '').toLowerCase();
  if (s.includes('morn') || s.includes('上午') || s.includes('早')) return 'morning';
  if (s.includes('after') || s.includes('下午') || s.includes('lunch') || s.includes('午')) return 'afternoon';
  if (s.includes('even') || s.includes('night') || s.includes('晚') || s.includes('dinner') || s.includes('夜')) return 'evening';
  return 'afternoon';
}

/** Which map service the shown trip uses, for the note under the map. */
function mapProviderNoteKey(itinerary: Itinerary | null): string {
  const p = itinerary?.mapProvider;
  if (p === 'google') return 'map.providerGoogle';
  if (p === 'amap') return 'map.providerAmap';
  if (p === 'free') return 'map.providerFree';
  return 'map.tiles';
}

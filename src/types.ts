// ============================================================
// Wayfound — core data model
// Aligned with PRD §3.2 (Itinerary structure) and §5.3 (Data model)
// ============================================================

// -------- Planning input (form state) -- PRD §3.1 -----------

export type GroupType = 'family' | 'couple' | 'friends' | 'solo';

export type Vibe =
  | 'nature'
  | 'culture'
  | 'food'
  | 'shopping'
  | 'leisure'
  | 'adventure';

export type SpecialNeed =
  | 'accessibility'
  | 'vegetarian'
  | 'baby'           // traveling with a baby
  | 'pet';            // pet friendly

export interface BudgetRange {
  /** lower bound, RMB per person per day */
  min: number;
  /** upper bound, RMB per person per day */
  max: number;
}

export interface PlanningInput {
  destination: string;
  /** ISO date string, YYYY-MM-DD */
  startDate: string;
  /** ISO date string, YYYY-MM-DD */
  endDate: string;
  people: number;
  groupType: GroupType;
  vibes: Vibe[];
  budget: BudgetRange;
  specialNeeds: SpecialNeed[];
  /** Optional clarifications from AI follow-up Q&A */
  clarifications?: Record<string, string>;
  /** Flights / trains and the hotel (plan items 10–12); optional, kept with this trip only, never in memory. */
  logistics?: TripLogistics;
  /** Places the user kept from Xiaohongshu screenshots / links, verified by search (plan Sprint 5). */
  userCandidates?: UserCandidate[];
}

export interface UserCandidate {
  name: string;
  poiId: string;
  lat: number;
  lng: number;
  type?: string;
  hints: string[];
  source: 'screenshot' | 'link';
  mentions?: number;
}

/** One end of the trip: how and when the traveller arrives or leaves (local time at the destination). */
export interface TripLeg {
  mode: 'flight' | 'train' | 'other';
  /** "HH:MM", local time at the destination. */
  time: string;
  /** Airport / station, as typed. */
  place?: string;
  /** Flights: international (longer immigration and airport buffer) or domestic. */
  international?: boolean;
  flightNumber?: string;
}

export interface TripLogistics {
  /** booked: times below; not_booked: help find a flight (item 12); no_flight: train or car. */
  transportStatus?: 'booked' | 'not_booked' | 'no_flight';
  arrival?: TripLeg;
  departure?: TripLeg;
  /** Departure city for the flight search when nothing is booked (item 12). */
  origin?: string;
  lodgingStatus?: 'booked' | 'not_booked';
  lodging?: {
    name: string;
    address?: string;
    coordinates?: PlaceCoordinates;
    /** "HH:MM", default 15:00 / 12:00. */
    checkIn: string;
    checkOut: string;
  };
}

/** The usable part of a day for planning, minutes after midnight (server/logistics.ts). */
export interface DayWindow {
  start: number;
  end: number;
  /** full: normal day; light: light stops near the hotel before check-in; dinner: only dinner near the hotel; none: no stops. */
  mode: 'full' | 'light' | 'dinner' | 'none';
  /** Minutes after midnight until which the day is "light" (check-in time). */
  lightUntil?: number;
}

// -------- AI clarification questions -- PRD §3.1 ------------

export type ClarificationId = 'primaryVibe' | 'kidsOnBoard' | 'budgetLean' | 'multiCity' | 'destinationFocus';

export interface ClarificationQuestion {
  /** unique id used as the key in PlanningInput.clarifications; also the locale key `clarify.<id>.question` */
  id: ClarificationId;
  /** values interpolated into the question text, e.g. the budget bounds */
  params?: Record<string, string | number>;
  /**
   * quick-pick answer keys (`clarify.<id>.options.<key>`, or vibe keys for
   * primaryVibe); the user can also type a free-form reply. The rendered
   * text, not the key, is what gets stored as the answer.
   */
  options?: string[];
}

/** UI language; also sent with a generation request so the agent writes its prose in it. */
export type UiLanguage = 'en' | 'zh';

// -------- Itinerary tree -- PRD §3.2 / §5.3 -----------------

export type SlotPeriod = 'morning' | 'afternoon' | 'evening';

export type PlaceType = 'attraction' | 'restaurant' | 'hotel' | 'shopping' | 'cafe' | 'nightlife' | 'leisure';

export interface PlaceCoordinates {
  lat: number;
  lng: number;
}

export interface Place {
  id: string;
  name: string;
  type: PlaceType;
  coordinates: PlaceCoordinates;
  /** Shown only with `ratingSource`: the map service that returned it (never a model-written number). */
  rating?: number;
  ratingSource?: 'amap' | 'google' | 'free';
  /** RMB per person */
  estimatedCost: number;
  /** suggested stay, minutes */
  duration: number;
  imageUrl?: string;
  /** AI's reason for picking this place */
  aiNote?: string;
  /** Dianping / Google Maps / official site link */
  externalUrl?: string;
  /** Used to look up the place via Amap PlaceSearch (especially for AI-generated entries) */
  searchQuery?: string;
  /** Set by the agent when the place matched no map-search result, even after a re-search: treat coordinates as approximate. */
  unverified?: boolean;
  // ---- v2 structured fields (server/structure.ts), all estimates except slotId / poiId / locked ----
  /** Stable id of the time slot this place occupies; survives edits and replanning. */
  slotId?: string;
  /** Estimated start, HH:MM, packed from the period window and durations. Shown as approximate. */
  start?: string;
  /** Estimated end, HH:MM. Shown as approximate. */
  end?: string;
  /** Provider POI id when the place matched a search result of the run that produced it. */
  poiId?: string;
  /** The user asked to keep this stop; partial replanning refuses targets that include it. */
  locked?: boolean;
  /** Estimated travel from the previous stop of the same day; absent on the first stop. */
  travelFromPrev?: TravelEstimate;
  /** Opening hours as the map provider gave them (OSM syntax or Amap's text), when it gave any (plan item 16). */
  openingHours?: string;
  /** The provider says a booking is required / recommended (shown as a tag on the card). */
  reservation?: 'required' | 'recommended';
  /** Opening-hours check on the planned day and time (server/planCheck.ts): closed that day, or the visit runs outside the hours. */
  hoursWarning?: 'closed' | 'outside_hours';
  /** Where the user got this stop from (plan Sprint 5): their screenshots or a Xiaohongshu link. */
  fromUser?: 'screenshot' | 'link';
}

/** Straight-line estimate between consecutive stops; never a routed, exact figure. */
export interface TravelEstimate {
  mode: 'walk' | 'transit' | 'drive';
  minutes: number;
  distanceM: number;
  estimated: true;
}

export interface TimeSlot {
  period: SlotPeriod;
  places: Place[];
}

export interface Day {
  dayNumber: number;
  /** aesthetic theme, e.g. "Old Town Wandering" */
  theme?: string;
  slots: TimeSlot[];
}

export interface Itinerary {
  /** Row id in "my trips" (itineraries table) once saved to the account. */
  id?: string;
  /** Stable id of this trip in this browser and in ratings (plan items 15, 39); set when first kept. */
  tripKey?: string;
  userId?: string;
  title: string;
  summary?: string;
  /** Hotel not booked yet: one sentence on which area to stay in (shown above the plan, never a stop). */
  stayArea?: string;
  destination: string;
  startDate: string;
  endDate: string;
  days: Day[];
  /**
   * The map provider of this trip (server/maps): decided by the server
   * before generation, never changed afterwards. Search, routes, the base map
   * and edits all use it. Absent on trips saved before it existed (the
   * destination then decides, as before).
   */
  mapProvider?: 'amap' | 'google' | 'free';
  /** Flights / trains and hotel this trip was planned around (never shared, see src/lib/shareable.ts). */
  logistics?: TripLogistics;
  /** Usable time per day number from the logistics (first / last day); the browser re-packs times within them. */
  dayWindows?: Record<number, DayWindow>;
  /** true: no flight or hotel was given and day 1 starts 10:00, the last day ends 18:00 (shown as a note). */
  defaultTimes?: boolean;
  /**
   * "ids-only": a stored Google trip whose stops keep only Google place ids
   * (Google terms); the server fills names and coordinates back in when it
   * is opened (src/lib/shareable.ts, server/shares.ts).
   */
  googleContent?: 'ids-only';
  createdAt?: string;
  updatedAt?: string;
  /**
   * Human-readable attribution strings for any third-party content used
   * while generating this itinerary — currently only ever
   * "Destination context from Wikivoyage, CC BY-SA 4.0" when the agent's
   * get_destination_context tool was actually called. Computed server-side
   * (server.ts, from the generation's tool-call trace) so the UI doesn't
   * need to know licensing details — see src/components/ItineraryPane.tsx
   * for where this renders.
   */
  sourceAttributions?: string[];
  /**
   * The generation request's id, for fetching its reasoning/tool-call
   * trace from GET /api/trace/:requestId — see
   * src/components/TraceViewer.tsx. Always present on a freshly-generated
   * itinerary; absent on one loaded from a saved/shared record (traces
   * aren't persisted alongside saved itineraries, only ever written
   * per-request server-side).
   */
  requestId?: string;
  /**
   * True when this run's place searches mostly/entirely failed to find
   * anything real (see server/tools/attributions.ts's
   * computeGroundingWarning) — a meaningful share of these places likely
   * came from the model's general knowledge rather than a verified
   * search hit. Renders as a small honesty disclaimer, same spot as
   * sourceAttributions — see src/components/ItineraryPane.tsx. Absent
   * (not just false) when there's nothing to warn about.
   */
  groundingWarning?: boolean;
  /** Bumped by every applied edit or replanning; the client keeps earlier versions for undo. */
  version?: number;
  /**
   * Experience-library lesson ids injected into this plan's prompt (v2
   * Core 2); empty when the library was off. Set by server.ts.
   */
  usedLessonIds?: string[];
  /** Version of the library those lessons came from. */
  libraryVersion?: number;
  /**
   * Names of places that matched no search_places result this run, by the
   * eval's own rule (server/grounding.ts). Duplicates kept, itinerary order.
   */
  ungroundedPlaceNames?: string[];
}

// -------- Map integration helpers ---------------------------

export interface AmapPlaceData {
  id?: string;
  location?: PlaceCoordinates;
  photoUrl?: string;
  rating?: number;
  name?: string;
  address?: string;
}

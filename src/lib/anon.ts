/**
 * Random ids this browser keeps (plan items 18, 39): `raterId` makes "one
 * rating per trip" work without an account; `sessionId` groups product
 * events. Neither is tied to an account or an IP. Without storage they are
 * per page load.
 */
const KEY = 'wayfound.anon';
const LAST_VISIT = 'wayfound.lastVisit';

const random = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

let memo: string | null = null;
export function anonId(): string {
  if (memo) return memo;
  try {
    const stored = window.localStorage.getItem(KEY);
    if (stored && /^[\w-]{8,64}$/.test(stored)) return (memo = stored);
    const next = random();
    window.localStorage.setItem(KEY, next);
    return (memo = next);
  } catch {
    return (memo = random());
  }
}

/** True once per day for a browser that was here on an earlier day ("回访"). */
export function isReturnVisit(today = new Date().toISOString().slice(0, 10)): boolean {
  try {
    const last = window.localStorage.getItem(LAST_VISIT);
    window.localStorage.setItem(LAST_VISIT, today);
    return !!last && last < today;
  } catch {
    return false;
  }
}

export function newTripKey(): string {
  return `t-${random()}`;
}

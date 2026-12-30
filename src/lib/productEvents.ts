/** Product data (plan item 18): event name + this browser's random id; fire and forget. */
import { anonId } from './anon';

export type ProductEvent = 'generate_start' | 'generate_done' | 'generate_failed' | 'edit' | 'export' | 'share' | 'rate' | 'return_visit';

export function track(name: ProductEvent): void {
  try {
    void fetch(`${process.env.API_BASE_URL ?? ''}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, session: anonId() }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // never breaks the page
  }
}

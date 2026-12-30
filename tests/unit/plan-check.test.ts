import { describe, it, expect, vi, beforeEach } from 'vitest';

const searchResults: Record<string, any[]> = {};
vi.mock('../../server/tools', async importOriginal => {
  const real = await importOriginal<typeof import('../../server/tools')>();
  return {
    ...real,
    runTool: async (ctx: any, name: string, args: any) => {
      if (name !== 'search_places') return { error: 'not mocked' };
      const pois = searchResults[args.keywords] ?? [];
      ctx.rememberPois(pois);
      return { count: pois.length, results: pois };
    },
  };
});

import { computeTripWindows } from '../../server/logistics';
import { checkHours, parseHours } from '../../src/lib/openingHours';
import { checkPlan, dayDate } from '../../server/planCheck';
import { generateItinerary } from '../../server/agent';
import { MemorySink, RunRecorder } from '../../server/events';
import { fmtHM } from '../../src/lib/schedule';

beforeEach(() => {
  for (const k of Object.keys(searchResults)) delete searchResults[k];
});

describe('first and last day from flights and hotel (items 10, 11)', () => {
  const hotel = { name: 'Hotel X', checkIn: '15:00', checkOut: '12:00' };
  it('09:00 international landing, check-in 15:00: day 1 from 11:00, light near the hotel until 15:00', () => {
    const w = computeTripWindows({ arrival: { mode: 'flight', time: '09:00', international: true }, lodging: hotel }, 3).windows[1];
    expect([fmtHM(w.start), w.mode, fmtHM(w.lightUntil!)]).toEqual(['10:50', 'light', '15:00']);
  });
  it('20:00 landing: dinner only; 22:30: no stops', () => {
    expect(computeTripWindows({ arrival: { mode: 'flight', time: '20:00', international: false } }, 2).windows[1].mode).toBe('dinner');
    expect(computeTripWindows({ arrival: { mode: 'flight', time: '22:30', international: true } }, 2).windows[1].mode).toBe('none');
  });
  it('14:00 international departure: the last day ends at 10:10 (3 h at the airport, 50 min to get there)', () => {
    const t = computeTripWindows({ departure: { mode: 'flight', time: '14:00', international: true }, lodging: hotel }, 3);
    expect(fmtHM(t.windows[3].end)).toBe('10:10');
    expect(t.promptLines.join(' ')).not.toMatch(/storing the luggage/); // leaving before the 12:00 check-out
    const late = computeTripWindows({ departure: { mode: 'flight', time: '20:00', international: true }, lodging: hotel }, 3);
    expect(late.promptLines.join(' ')).toMatch(/check-out is 12:00, so mention storing the luggage/);
  });
  it('nothing given: day 1 from 10:00, last day until 18:00, marked as defaults', () => {
    const t = computeTripWindows({}, 3);
    expect([fmtHM(t.windows[1].start), fmtHM(t.windows[3].end), t.defaulted]).toEqual(['10:00', '18:00', true]);
  });
});

describe('opening hours (item 16)', () => {
  it('OSM syntax: Tokyo National Museum is closed on Tuesdays', () => {
    const h = 'Mo, We-Th 09:30-17:00; Fr-Su 09:30-20:00';
    expect(checkHours(h.replace(', ', ','), '2027-01-05', 600, 660)).toBe('closed'); // a Tuesday
    expect(checkHours(h.replace(', ', ','), '2027-01-06', 600, 660)).toBe('open');
    expect(checkHours(h.replace(', ', ','), '2027-01-06', 1000, 1100)).toBe('outside_hours');
  });
  it('Amap text: the Palace Museum is closed on Mondays', () => {
    const h = '淡季11月1日至3月31日 周二至周日 08:30-16:30 15:30停止检票，周一全天关闭';
    expect(checkHours(h, '2027-01-04', 600, 700)).toBe('closed'); // Monday
    expect(checkHours(h, '2027-01-05', 600, 700)).toBe('open');
  });
  it('anything not understood is "unknown" (no false alarm)', () => {
    expect(parseHours('PH off; Mo-Fr sunrise-sunset')).toBeNull();
    expect(checkHours(undefined, '2027-01-04', 600, 700)).toBe('unknown');
    expect(checkHours('24/7', undefined, 600, 700)).toBe('unknown');
  });
});

describe('plan rules (item 24)', () => {
  const pois = [{ id: 'm1', name: 'Tokyo National Museum', address: '', location: '139.7765,35.7188', type: 'museum', openingHours: 'Mo,We-Su 09:30-17:00' }];
  const it0 = (places: any[]) => ({ title: 't', destination: 'Tokyo', startDate: '2027-01-05', endDate: '2027-01-06', days: [{ dayNumber: 1, slots: [{ period: 'morning', places }] }] }) as any;
  const stop = (name: string, extra: any = {}) => ({ id: name, name, type: 'attraction', coordinates: { lat: 35.7188, lng: 139.7765 }, estimatedCost: 0, duration: 60, start: '10:00', end: '11:00', ...extra });
  it('a stop no search returned, a closed day and an evening-arrival day are all reported', () => {
    const issues = checkPlan(it0([stop('Tokyo National Museum'), stop('Jingshan Park')]), { pois, startDate: '2027-01-05', windows: { 1: { start: 1200, end: 1320, mode: 'dinner' } } });
    expect(issues.map(i => i.kind).sort()).toEqual(['closed', 'day_window', 'unverified']);
    expect(dayDate('2027-01-05', 2)).toBe('2027-01-06');
  });
  it('the same chain twice is a repeat (branch ignored); the hotel may come back', async () => {
    const { baseName } = await import('../../server/planCheck');
    expect(baseName('方砖厂69号炸酱面(南锣鼓巷店)')).toBe(baseName('方砖厂69号炸酱面（前门店）'));
    const two = { title: 't', destination: '北京', startDate: '', endDate: '', days: [1, 2].map(n => ({ dayNumber: n, slots: [{ period: 'morning', places: [stop(`方砖厂69号炸酱面(店${n})`, { type: 'restaurant' }), stop('Hotel', { type: 'hotel' })] }] })) } as any;
    const issues = checkPlan(two, { pois: [1, 2].map(n => ({ id: `z${n}`, name: `方砖厂69号炸酱面(店${n})`, address: '', location: '116.4,39.9', type: '' })).concat([{ id: 'h', name: 'Hotel', address: '', location: '116.4,39.9', type: '' }]) });
    expect(issues.map(i => [i.kind, i.day])).toEqual([['repeated', 2]]);
  });

  it('too many stops, a long hop and an over-budget day', () => {
    const many = Array.from({ length: 7 }, (_, i) => stop(`P${i}`, { estimatedCost: 300 }));
    many[6].coordinates = { lat: 35.2, lng: 139.0 };
    const kinds = checkPlan(it0(many), { pois: many.map(p => ({ id: p.id, name: p.name, address: '', location: `${p.coordinates.lng},${p.coordinates.lat}`, type: '' })), budgetCap: 1000 }).map(i => i.kind);
    expect(kinds).toEqual(expect.arrayContaining(['overpacked', 'long_travel', 'over_budget']));
  });
});

describe('check and repair inside the run', () => {
  function fakeClient(replies: string[]) {
    const requests: any[] = [];
    return {
      requests,
      client: { chat: { completions: { create: async (b: any) => (requests.push(b), { choices: [{ message: { role: 'assistant', content: replies.shift() ?? '{}' }, finish_reason: 'stop' }], usage: {} }) } } } as any,
    };
  }
  const plan = (names: string[]) => JSON.stringify({ title: 'T', summary: '', destination: '北京', startDate: '', endDate: '', days: [{ dayNumber: 1, theme: '', slots: [{ period: 'morning', places: names.map(n => ({ id: n, name: n, type: 'attraction', coordinates: { lat: 39.9, lng: 116.4 }, estimatedCost: 0, duration: 60 })) }] }] });
  const poi = (name: string, lng = 116.39, lat = 39.92) => ({ id: `id-${name}`, name, address: '', location: `${lng},${lat}`, type: 'attraction' });

  it('"景山公园" was never searched: re-searched by name, not found, replaced by the repair with a searched place', async () => {
    searchResults['故宫'] = [poi('故宫博物院'), poi('北海公园', 116.38, 39.93)];
    const recorder = new RunRecorder(new MemorySink(), { kind: 'generate' });
    const { client, requests } = fakeClient([
      '', // placeholder so the first reply is a tool call (set below)
    ]);
    const replies: any[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_places', arguments: '{"keywords":"故宫","region":"北京"}' } }] },
      { role: 'assistant', content: plan(['故宫博物院', '景山公园']) },
      { role: 'assistant', content: JSON.stringify({ changes: [{ day: 1, replace: '景山公园', with: { name: '北海公园', type: 'leisure', estimatedCost: 10, duration: 90, aiNote: 'Lake walk' } }] }) },
    ];
    client.chat.completions.create = async (b: any) => (requests.push(b), { choices: [{ message: replies.shift(), finish_reason: 'stop' }], usage: {} });
    const it: any = await generateItinerary({ destination: '北京', days: 1, people: 1, preferences: [] }, { client, recorder, mapProvider: 'amap' });
    const names = it.days[0].slots.flatMap((s: any) => s.places.map((p: any) => p.name));
    expect(names).toEqual(['故宫博物院', '北海公园']);
    expect(it.days[0].slots[0].places[1]).toMatchObject({ poiId: 'id-北海公园', coordinates: { lat: 39.93, lng: 116.38 } }); // position from the search, not the model
    expect(requests).toHaveLength(3);
    expect(requests[2].messages[1].content).toMatch(/景山公园.*replace it/);
    const checks = recorder.events.filter(e => e.type === 'validation').map(e => e.payload);
    expect(checks[0].issues.map((i: any) => i.kind)).toEqual(['unverified']);
    expect(checks[1]).toMatchObject({ round: 1, changesApplied: 1, unverifiedRemoved: 0, issues: [] });
  });

  it('a repair that names a place no search returned is skipped, and the made-up stop is removed', async () => {
    searchResults['故宫'] = [poi('故宫博物院')];
    const replies: any[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_places', arguments: '{"keywords":"故宫"}' } }] },
      { role: 'assistant', content: plan(['故宫博物院', '景山公园']) },
      { role: 'assistant', content: JSON.stringify({ changes: [{ day: 1, replace: '景山公园', with: { name: 'Invented Garden' } }] }) },
    ];
    const client: any = { chat: { completions: { create: async () => ({ choices: [{ message: replies.shift(), finish_reason: 'stop' }], usage: {} }) } } };
    const it: any = await generateItinerary({ destination: '北京', days: 1, people: 1, preferences: [] }, { client, mapProvider: 'amap' });
    expect(it.days[0].slots.flatMap((s: any) => s.places.map((p: any) => p.name))).toEqual(['故宫博物院']);
  });

  it('logistics reach the prompt and the trip carries its day windows', async () => {
    searchResults['x'] = [poi('故宫博物院')];
    const replies: any[] = [{ role: 'assistant', content: plan(['故宫博物院']) }];
    const requests: any[] = [];
    const client: any = { chat: { completions: { create: async (b: any) => (requests.push(b), { choices: [{ message: replies.shift() ?? { role: 'assistant', content: '{}' }, finish_reason: 'stop' }], usage: {} }) } } };
    const it: any = await generateItinerary(
      { destination: '北京', days: 2, people: 1, preferences: [], logistics: { arrival: { mode: 'flight', time: '20:00', international: false }, departure: { mode: 'train', time: '16:00' } } },
      { client, mapProvider: 'amap', planCheck: false },
    );
    expect(requests[0].messages[1].content).toMatch(/only ONE stop on day 1: dinner near the hotel/);
    expect(requests[0].messages[1].content).toMatch(/Day 2: finish the last stop by 15:05/); // 16:00 train − 25 min there − 30 min before
    expect(it.dayWindows === undefined).toBe(true); // set by the plan check, off here
  });

  it('a repair that brings in a new problem gets a second round (closed on that weekday, seen live)', async () => {
    const hours = '周二至周日 09:00-17:00 周一闭馆';
    searchResults['博物馆'] = [{ ...poi('故宫博物院'), openingHours: hours }, { ...poi('中国国家博物馆'), openingHours: hours }, { ...poi('景山公园'), openingHours: '周一至周日 06:30-20:00' }];
    const replies: any[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_places', arguments: '{"keywords":"博物馆"}' } }] },
      { role: 'assistant', content: plan(['故宫博物院']) },
      { role: 'assistant', content: JSON.stringify({ changes: [{ day: 1, replace: '故宫博物院', with: { name: '中国国家博物馆' } }] }) },
      { role: 'assistant', content: JSON.stringify({ changes: [{ day: 1, replace: '中国国家博物馆', with: { name: '景山公园' } }] }) },
    ];
    const requests: any[] = [];
    const client: any = { chat: { completions: { create: async (b: any) => (requests.push(b), { choices: [{ message: replies.shift(), finish_reason: 'stop' }], usage: {} }) } } };
    const it: any = await generateItinerary({ destination: '北京', days: 1, people: 1, preferences: [], startDate: '2027-01-04', endDate: '2027-01-04' }, { client, mapProvider: 'amap' });
    expect(it.days[0].slots[0].places.map((p: any) => p.name)).toEqual(['景山公园']);
    expect(requests[2].messages[1].content).toMatch(/day 1 = Monday 2027-01-04/);
    expect(requests[2].messages[1].content).toMatch(/中国国家博物馆 \| .* \| 周二至周日 09:00-17:00 周一闭馆/);
    expect(requests).toHaveLength(4);
  });
});

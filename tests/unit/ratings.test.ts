import { describe, expect, it } from 'vitest';
import { groundRatings } from '../../server/agent';

const plan = () => ({
  days: [
    {
      dayNumber: 1,
      slots: [
        {
          period: 'morning',
          places: [
            { id: 'a', name: '故宫博物院', poiId: 'B000A8UIN8', rating: 4.9 },
            { id: 'b', name: 'Gardens by the Bay', rating: 4.7 },
            { id: 'c', name: '南锣鼓巷', rating: 4.2 },
          ],
        },
      ],
    },
  ],
});

describe('groundRatings (follow-up A: ratings only from a map service)', () => {
  it('keeps the search result rating with its source, drops model-written ones', () => {
    const out: any = groundRatings(plan(), [
      { id: 'B000A8UIN8', name: '故宫博物院', rating: 4.8 },
      { id: 'g1', name: 'Gardens by the Bay' },
    ], 'amap');
    const [a, b, c] = out.days[0].slots[0].places;
    expect(a).toMatchObject({ rating: 4.8, ratingSource: 'amap' });
    expect(b.rating).toBeUndefined();
    expect(b.ratingSource).toBeUndefined();
    expect(c.rating).toBeUndefined();
  });

  it('matches by name when the stop has no poi id', () => {
    const out: any = groundRatings(plan(), [{ id: 'x', name: '南锣鼓巷', rating: 4.5 }], 'amap');
    expect(out.days[0].slots[0].places[2]).toMatchObject({ rating: 4.5, ratingSource: 'amap' });
  });
});

/**
 * The seven stop types the app knows. Models sometimes copy a map
 * provider's own type instead ("ramen_restaurant", "buddhist_temple",
 * "shopping_mall"); this maps any string onto the closest known type.
 */
import type { Place } from '../types';

export const PLACE_TYPES: Place['type'][] = ['attraction', 'restaurant', 'hotel', 'shopping', 'cafe', 'nightlife', 'leisure'];

const RULES: Array<[RegExp, Place['type']]> = [
  [/cafe|coffee|tea_house|bakery|dessert|patisserie|ice_cream/i, 'cafe'],
  [/restaurant|food|ramen|sushi|noodle|izakaya|diner|bistro|steak|bbq|meal|eatery|餐|饭|食/i, 'restaurant'],
  [/bar|pub|night|club|karaoke|酒吧/i, 'nightlife'],
  [/hotel|lodging|hostel|inn|ryokan|guest_house|resort|酒店|宾馆|民宿/i, 'hotel'],
  [/shop|store|mall|market|boutique|outlet|商场|市场|购物/i, 'shopping'],
  [/park|spa|onsen|garden|beach|gym|bath|zoo|aquarium|公园|温泉/i, 'leisure'],
];

export function normalizePlaceType(type: unknown): Place['type'] {
  const s = String(type ?? '');
  if ((PLACE_TYPES as string[]).includes(s)) return s as Place['type'];
  for (const [re, t] of RULES) if (re.test(s)) return t;
  return 'attraction';
}

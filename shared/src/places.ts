import { distanceM, type LonLat } from './geo.ts';

/** Well-known places in the city, used to name orders. */
export const PLACES: { name: string; at: LonLat }[] = [
  { name: 'MG Road', at: [77.6063, 12.9756] },
  { name: 'Indiranagar', at: [77.6408, 12.9784] },
  { name: 'Koramangala', at: [77.6245, 12.9352] },
  { name: 'Malleshwaram', at: [77.5713, 13.0031] },
  { name: 'Jayanagar', at: [77.5838, 12.9299] },
  { name: 'Rajajinagar', at: [77.5547, 12.9882] },
  { name: 'Hebbal', at: [77.597, 13.0354] },
  { name: 'Majestic', at: [77.5713, 12.9767] },
  { name: 'HSR Layout', at: [77.6387, 12.9116] },
  { name: 'Basavanagudi', at: [77.5738, 12.9421] },
  { name: 'Shivajinagar', at: [77.6033, 12.9857] },
  { name: 'Domlur', at: [77.6387, 12.961] },
];

/** "MG Road" for a well-known place, and "Near MG Road" for any other point. */
export function placeName(point: LonLat): string {
  const nearest = PLACES.reduce((a, b) => (distanceM(a.at, point) <= distanceM(b.at, point) ? a : b));
  return distanceM(nearest.at, point) < 1 ? nearest.name : `Near ${nearest.name}`;
}

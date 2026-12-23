import { distanceM, type Fix, type LonLat } from '@fleet/shared';

const MAX_ERROR_M = 100;
const MAX_SPEED_MPS = 45; // 162 km/h
const ALLOWED_NOISE_M = 50;

/** Recognises readings that admit to being inaccurate, or that would need an impossible speed. */
export class GpsFilter {
  private readonly lastGood = new Map<number, { at: number; position: LonLat }>();

  /** isLatest is false for a good reading that arrives after a newer one. */
  check(fix: Pick<Fix, 'driverId' | 'at' | 'position' | 'accuracyM'>): { isValid: boolean; isLatest: boolean } {
    const bad = { isValid: false, isLatest: false };
    if (fix.accuracyM > MAX_ERROR_M) return bad;
    const last = this.lastGood.get(fix.driverId);
    if (last) {
      const seconds = Math.abs(fix.at - last.at) / 1000;
      if (distanceM(last.position, fix.position) > seconds * MAX_SPEED_MPS + ALLOWED_NOISE_M) return bad;
    }
    const isLatest = !last || fix.at > last.at;
    if (isLatest) this.lastGood.set(fix.driverId, { at: fix.at, position: fix.position });
    return { isValid: true, isLatest };
  }
}

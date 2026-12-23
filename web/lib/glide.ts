import type { LonLat } from '@fleet/shared';

/** How long markers take to glide to a new position: about as long as until the next one. */
export const glideTime = (sinceLastMs: number) => Math.min(1000, Math.max(100, sinceLastMs));

/** A point that moves smoothly from where it is drawn now to its newest position. */
export class GlidingPoint {
  private from: LonLat;
  private to: LonLat;
  private startedAt = performance.now();
  private glideMs = 1;

  constructor(position: LonLat) {
    this.from = position;
    this.to = position;
  }

  moveTo(position: LonLat): void {
    const now = performance.now();
    this.from = this.at(now);
    this.to = position;
    this.glideMs = glideTime(now - this.startedAt);
    this.startedAt = now;
  }

  at(time: number): LonLat {
    // Frames are timed from their start, which can be just before the last move
    const part = Math.max(0, Math.min(1, (time - this.startedAt) / this.glideMs));
    return [this.from[0] + (this.to[0] - this.from[0]) * part, this.from[1] + (this.to[1] - this.from[1]) * part];
  }
}

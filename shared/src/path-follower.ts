import { bearing, distanceM, type LonLat } from './geo.ts';
import type { Leg } from './routing.ts';

/** Moves along a leg as time passes. Used by the simulator and by the driver app. */
export class PathFollower {
  position: LonLat;
  heading = 0;
  private elapsed = 0;
  private index = 0;
  private readonly leg: Leg;

  constructor(leg: Leg) {
    this.leg = leg;
    this.position = leg.points[0]!;
  }

  get done(): boolean {
    return this.index >= this.leg.points.length - 1;
  }

  get secondsLeft(): number {
    return this.done ? 0 : this.leg.seconds.at(-1)! - this.elapsed;
  }

  /** Drives for the given time and returns the metres covered. */
  advance(seconds: number): number {
    const { points, seconds: times } = this.leg;
    this.elapsed += seconds;
    let covered = 0;

    while (!this.done && times[this.index + 1]! <= this.elapsed) {
      this.index += 1;
      covered += this.moveTo(points[this.index]!);
    }
    if (!this.done) {
      const from = points[this.index]!;
      const to = points[this.index + 1]!;
      const part = (this.elapsed - times[this.index]!) / (times[this.index + 1]! - times[this.index]!);
      covered += this.moveTo([from[0] + (to[0] - from[0]) * part, from[1] + (to[1] - from[1]) * part]);
    }
    return covered;
  }

  private moveTo(next: LonLat): number {
    const metres = distanceM(this.position, next);
    if (metres > 0.1) this.heading = bearing(this.position, next);
    this.position = next;
    return metres;
  }
}

export type Random = () => number;

/**
 * A repeatable stream of numbers from 0 up to 1. Each label gets its own stream, so
 * one driver using an extra number never changes what happens to another driver.
 */
export function createRandom(seed: number, label: string): Random {
  let state = 2166136261 ^ seed;
  for (let i = 0; i < label.length; i++) state = Math.imul(state ^ label.charCodeAt(i), 16777619);
  return () => {
    // mulberry32
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const between = (random: Random, [min, max]: readonly [number, number]) => min + random() * (max - min);

export const pick = <T>(random: Random, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

/** Bell-curve noise around zero. */
export const gaussian = (random: Random, spread: number) =>
  spread * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

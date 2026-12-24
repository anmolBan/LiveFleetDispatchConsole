import { expect, test } from 'vitest';
import { findLimit, type Result } from '../src/scale.ts';

test('the scale test ignores a single failure and only trusts a number that holds', async () => {
  const played: [number, number][] = [];
  const play = async (drivers: number, seconds: number): Promise<Result> => {
    played.push([drivers, seconds]);
    const disturbed = drivers === 2000 && played.length === 2;
    const limit = seconds > 60 ? 4000 : 5000;
    return { drivers, problem: disturbed || drivers > limit ? 'too slow' : null };
  };
  const { works, broken } = await findLimit(1000, play);

  expect(played).toEqual([
    [1000, 20], [2000, 20], [2000, 20], [4000, 20], [8000, 20], [8000, 20], [6000, 20], [6000, 20], [4500, 120], [3375, 120],
  ]);
  expect({ works, broken: broken.drivers }).toEqual({ works: 3375, broken: 4500 });

  const alwaysBroken = async (drivers: number): Promise<Result> => ({ drivers, problem: 'too slow' });
  expect((await findLimit(1000, alwaysBroken)).works).toBe(0);
});

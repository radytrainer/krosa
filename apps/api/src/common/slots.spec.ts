import { setTimeout as sleep } from 'node:timers/promises';
import { Slots } from './slots.js';

describe('Slots', () => {
  it('runs at most the given number at once, all of them, also when some fail', async () => {
    const slots = new Slots(2);
    let running = 0;
    let most = 0;
    const task = (i: number) => async () => {
      most = Math.max(most, ++running);
      await sleep(5);
      running--;
      if (i % 3 === 0) throw new Error('failed');
      return i;
    };
    const round = () => Promise.allSettled([0, 1, 2, 3, 4, 5, 6].map((i) => slots.run(task(i))));
    expect((await round()).map((r) => r.status === 'fulfilled')).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((i) => i % 3 !== 0),
    );
    expect(most).toBe(2);
    await round();
    expect([most, running]).toEqual([2, 0]);
  });
});

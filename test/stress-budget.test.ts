import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reachableTargets, runRamp } from '../scripts/stress-ramp.js';

async function simulate(duration: number, step: number, activation: number) {
    const prepared = reachableTargets(['a', 'b', 'c', 'd'], duration, step);
    const starts: number[] = [];
    const waits: number[] = [];
    let clock = 0;
    await runRamp(prepared, async () => {
        starts.push(clock);
        clock += activation;
    }, duration, step, () => clock, async (ms) => {
        waits.push(ms);
        clock += ms;
    });
    return { prepared, starts, waits, clock };
}

test('stress prepares only reachable targets and stops at the deadline', async () => {
    assert.deepEqual(await simulate(10_000, 45_000, 0), {
        prepared: ['a'], starts: [0], waits: [10_000], clock: 10_000,
    });
    assert.deepEqual(await simulate(90_000, 45_000, 0), {
        prepared: ['a', 'b'], starts: [0, 45_000], waits: [45_000, 45_000], clock: 90_000,
    });
});

test('slow activation shortens the last wait and prevents a late start', async () => {
    assert.deepEqual(await simulate(50_000, 45_000, 8_000), {
        prepared: ['a', 'b'], starts: [0], waits: [42_000], clock: 50_000,
    });
    assert.deepEqual(await simulate(50_000, 45_000, 55_000), {
        prepared: ['a', 'b'], starts: [0], waits: [], clock: 55_000,
    });
});

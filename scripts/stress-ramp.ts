import { setTimeout as sleep } from 'node:timers/promises';

// Activations are serial. Even an instantaneous activation consumes a full
// step before another target can start, and the deadline itself is excluded.
export function reachableTargets<T>(targets: T[], durationMs: number, stepMs: number): T[] {
    return targets.slice(0, Math.ceil(durationMs / stepMs));
}

export async function runRamp<T>(
    targets: T[],
    activate: (target: T, index: number) => Promise<void>,
    durationMs: number,
    stepMs: number,
    now = () => performance.now(),
    wait: (ms: number) => Promise<void> = sleep,
): Promise<void> {
    const deadline = now() + durationMs;
    for (const [index, target] of targets.entries()) {
        if (now() >= deadline) break;
        await activate(target, index);
        const remaining = deadline - now();
        if (remaining <= 0) return;
        if (remaining <= stepMs || index + 1 === targets.length) {
            await wait(remaining);
            return;
        }
        await wait(stepMs);
    }
}

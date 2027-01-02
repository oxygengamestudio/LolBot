export class BoundedTtlCache<K, V> {
    private readonly entries = new Map<K, { value: V; expires: number }>();
    // Access reorders the LRU, not the deadlines. Removing the earliest key
    // can leave this bound too early, which only causes one extra sweep.
    private nextExpiry = Infinity;
    // Keep crossed deadlines expired until the next sweep, even if the clock rolls back.
    private latestReadTime = -Infinity;

    constructor(private readonly capacity: number, private readonly ttlMs: number) {
        if (capacity < 1 || ttlMs <= 0) throw new Error('Invalid cache limits');
    }

    get(key: K): V | undefined {
        // An unrelated expiry must not turn a single lookup into a full scan.
        // Inserts, explicit pruning and size observations reclaim other stale keys.
        this.latestReadTime = Math.max(this.latestReadTime, Date.now());
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        this.entries.delete(key);
        if (entry.expires <= this.latestReadTime) return undefined;
        this.entries.set(key, entry);
        return entry.value;
    }

    set(key: K, value: V, ttlMs = this.ttlMs): void {
        if (!(ttlMs > 0)) throw new Error('Invalid cache TTL');
        const now = Date.now();
        this.pruneExpired(now);
        const expires = now + ttlMs;
        this.entries.delete(key);
        this.entries.set(key, { value, expires });
        this.nextExpiry = Math.min(this.nextExpiry, expires);
        while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    }

    private pruneExpired(now: number): void {
        const cutoff = Math.max(now, this.latestReadTime);
        // After pruning, writes can use the current wall clock for their full TTL.
        this.latestReadTime = now;
        if (cutoff < this.nextExpiry) return;
        this.nextExpiry = Infinity;
        for (const [key, entry] of this.entries) {
            if (entry.expires <= cutoff) this.entries.delete(key);
            else this.nextExpiry = Math.min(this.nextExpiry, entry.expires);
        }
    }

    prune(): void {
        this.pruneExpired(Date.now());
    }

    get size(): number {
        this.prune();
        return this.entries.size;
    }
}

import { Injectable, inject } from '@angular/core';
import { KVStore } from '../kv/kv-store';
import { SnapshotLocalTombstone, SyncResource } from './sync.types';

export interface PendingDeletion {
    id: string;
    deletedAt: number;
}

const PENDING_DELETIONS_KEY: Record<SyncResource, string> = {
    book: 'pending_book_deletions',
    collection: 'pending_collection_deletions'
};

const ALL_RESOURCES = Object.keys(PENDING_DELETIONS_KEY) as SyncResource[];

/**
 * Local pending-deletion list per resource. A deletion is staged here at
 * the moment the user removes a book / collection on this device, then
 * propagated to cloud on the next sync as a tombstone + remote remove.
 *
 * Persisted via KVStore so the queue survives reload before sync runs.
 *
 * Distinct from the `Tombstone` type in sync.types.ts: that's the
 * cloud-confirmed tombstone other devices read; this is the local-only
 * intent that has not yet reached the cloud.
 */
@Injectable({ providedIn: 'root' })
export class SyncTombstoneTracker {
    private readonly kv = inject(KVStore);

    /**
     * Stage a pending deletion. Same id deleted twice (re-add then delete)
     * updates the timestamp to the latest delete — that's the correct
     * latest-delete semantics. The deletedAt captured here is what later
     * propagates to cloud, for a Book not older than the version it deletes; sync retries must NOT advance it, otherwise a
     * retry could clobber a legitimate post-delete edit on another device.
     */
    track(resource: SyncResource, id: string): void {
        const list = this.read(resource);
        const idx = list.findIndex(e => e.id === id);
        const entry: PendingDeletion = { id, deletedAt: Date.now() };
        if (idx === -1) list.push(entry);
        else list[idx] = entry;
        this.write(resource, list);
    }

    /**
     * Read the current pending list. Tolerates the legacy string-array
     * shape (`['id1', 'id2']`) by upgrading entries to `{id, deletedAt:
     * Date.now()}` on read; the bumped timestamp is acceptable since the
     * old shape predates the timestamp tracking.
     *
     * **Side effect on legacy migration:** if any entry is the legacy
     * shape (or `deletedAt` is missing / non-numeric), the upgraded list
     * is persisted back on the same call. Without this, every subsequent
     * read would reassign `Date.now()` and drift the timestamp forward —
     * violating the "deletedAt must not advance after capture" invariant
     * sync depends on (a retry could otherwise clobber a legitimate
     * post-delete edit on another device).
     *
     * **Side effect on corruption:** if the JSON parse throws or the
     * stored value isn't an array, the entry is treated as unrecoverable
     * and cleared from storage. Without it the same warning would
     * fire on every subsequent read.
     */
    read(resource: SyncResource): PendingDeletion[] {
        const key = PENDING_DELETIONS_KEY[resource];
        const raw = this.kv.get(key);
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) {
                console.warn(`[SyncTombstoneTracker] Corrupted pending list at ${key} (not an array), resetting.`);
                this.kv.remove(key);
                return [];
            }
            const now = Date.now();
            let migrated = false;
            const upgraded = parsed.flatMap(x => {
                if (typeof x === 'string') {
                    migrated = true;
                    return [{ id: x, deletedAt: now }];
                }
                if (x && typeof x === 'object' && typeof x.id === 'string') {
                    const ts = Number(x.deletedAt) || now;
                    if (typeof x.deletedAt !== 'number' || x.deletedAt !== ts) migrated = true;
                    return [{ id: x.id, deletedAt: ts }];
                }
                return [];
            });
            if (migrated) this.write(resource, upgraded);
            return upgraded;
        } catch {
            console.warn(`[SyncTombstoneTracker] Corrupted pending list at ${key}, resetting.`);
            this.kv.remove(key);
            return [];
        }
    }

    /**
     * Take `entries`, as a sync read them, out of the stored list. What was
     * staged since stays: another id, or a later deletion of the same one.
     */
    settle(resource: SyncResource, entries: readonly PendingDeletion[]): void {
        const settled = new Map(entries.map(e => [e.id, e.deletedAt]));
        this.write(resource, this.read(resource).filter(e => settled.get(e.id) !== e.deletedAt));
    }

    /** Replace the pending list; a sync takes out what it is done with through {@link settle}. */
    write(resource: SyncResource, entries: PendingDeletion[]): void {
        this.kv.set(PENDING_DELETIONS_KEY[resource], JSON.stringify(entries));
    }

    /**
     * Drop everything. Called after force-push / force-pull / restore where
     * the pending list is no longer meaningful (force ops bypass the
     * tombstone propagation path).
     */
    clear(resource: SyncResource): void {
        this.write(resource, []);
    }

    /**
     * Drop pending lists for every resource. Convenience wrapper for the
     * force-push / force-pull / restore flows that always wipe both.
     */
    clearAll(): void {
        for (const r of ALL_RESOURCES) this.clear(r);
    }

    /**
     * Flatten all pending deletions across resources into the snapshot
     * payload shape. Used by the local snapshot builder so it doesn't have
     * to know which resources exist.
     */
    readAll(): SnapshotLocalTombstone[] {
        const all: SnapshotLocalTombstone[] = [];
        for (const r of ALL_RESOURCES) {
            for (const e of this.read(r)) {
                all.push({ resource: r, id: e.id, deletedAt: e.deletedAt });
            }
        }
        return all;
    }
}

import { Injectable, inject, signal } from '@angular/core';
import { CollectionService } from '../collection.service';
import { BookRepository } from '../storage/book.repository';
import type { SyncBackendId, SyncConflict, SyncDirection, SyncError, SyncReport } from './sync.types';

export interface AutoSyncNotice {
    readonly conflicts: readonly SyncConflict[];
    /** One per item that failed in two automatic syncs in a row. */
    readonly errors: readonly SyncError[];
    /** Those of the first items in `errors` that have a name on this device, {@link MAX_NAMES} at most. */
    readonly names: readonly string[];
}

/** Where and which way a sync went; its baselines were opened with `backendId` and `location`. */
export interface SyncRoute {
    readonly backendId: SyncBackendId;
    readonly location: string | null;
    readonly direction: SyncDirection;
}

const MAX_NAMES = 2;
/** A connection lost for a moment fails an item once. */
const TOLD_AT = 2;

/** An item is a Book, a Collection or, without an id, the list of deletions of either. */
const itemOf = ({ resource, id }: Pick<SyncError, 'resource' | 'id'>) => `${resource}:${id}`;

/** What the automatic syncs have not told the player yet, remembered until the app starts again. */
@Injectable({ providedIn: 'root' })
export class AutoSyncNoticeService {
    private readonly books = inject(BookRepository);
    private readonly collections = inject(CollectionService);

    private readonly latest = signal<AutoSyncNotice | null>(null);
    /** That of the last automatic sync that had anything to tell of. */
    readonly notice = this.latest.asReadonly();

    /** The Books told of as left in conflict: a push-only sync meets them again each time. */
    private readonly toldLeft = new Set<string>();
    /** In how many syncs in a row, all of the route `countedOf`, each item failed. */
    private failures: ReadonlyMap<string, number> = new Map();
    private countedOf = '';

    /** Takes in the report of an automatic sync that no caller tells of; {@link notice} follows once the names are looked up. */
    take({ backendId, location, direction }: SyncRoute, { conflicts, errors }: SyncReport): void {
        const untold = conflicts.filter(c => c.outcome !== 'left' || !this.toldLeft.has(c.bookId));
        for (const c of untold) if (c.outcome === 'left') this.toldLeft.add(c.bookId);
        const repeated = this.countFailures(JSON.stringify([backendId, location, direction]), errors);
        if (untold.length > 0 || repeated.length > 0) void this.tell(untold, repeated);
    }

    /** Counts the items that failed and resolves the errors of those that reached {@link TOLD_AT} with it. */
    private countFailures(of: string, errors: readonly SyncError[]): SyncError[] {
        const before = of === this.countedOf ? this.failures : new Map<string, number>();
        const failed = new Map(errors.map(e => [itemOf(e), e]));
        // Without its list of deletions a resource is not synced, so nothing is known of its other items.
        const unsynced = errors.filter(e => e.op === 'list').map(({ resource }) => itemOf({ resource, id: '' }));
        const failures = new Map([...before].filter(([item]) => unsynced.some(prefix => item.startsWith(prefix))));
        for (const item of failed.keys()) failures.set(item, (before.get(item) ?? 0) + 1);
        this.failures = failures;
        this.countedOf = of;
        return [...failed].filter(([item]) => failures.get(item) === TOLD_AT).map(([, e]) => e);
    }

    private async tell(conflicts: readonly SyncConflict[], errors: readonly SyncError[]): Promise<void> {
        const names: string[] = [];
        for (const error of errors.filter(e => e.op !== 'list')) {
            if (names.length === MAX_NAMES) break;
            const name = await this.nameOf(error);
            if (name) names.push(name);
        }
        this.latest.set({ conflicts, errors, names });
    }

    private async nameOf({ resource, id }: SyncError): Promise<string | undefined> {
        if (resource === 'collection') return this.collections.collections().find(c => c.id === id)?.name;
        try {
            return (await this.books.get(id))?.name;
        } catch (e) {
            console.error(`[AutoSyncNotice] Failed to look up the name of book ${id}`, e);
            return undefined;
        }
    }
}

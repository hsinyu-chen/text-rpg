import { Injectable, inject } from '@angular/core';
import type { Book } from '../../models/types';
import { KVStore } from '../kv/kv-store';
import { markOf, type BookMark } from './book-containment';
import { cleanBookForSync } from './clean.util';
import type { SyncBackendId } from './sync.types';

/** A Book as this device last matched it with the cloud: its own `lastActiveAt` then, and the one the cloud listed. */
export interface BookBaseline {
    readonly local: number;
    readonly remote: number;
    /** What the Book was then; `undefined` when that is not known. */
    readonly matched?: BookMark;
}

/** The baseline of `book` once this device and the cloud, which lists it at `remote`, both have it. */
export function baselineOf(book: Book, remote: number): BookBaseline {
    const version = cleanBookForSync(book);
    return { local: version.lastActiveAt, remote, matched: markOf(version) };
}

/**
 * A `remote` that no cloud lists, for a Book whose cloud version this device was to take and has not: the next sync
 * finds the cloud's version changed, also when it is the one matched before.
 */
export const UNSEEN_REMOTE = -1;

/**
 * A `remote` that no cloud lists, for a Book a push-only sync found newer in the cloud without a baseline: the two
 * versions were never matched, so an unchanged one here is no reason to take the cloud's.
 */
export const UNJUDGED_REMOTE = -2;

/**
 * A `remote` that no cloud lists, for a Book that got a version at another location which did not follow from the one here:
 * this device did not move on from the version in the cloud, so what `matched` tells is all that counts, not the times.
 */
export const REPLACED_HERE_REMOTE = -3;

/** One sync's baselines: read once when opened, each change stored at once. */
export interface SyncBaseline {
    get(bookId: string): BookBaseline | undefined;
    set(bookId: string, baseline: BookBaseline): void;
    /** {@link set} for a version that did not follow from the one here, as after a force pull, a restore or with none here: the Book becomes {@link REPLACED_HERE_REMOTE} at every other location that knows it. */
    setReplaced(bookId: string, baseline: BookBaseline): void;
    /** Forgets every Book it holds that is not in `bookIds`. */
    retainOnly(bookIds: ReadonlySet<string>): void;
}

const BASELINE_KEY_PREFIX = 'sync_baseline_';

function parseMark(value: unknown): BookMark | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    const { name, collectionId, content, parts } = value as Record<string, unknown>;
    return typeof name === 'string' && typeof collectionId === 'string' && typeof content === 'string' && Number.isFinite(parts)
        ? { name, collectionId, content, parts: parts as number }
        : undefined;
}

function sameMark(a: BookMark | undefined, b: BookMark | undefined): boolean {
    return a?.name === b?.name && a?.collectionId === b?.collectionId && a?.content === b?.content && a?.parts === b?.parts;
}

/** The valid entries of a stored value; one that does not parse holds none. */
function parseBaselines(raw: string | null): Map<string, BookBaseline> {
    const valid = new Map<string, BookBaseline>();
    if (raw === null) return valid;
    let books: unknown;
    try {
        books = (JSON.parse(raw) as { books?: unknown } | null)?.books;
    } catch {
        return valid;
    }
    if (books === null || typeof books !== 'object') return valid;
    for (const [bookId, entry] of Object.entries(books)) {
        const { local, remote, matched } = (entry ?? {}) as Record<string, unknown>;
        if (!Number.isFinite(local) || !Number.isFinite(remote)) continue;
        const mark = parseMark(matched);
        valid.set(bookId, { local: local as number, remote: remote as number, ...(mark && { matched: mark }) });
    }
    return valid;
}

/** Whether a build without sync locations stored the value: every other one names its location, `null` for a cloud without an id. */
function isWithoutLocation(raw: string): boolean {
    try {
        const stored: unknown = JSON.parse(raw);
        return stored !== null && typeof stored === 'object' && !('location' in stored);
    } catch {
        return false;
    }
}

class StoredBaseline implements SyncBaseline {
    private readonly books: Map<string, BookBaseline>;

    constructor(private readonly kv: KVStore, private readonly key: string, private readonly location: string | null) {
        this.books = this.read();
    }

    get(bookId: string): BookBaseline | undefined {
        return this.books.get(bookId);
    }

    set(bookId: string, baseline: BookBaseline): void {
        const held = this.books.get(bookId);
        if (held?.local === baseline.local && held.remote === baseline.remote && sameMark(held.matched, baseline.matched)) return;
        this.books.set(bookId, baseline);
        this.store(stored => stored.set(bookId, baseline));
    }

    setReplaced(bookId: string, baseline: BookBaseline): void {
        this.set(bookId, baseline);
        for (const key of this.kv.keys()) {
            if (!key.startsWith(BASELINE_KEY_PREFIX) || key === this.key) continue;
            const raw = this.kv.get(key);
            const books = parseBaselines(raw);
            const known = books.get(bookId);
            if (!raw || !known) continue;
            // Not named when the value names none: that is how the baselines of a build without sync locations are told.
            const { location } = JSON.parse(raw) as { location?: string | null };
            this.write(key, location, books.set(bookId, { ...known, remote: REPLACED_HERE_REMOTE }));
        }
    }

    retainOnly(bookIds: ReadonlySet<string>): void {
        const gone = [...this.books.keys()].filter(bookId => !bookIds.has(bookId));
        if (gone.length === 0) return;
        for (const bookId of gone) this.books.delete(bookId);
        this.store(stored => gone.forEach(bookId => stored.delete(bookId)));
    }

    private read(): Map<string, BookBaseline> {
        return parseBaselines(this.kv.get(this.key));
    }

    /**
     * Changes the baselines stored now, which another tab's sync may have added to. One that is not stored is only
     * logged: an outdated baseline makes the next sync compare the two versions, which loses neither.
     */
    private store(change: (stored: Map<string, BookBaseline>) => void): void {
        const stored = this.read();
        change(stored);
        this.write(this.key, this.location, stored);
    }

    private write(key: string, location: string | null | undefined, books: ReadonlyMap<string, BookBaseline>): void {
        try {
            this.kv.set(key, JSON.stringify({ location, books: Object.fromEntries(books) }));
        } catch (e) {
            console.error('[SyncBaselineStore] Storing the baselines failed', e);
        }
    }
}

/**
 * The baselines on this device, one KV key per sync location, never synced: `<backend>:<location id>`, or `<backend>`
 * for a cloud without an id, which is also the only key builds without sync locations read and write.
 */
@Injectable({ providedIn: 'root' })
export class SyncBaselineStore {
    private readonly kv = inject(KVStore);

    open(backendId: SyncBackendId, location: string | null): SyncBaseline {
        const withoutId = BASELINE_KEY_PREFIX + backendId;
        const key = location === null ? withoutId : `${withoutId}:${location}`;
        this.settleUnnamed(withoutId, key);
        return new StoredBaseline(this.kv, key, location);
    }

    /**
     * Moves the baselines a build without sync locations left at `from` to `to`, the location opened. Once a location with an
     * id has its own they go: they may be of any location, and at another one they would have an older version replace this device's.
     */
    private settleUnnamed(from: string, to: string): void {
        const raw = this.kv.get(from);
        if (raw === null || !isWithoutLocation(raw)) return;
        if (!this.kv.keys().some(key => key.startsWith(`${from}:`))) {
            if (to === from) return;
            try {
                this.kv.set(to, raw);
            } catch (e) {
                console.error('[SyncBaselineStore] Taking over the stored baselines failed', e);
                return;
            }
        }
        this.kv.remove(from);
    }
}

import type { Book } from '../../models/types';
import { holdsAllOf } from './book-containment';
import { UNJUDGED_REMOTE, type BookBaseline } from './sync-baseline.store';
import type { SyncDirection } from './sync.types';

/** A Book both sides hold, as one sync sees it. */
export interface BookPair {
    /** This device's `lastActiveAt`. */
    readonly local: number;
    /** The time the cloud lists. */
    readonly remote: number;
    /** What the two sides were when this device last matched them; `undefined` when it does not know. */
    readonly known: BookBaseline | undefined;
    readonly direction: SyncDirection;
}

/**
 * What the times alone settle. `assumeOwn` records this device's own version and the cloud's as {@link UNJUDGED_REMOTE};
 * `read` asks {@link judgeVersions}, which needs the cloud's version.
 */
export type TimesVerdict = 'matched' | 'none' | 'upload' | 'assumeOwn' | 'read';

/** `matched` records both times and `none` leaves both sides; neither moves a version. */
export type VersionsVerdict = 'matched' | 'none' | 'upload' | 'keepCloudThenUpload' | 'download' | 'conflict';

/**
 * With a baseline the side that changed since then moves, whatever the clocks say. A push-only sync that knows
 * nothing of a Book newer in the cloud records its own version, so that a later change here meets the cloud's; the first
 * sync that may download compares the contents.
 */
export function judgeTimes({ local, remote, known, direction }: BookPair): TimesVerdict {
    if (local === remote) return 'matched';
    if (!known) return direction === 'push-only' && remote > local ? 'assumeOwn' : 'read';
    const changedHere = local !== known.local;
    const listedAnew = remote !== known.remote;
    if (changedHere && listedAnew) return 'read';
    if (changedHere) return direction === 'pull-only' ? 'none' : 'upload';
    return listedAnew && direction !== 'push-only' ? 'read' : 'none';
}

/** Settles a pair {@link judgeTimes} could not, from both versions, each as `cleanBookForSync` returns it. */
export function judgeVersions({ local, remote, known, direction }: BookPair, here: Book, cloud: Book): VersionsVerdict {
    const canUpload = direction !== 'pull-only';
    // The listed time can differ from the version's own: cut to whole seconds by a server, or the server's clock for a Book without a time.
    if (cloud.lastActiveAt === local) return 'matched';
    if (known) {
        if (local === known.local && known.remote !== UNJUDGED_REMOTE) return 'download';
        if (cloud.lastActiveAt === known.local) return canUpload ? 'upload' : 'none';
    }

    const holdsCloud = holdsAllOf(here, cloud);
    if (!known && direction === 'push-only') return holdsCloud ? 'upload' : 'keepCloudThenUpload';

    const heldByCloud = holdsAllOf(cloud, here);
    if (!holdsCloud && !heldByCloud) return 'conflict';
    if (direction === 'push-only') return holdsCloud ? 'upload' : 'none';
    if (direction === 'pull-only') return heldByCloud ? 'download' : 'none';
    if (holdsCloud && heldByCloud) return local > remote ? 'upload' : 'download';
    return holdsCloud ? 'upload' : 'download';
}

/**
 * The time the deletion of a Book, asked for on this device at `deletedAt`, goes out with, over the version the cloud
 * lists at `remote`; `null` for a version this device has not seen, which the deletion spares. Without a baseline a
 * version newer than the deletion counts as not seen.
 */
export function deletionTime(deletedAt: number, remote: number, known: BookBaseline | undefined): number | null {
    // Not older than the version it deletes, which another device's clock may have put after it.
    if (known) return known.remote === remote ? Math.max(deletedAt, remote) : null;
    return remote > deletedAt ? null : deletedAt;
}

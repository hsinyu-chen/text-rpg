import type { Book } from '../../models/types';
import { contentOf, holdsAllOf, partsOf, type BookMark } from './book-containment';
import { REPLACED_HERE_REMOTE, UNJUDGED_REMOTE, type BookBaseline } from './sync-baseline.store';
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
    const replacedHere = known?.remote === REPLACED_HERE_REMOTE;
    if (known && !replacedHere) {
        if (local === known.local && known.remote !== UNJUDGED_REMOTE) return 'download';
        if (cloud.lastActiveAt === known.local) return canUpload ? 'upload' : 'none';
    }

    const holdsCloud = holdsAllOf(here, cloud);
    if (!known && direction === 'push-only') return holdsCloud ? 'upload' : 'keepCloudThenUpload';

    const heldByCloud = holdsAllOf(cloud, here);
    const matched = known?.matched;
    if (matched && !(holdsCloud && heldByCloud)) {
        // The side whose content is the one last matched changed its name or folder only, however much of the other's it lacks or has.
        if (contentOf(here) === matched.content) return direction === 'push-only' ? 'none' : 'download';
        if (!replacedHere && contentOf(cloud) === matched.content) return canUpload ? 'upload' : 'none';
        // One within the other that has less than they last matched with had something taken away, by a rewind or with a KB file.
        if (holdsCloud !== heldByCloud && partsOf(holdsCloud ? cloud : here) < matched.parts) return 'conflict';
    }
    if (!holdsCloud && !heldByCloud) return 'conflict';
    if (direction === 'push-only') return holdsCloud ? 'upload' : 'none';
    if (direction === 'pull-only') return heldByCloud ? 'download' : 'none';
    if (holdsCloud && heldByCloud) return local > remote ? 'upload' : 'download';
    return holdsCloud ? 'upload' : 'download';
}

/** What a player changes of a Book in the list, apart from its content. */
export type BookLabels = Pick<Book, 'name' | 'collectionId'>;

/** The labels of `kept`, the version whose content stays, with each one only `other` changed since the two sides `matched`. */
export function mergeLabels(matched: BookMark | undefined, kept: BookLabels, other: BookLabels): BookLabels {
    const pick = (label: keyof BookLabels) => (matched && kept[label] === matched[label] ? other : kept)[label];
    return { name: pick('name'), collectionId: pick('collectionId') };
}

/** A time for a version made now that must be later than both it is made from. */
export function timeAfter(local: number, remote: number): number {
    const now = Date.now();
    const latest = Math.max(local, remote);
    // Two devices with slow clocks that merge the same version must not give two different ones the same time.
    return now > latest ? now : latest + 1 + Math.floor(Math.random() * 1000);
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

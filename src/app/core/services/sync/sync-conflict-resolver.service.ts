import { Injectable, inject } from '@angular/core';
import type { Book } from '@app/core/models/types';
import { SessionService } from '../session.service';
import { errMsg } from './error.util';
import { ResourceAdapterRegistry } from './resource-adapter';
import type { SyncBaseline } from './sync-baseline.store';
import { writeToCloud, type BookConflict } from './sync-reconciler.service';
import type { SyncBackend, SyncDirection, SyncReport } from './sync.types';

/**
 * Settles the conflicts a reconcile detected, after it: this device's version of each Book is kept as a copy,
 * and the cloud's goes under the Book's own id, which other devices already hold it by.
 */
@Injectable({ providedIn: 'root' })
export class SyncConflictResolver {
    private readonly session = inject(SessionService);
    private readonly adapters = inject(ResourceAdapterRegistry);

    /**
     * Keeps both versions of each conflicting Book through {@link SessionService.keepBothVersions} and records its
     * baseline; a two-way sync also uploads the copy, a pull-only one leaves it on this device. A push-only sync
     * leaves both sides as they are. Counts, errors and what became of each conflict go into `report`; a Book that
     * changed since the listing is not in it, for the next sync to judge again.
     */
    async resolve(
        backend: SyncBackend, direction: SyncDirection, conflicts: readonly BookConflict[], baseline: SyncBaseline, report: SyncReport,
    ): Promise<void> {
        for (const conflict of conflicts) {
            if (direction === 'push-only') report.conflicts.push({ bookId: conflict.id, name: conflict.name, outcome: 'left' });
            else await this.keepBoth(backend, direction, conflict, baseline, report);
        }
    }

    private async keepBoth(
        backend: SyncBackend, direction: SyncDirection, conflict: BookConflict, baseline: SyncBaseline, report: SyncReport,
    ): Promise<void> {
        const { id, name, cloud } = conflict;
        let copy: Book | null;
        try {
            copy = await this.session.keepBothVersions(id, conflict.local, cloud?.book ?? null);
        } catch (e) {
            console.error(`[Sync] Failed to keep both versions of book ${id}`, e);
            report.errors.push({ resource: 'book', id, op: cloud ? 'download' : 'delete', message: errMsg(e) });
            return;
        }
        if (!copy) {
            console.log(`[Sync book ${id.slice(0, 8)}] changed here since the listing → conflict judged again next sync`);
            return;
        }
        if (cloud) {
            report.downloaded++;
            baseline.set(id, { local: cloud.book.lastActiveAt, remote: cloud.listedAt });
        } else {
            report.deleted++;
        }
        report.conflicts.push({ bookId: id, name, outcome: cloud ? 'kept' : 'deleted', copy: { id: copy.id, name: copy.name } });
        if (direction === 'two-way') await this.uploadCopy(backend, copy, baseline, report);
    }

    private async uploadCopy(backend: SyncBackend, copy: Book, baseline: SyncBaseline, report: SyncReport): Promise<void> {
        try {
            await writeToCloud(backend, this.adapters.get('book'), 'book', copy, baseline);
            report.uploaded++;
        } catch (e) {
            console.error(`[Sync] Failed to upload the conflict copy ${copy.id}`, e);
            report.errors.push({ resource: 'book', id: copy.id, op: 'upload', message: errMsg(e) });
        }
    }
}

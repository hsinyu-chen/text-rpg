import { ChangeDetectionStrategy, Component, WritableSignal, afterNextRender, computed, inject, signal } from '@angular/core';
import { Clipboard } from '@angular/cdk/clipboard';
import { FormsModule } from '@angular/forms';
import { MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTabsModule } from '@angular/material/tabs';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ScrollingModule } from '@angular/cdk/scrolling';
import { I18nService, TranslatePipe } from '@app/core/i18n';
import { S3SyncBackend } from '../s3-sync-backend';
import { RemoteEntry, SyncResource } from '../../sync.types';

type ViewerTab = 'book' | 'collection' | 'settings' | 'prompts';

function isResourceTab(tab: ViewerTab): tab is SyncResource {
    return tab === 'book' || tab === 'collection';
}

interface DisplayEntry extends RemoteEntry {
    /** Lazily populated from the JSON body's `name` field once fetched. */
    name?: string;
}

@Component({
    selector: 'app-s3-file-viewer-dialog',
    standalone: true,
    imports: [
        FormsModule,
        MatDialogModule,
        MatButtonModule,
        MatIconModule,
        MatTabsModule,
        MatProgressSpinnerModule,
        MatFormFieldModule,
        MatInputModule,
        ScrollingModule,
        TranslatePipe
    ],
    templateUrl: './s3-file-viewer-dialog.component.html',
    styleUrl: './s3-file-viewer-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class S3FileViewerDialogComponent {
    private s3 = inject(S3SyncBackend);
    private snackBar = inject(MatSnackBar);
    private clipboard = inject(Clipboard);
    private i18n = inject(I18nService);
    dialogRef = inject(MatDialogRef<S3FileViewerDialogComponent>);

    constructor() {
        afterNextRender(() => { void this.loadList('book'); });
    }

    activeTab = signal<ViewerTab>('book');
    bookEntries = signal<DisplayEntry[]>([]);
    collectionEntries = signal<DisplayEntry[]>([]);
    /**
     * Per-resource lookup of the entry signals above. Adding a new
     * SyncResource forces this object literal to grow, keeping all
     * dispatch sites exhaustive instead of relying on `'book' ? : `
     * ternaries that would silently misroute the new resource.
     */
    private readonly entriesByResource: Record<SyncResource, WritableSignal<DisplayEntry[]>> = {
        book: this.bookEntries,
        collection: this.collectionEntries
    };
    settingsContent = signal<string | null>(null);
    settingsModifiedAt = signal<number | null>(null);
    promptsContent = signal<string | null>(null);

    /** True for tabs that show a single JSON file rather than a list. */
    isSingleFileTab = computed(() => this.activeTab() === 'settings' || this.activeTab() === 'prompts');
    singleFileContent = computed(() =>
        this.activeTab() === 'settings' ? this.settingsContent()
        : this.activeTab() === 'prompts' ? this.promptsContent()
        : null
    );
    listLoading = signal(false);
    detailLoading = signal(false);
    selectedId = signal<string | null>(null);
    detailRaw = signal<string | null>(null);
    detailError = signal<string | null>(null);
    filter = signal('');

    currentEntries = computed<DisplayEntry[]>(() => {
        const tab = this.activeTab();
        const list = isResourceTab(tab) ? this.entriesByResource[tab]() : [];
        const q = this.filter().trim().toLowerCase();
        if (!q) return list;
        return list.filter(e => e.id.toLowerCase().includes(q) || (e.name?.toLowerCase().includes(q) ?? false));
    });

    detailPretty = computed(() => {
        const raw = this.detailRaw();
        if (!raw) return null;
        try {
            return JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
            return raw; // not JSON for some reason; show as-is
        }
    });

    /** Selected entry from the current list — exposes the metadata lastActiveAt that tells a sync whether the cloud's version changed. */
    detailEntry = computed<DisplayEntry | null>(() => {
        const id = this.selectedId();
        if (!id) return null;
        const tab = this.activeTab();
        const list = isResourceTab(tab) ? this.entriesByResource[tab]() : [];
        return list.find(e => e.id === id) ?? null;
    });

    /** Body's own lastActiveAt — parsed from raw JSON. May diverge from metadata if a write was partial / Drive→S3 carryover / restore raced. */
    detailBodyLastActive = computed<number | null>(() => {
        const raw = this.detailRaw();
        if (!raw) return null;
        try {
            const obj = JSON.parse(raw) as { lastActiveAt?: number; updatedAt?: number };
            const v = Number(obj.lastActiveAt ?? obj.updatedAt);
            return Number.isFinite(v) && v > 0 ? v : null;
        } catch {
            return null;
        }
    });

    /** True iff metadata lastActiveAt and body lastActiveAt disagree by more than 1s — sync lists by metadata, so it takes such a version for a changed one until it has read it. */
    detailLastActiveMismatch = computed<boolean>(() => {
        const meta = this.detailEntry()?.lastActiveAt;
        const body = this.detailBodyLastActive();
        if (meta == null || body == null) return false;
        return Math.abs(meta - body) > 1000;
    });

    async onTabChange(index: number): Promise<void> {
        const tab: ViewerTab = index === 0 ? 'book'
            : index === 1 ? 'collection'
            : index === 2 ? 'settings'
            : 'prompts';
        this.activeTab.set(tab);
        this.selectedId.set(null);
        this.detailRaw.set(null);
        this.detailError.set(null);
        this.filter.set('');
        if (tab === 'settings') {
            await this.loadSettings();
        } else if (tab === 'prompts') {
            await this.loadPrompts();
        } else if (isResourceTab(tab) && this.entriesByResource[tab]().length === 0) {
            await this.loadList(tab);
        }
    }

    // Lazy name hydration. We don't fetch every body upfront — that's a
    // ton of bandwidth on a list page that may never render those rows.
    // Instead the virtual scroll viewport tells us when its visible window
    // changes (`onScrolledIndexChange`); we enqueue the visible range plus
    // a small buffer and a fixed pool of 4 workers drains the queue.
    //
    // `done` tracks ids we've already attempted; an id never gets re-fetched
    // even if the row scrolls back into view. Reset on (re)load and refresh.
    private hydrationDone = new Map<SyncResource, Set<string>>();
    private hydrationQueue = new Map<SyncResource, Set<string>>();
    private hydrationActiveCount = 0;
    private static readonly HYDRATION_CONCURRENCY = 4;
    private static readonly HYDRATION_VIEWPORT_AHEAD = 24;
    private static readonly HYDRATION_VIEWPORT_BUFFER = 8;

    private async loadList(resource: SyncResource): Promise<void> {
        this.listLoading.set(true);
        try {
            await this.s3.initAsync();
            const entries = await this.s3.list(resource);
            entries.sort((a, b) => b.modifiedAt - a.modifiedAt);
            this.entriesByResource[resource].set(entries);
            // Reset hydration state for this resource and prime the first
            // viewport's worth of entries so the user sees names without
            // having to scroll first.
            this.hydrationDone.set(resource, new Set());
            this.hydrationQueue.set(resource, new Set());
            const initialIds = entries.slice(0, S3FileViewerDialogComponent.HYDRATION_VIEWPORT_AHEAD).map(e => e.id);
            this.enqueueHydration(resource, initialIds);
        } catch (e) {
            const errorMsg = (e as { message?: string })?.message || this.i18n.translate('sync.common.unknownError');
            this.snackBar.open(this.i18n.translate('sync.s3.viewer.failedList', { error: errorMsg }), this.i18n.translate('ui.CLOSE'), { duration: 5000 });
        } finally {
            this.listLoading.set(false);
        }
    }

    onScrolledIndexChange(start: number): void {
        const tab = this.activeTab();
        if (!isResourceTab(tab)) return;
        const list = this.entriesByResource[tab]();
        const buf = S3FileViewerDialogComponent.HYDRATION_VIEWPORT_BUFFER;
        const ahead = S3FileViewerDialogComponent.HYDRATION_VIEWPORT_AHEAD;
        const lo = Math.max(0, start - buf);
        const hi = Math.min(list.length, start + ahead + buf);
        const ids = list.slice(lo, hi).map(e => e.id);
        this.enqueueHydration(tab, ids);
    }

    private enqueueHydration(resource: SyncResource, ids: string[]): void {
        const done = this.hydrationDone.get(resource) ?? new Set<string>();
        const queue = this.hydrationQueue.get(resource) ?? new Set<string>();
        this.hydrationDone.set(resource, done);
        this.hydrationQueue.set(resource, queue);
        for (const id of ids) {
            if (done.has(id) || queue.has(id)) continue;
            queue.add(id);
        }
        this.kickHydrationWorkers(resource);
    }

    private kickHydrationWorkers(resource: SyncResource): void {
        while (this.hydrationActiveCount < S3FileViewerDialogComponent.HYDRATION_CONCURRENCY) {
            const queue = this.hydrationQueue.get(resource);
            if (!queue || queue.size === 0) return;
            const id = queue.values().next().value as string;
            queue.delete(id);
            const done = this.hydrationDone.get(resource);
            done?.add(id);
            this.hydrationActiveCount++;
            void this.fetchOneName(resource, id).finally(() => {
                this.hydrationActiveCount--;
                this.kickHydrationWorkers(resource);
            });
        }
    }

    private async fetchOneName(resource: SyncResource, id: string): Promise<void> {
        try {
            await this.s3.initAsync();
            const json = await this.s3.read(resource, id);
            const parsed = JSON.parse(json) as { name?: string };
            if (!parsed?.name) return;
            const target = this.entriesByResource[resource];
            const name = parsed.name;
            target.update(list => {
                const idx = list.findIndex(x => x.id === id);
                if (idx === -1) return list;
                const next = list.slice();
                next[idx] = { ...next[idx], name };
                return next;
            });
        } catch {
            // ignore per-entry name fetch failures; the row is still selectable
        }
    }

    async loadDetail(entry: DisplayEntry): Promise<void> {
        const tab = this.activeTab();
        if (tab !== 'book' && tab !== 'collection') return;
        this.selectedId.set(entry.id);
        this.detailRaw.set(null);
        this.detailError.set(null);
        this.detailLoading.set(true);
        try {
            await this.s3.initAsync();
            const raw = await this.s3.read(tab, entry.id);
            this.detailRaw.set(raw);
        } catch (e) {
            this.detailError.set((e as { message?: string })?.message || 'Read failed');
        } finally {
            this.detailLoading.set(false);
        }
    }

    private async loadSettings(): Promise<void> {
        this.detailLoading.set(true);
        this.detailError.set(null);
        try {
            await this.s3.initAsync();
            const content = await this.s3.readSettings();
            this.settingsContent.set(content);
        } catch (e) {
            this.detailError.set((e as { message?: string })?.message || 'Read failed');
        } finally {
            this.detailLoading.set(false);
        }
    }

    private async loadPrompts(): Promise<void> {
        this.detailLoading.set(true);
        this.detailError.set(null);
        try {
            await this.s3.initAsync();
            const content = await this.s3.readPrompts();
            this.promptsContent.set(content);
        } catch (e) {
            this.detailError.set((e as { message?: string })?.message || 'Read failed');
        } finally {
            this.detailLoading.set(false);
        }
    }

    async refresh(): Promise<void> {
        const tab = this.activeTab();
        if (tab === 'settings') {
            await this.loadSettings();
        } else if (tab === 'prompts') {
            await this.loadPrompts();
        } else {
            // Force re-list by clearing the cache for this resource.
            this.entriesByResource[tab].set([]);
            this.selectedId.set(null);
            this.detailRaw.set(null);
            await this.loadList(tab);
        }
    }

    copyDetail(): void {
        const text = this.isSingleFileTab() ? (this.singleFileContent() ?? '') : (this.detailPretty() ?? '');
        if (!text) return;
        if (this.clipboard.copy(text)) {
            this.snackBar.open(this.i18n.translate('sync.s3.viewer.copiedSnackbar'), this.i18n.translate('dialog.ok'), { duration: 1500 });
        } else {
            this.snackBar.open(this.i18n.translate('sync.s3.viewer.copyFailedSnackbar'), this.i18n.translate('ui.CLOSE'), { duration: 3000 });
        }
    }

    formatBytes(n: number | undefined): string {
        if (n === undefined) return '—';
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / 1024 / 1024).toFixed(2)} MB`;
    }

    formatDate(ms: number | null | undefined): string {
        if (!ms) return '—';
        const d = new Date(ms);
        return d.toLocaleString();
    }

    shortId(id: string): string {
        return id.length > 14 ? id.slice(0, 8) + '…' + id.slice(-4) : id;
    }

    trackById(_index: number, e: DisplayEntry): string {
        return e.id;
    }

    close(): void {
        this.dialogRef.close();
    }
}

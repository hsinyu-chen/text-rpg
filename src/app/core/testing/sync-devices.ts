import { EnvironmentInjector, Injectable, createEnvironmentInjector, inject, signal, type Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { vi } from 'vitest';
import type { BookBackup } from '../models/book-backup.types';
import type { Book, ChatMessage, Collection } from '../models/types';
import { I18nService } from '../i18n';
import { AppConfigStore } from '../services/app-config-store';
import { BookCopyService } from '../services/book-copy.service';
import { CacheManagerService } from '../services/cache-manager.service';
import { CollectionService } from '../services/collection.service';
import { CostService } from '../services/cost.service';
import { FileSystemService } from '../services/file-system.service';
import { GameStateService } from '../services/game-state.service';
import { KVStore } from '../services/kv/kv-store';
import { LastActiveBookStore } from '../services/last-active-book-store';
import { OpenBookUse } from '../services/open-book-use.service';
import { LLMProviderRegistryService } from '../services/llm-provider-registry.service';
import { SessionBookWriter } from '../services/session-book-writer.service';
import { SessionFileService } from '../services/session-file.service';
import { SessionService } from '../services/session.service';
import { BookRepository } from '../services/storage/book.repository';
import { ChatHistoryRepository } from '../services/storage/chat-history.repository';
import { CollectionRepository } from '../services/storage/collection.repository';
import { FileRepository } from '../services/storage/file.repository';
import type { RowUpdate } from '../services/storage/idb-bootstrap.service';
import { AutoSyncNoticeService } from '../services/sync/auto-sync-notice.service';
import { AutoSyncScheduler } from '../services/sync/auto-sync-scheduler.service';
import type { BlobListEntry, BlobMeta, BlobReadResult, BlobStore } from '../services/sync/blob-store';
import { BookBackupRepository, bookBackupKey } from '../services/sync/book-backup.repository';
import { BookBackupService } from '../services/sync/book-backup.service';
import type { BookMark } from '../services/sync/book-containment';
import { cleanBookForSync, cleanCollectionForSync } from '../services/sync/clean.util';
import { SLASH_TOMBSTONE_LAYOUT } from '../services/sync/domain/tombstone-repository';
import { GenericSyncBackend } from '../services/sync/generic-sync-backend';
import { LOCATION_KEY, META_LAST_ACTIVE, entryDirPrefix, entryPath } from '../services/sync/layout/sync-paths';
import { PromptCloudSyncService } from '../services/sync/prompt-cloud-sync.service';
import { ResourceAdapterRegistry } from '../services/sync/resource-adapter';
import { SnapshotService } from '../services/sync/snapshot.service';
import { SyncBackendResolver } from '../services/sync/sync-backend-resolver.service';
import { SyncBaselineStore, type BookBaseline, type SyncBaseline } from '../services/sync/sync-baseline.store';
import { SyncConflictResolver } from '../services/sync/sync-conflict-resolver.service';
import { SyncReconciler, type ReconcileResult } from '../services/sync/sync-reconciler.service';
import { SyncService } from '../services/sync/sync.service';
import type { SyncBackend, SyncBackendId, SyncConflict, SyncDirection, SyncReport, SyncResource } from '../services/sync/sync.types';
import { SyncTombstoneTracker } from '../services/sync/tombstone-tracker.service';
import { InMemoryKVStore } from './in-memory-kv-store';

/** What the key of the baselines of every location begins with. */
const BASELINE_KEYS = 'sync_baseline_';

export function buildBook(id: string, overrides: Partial<Book> = {}): Book {
    return cleanBookForSync({ id, name: id, collectionId: 'root', createdAt: 1, ...overrides });
}

/** Everything a player would miss of `book`: each message's text and summary, and each `|`-separated part of its files. */
export function textsOf(book: Book): string[] {
    return [
        ...book.messages.flatMap(m => (m.summary ? [m.content, m.summary] : [m.content])),
        ...book.files.flatMap(f => f.content.split('|')),
    ];
}

/** A cloud's files in memory. */
export class FakeBlobStore implements BlobStore {
    /** The kind of source a device syncs with it as. */
    backendId: SyncBackendId = 's3';
    readonly files = new Map<string, { text: string; meta: BlobMeta; modifiedAt: number }>();
    /** What a listing shows of the metadata stored. */
    listedMeta: (meta: BlobMeta) => BlobMeta = meta => meta;
    /** Awaited before a read or a write of a Book touches the files; one that rejects fails it. A copy inside the cloud is neither. */
    beforeRead: (() => Promise<void>) | null = null;
    beforeWrite: (() => Promise<void>) | null = null;
    /** Awaited after a write of a Book has landed; one that rejects loses only the answer. */
    afterWrite: (() => Promise<void>) | null = null;

    async list(prefix: string): Promise<BlobListEntry[]> {
        return [...this.files].filter(([path]) => path.startsWith(prefix))
            .map(([path, f]) => ({ path, meta: this.listedMeta(f.meta), modifiedAt: f.modifiedAt }));
    }

    async listFolders(prefix: string): Promise<string[]> {
        const inside = [...this.files.keys()].filter(path => path.startsWith(prefix));
        return [...new Set(inside.map(path => path.slice(prefix.length).split('/')[0]))];
    }

    async read(path: string): Promise<BlobReadResult> {
        if (path.startsWith('books/')) await this.beforeRead?.();
        const file = this.files.get(path);
        if (!file) throw new Error(`${path} not found`);
        return { ...file };
    }

    async write(path: string, text: string, meta: BlobMeta = {}): Promise<void> {
        const ofBook = path.startsWith('books/');
        if (ofBook) await this.beforeWrite?.();
        this.files.set(path, { text, meta, modifiedAt: Date.now() });
        if (ofBook) await this.afterWrite?.();
    }

    async remove(path: string): Promise<void> { this.files.delete(path); }

    async removeFolder(folder: string): Promise<void> {
        for (const path of [...this.files.keys()]) if (path.startsWith(`${folder}/`)) this.files.delete(path);
    }

    async copy(srcPath: string, dstPath: string): Promise<void> {
        const file = this.files.get(srcPath);
        if (!file) throw new Error(`${srcPath} not found`);
        this.files.set(dstPath, { ...file, modifiedAt: Date.now() });
    }

    async exists(path: string): Promise<boolean> { return this.files.has(path); }

    book(id: string): Book | undefined {
        const file = this.files.get(entryPath('book', id));
        return file && JSON.parse(file.text) as Book;
    }

    putBook(book: Book, listedAt = book.lastActiveAt): void {
        this.files.set(entryPath('book', book.id), { text: JSON.stringify(book), meta: { [META_LAST_ACTIVE]: String(listedAt) }, modifiedAt: Date.now() });
    }

    books(): Book[] {
        return [...this.files].filter(([path]) => path.startsWith('books/')).map(([, file]) => JSON.parse(file.text) as Book);
    }

    /** Has the Book, or the Collection, `id` deleted at `deletedAt` by another device. */
    putTombstone(id: string, deletedAt: number, resource: SyncResource = 'book'): void {
        this.files.set(SLASH_TOMBSTONE_LAYOUT.pathFor(resource, id, deletedAt), { text: '', meta: {}, modifiedAt: Date.now() });
    }

    collection(id: string): Collection | undefined {
        const file = this.files.get(entryPath('collection', id));
        return file && JSON.parse(file.text) as Collection;
    }
}

function backendOver(blob: FakeBlobStore): SyncBackend {
    return new GenericSyncBackend({
        id: blob.backendId, label: 'Fake', authActionLabel: '', supportsBackgroundSync: true, blob,
        lifecycle: {
            isReady: () => true, isAuthenticated: () => true, authenticate: async () => undefined, initAsync: async () => undefined, configFingerprint: () => 'fake',
        },
        entryPathFor: entryPath, entryDirPrefix, tombstoneLayout: SLASH_TOMBSTONE_LAYOUT,
    });
}

/** Stores what `clean` returns of `row`, and returns it. */
function putRow<T extends { id: string }>(rows: Map<string, T>, clean: (row: T) => T, row: T): T {
    const cleaned = structuredClone(clean(row));
    rows.set(cleaned.id, cleaned);
    return cleaned;
}

/** An object store over a Map; each call is one transaction, as nothing in it awaits. */
function rowsOver<T extends { id: string }>(rows: Map<string, T>, clean: (row: T) => T) {
    const save = (row: T): T => putRow(rows, clean, row);
    return {
        list: async () => structuredClone([...rows.values()]),
        get: async (id: string) => structuredClone(rows.get(id)),
        save: async (row: T) => { save(row); },
        update: async (id: string, next: (stored: T | undefined) => T | null): Promise<RowUpdate<T>> => {
            const stored = structuredClone(rows.get(id));
            const row = next(stored);
            return row === null ? { written: null, stored } : { written: save(row) };
        },
        delete: async (id: string) => { rows.delete(id); },
        deleteIf: async (id: string, matches: (stored: T) => boolean) => {
            const stored = rows.get(id);
            if (!stored || !matches(stored)) return undefined;
            rows.delete(id);
            return stored;
        },
    };
}

/** `books_store` over a Map. */
function bookRepositoryOver(books: Map<string, Book>) {
    const save = (book: Book): Book => putRow(books, cleanBookForSync, book);
    const repository: Pick<BookRepository, 'list' | 'get' | 'save' | 'update' | 'replaceKeepingCopy' | 'delete' | 'deleteIf'> = {
        ...rowsOver(books, cleanBookForSync),
        replaceKeepingCopy: async (id, expected, incoming, copyOf) => {
            const stored = structuredClone(books.get(id));
            if (stored?.lastActiveAt !== expected) return null;
            const copy = save(copyOf(stored));
            if (incoming) save({ ...incoming, id });
            else books.delete(id);
            return copy;
        },
    };
    return repository;
}

/** `book_backups_store` over a Map. */
function backupRepositoryOver(backups: Map<string, BookBackup>, ever: BookBackup[]): Pick<BookBackupRepository, keyof BookBackupRepository> {
    return {
        put: async backup => {
            const stored = structuredClone(backup);
            backups.set(bookBackupKey(backup.bookId, backup.replacedAt), stored);
            ever.push(stored);
        },
        get: async key => backups.get(key),
        keys: async () => [...backups.keys()],
        mapAll: async map => [...backups.values()].map(map),
        delete: async key => { backups.delete(key); },
    };
}

/** The sync of a build that only compares times: the newer one replaces the other, a deletion removes what is not newer than it. */
@Injectable()
export class TimeOnlyReconciler implements Pick<SyncReconciler, 'reconcileAll'> {
    private readonly tombstones = inject(SyncTombstoneTracker);
    private readonly adapters = inject(ResourceAdapterRegistry);

    async reconcileAll(backend: SyncBackend, direction: SyncDirection): Promise<ReconcileResult> {
        const totals: SyncReport = { uploaded: 0, downloaded: 0, deleted: 0, errors: [], conflicts: [] };
        const downloadedBookIds = new Set<string>();
        const deletedBookIds = new Set<string>();
        const adapter = this.adapters.get('book');
        const local = new Map((await adapter.list()).map(b => [b.id, b]));
        const remote = new Map((await backend.list('book')).map(r => [r.id, r.lastActiveAt]));
        const timeHere = (id: string) => { const b = local.get(id); return b ? adapter.timestampOf(b) : -Infinity; };
        const timeThere = (id: string) => remote.get(id) ?? -Infinity;
        const settled = new Set<string>();

        if (direction !== 'pull-only') {
            for (const { id, deletedAt } of this.tombstones.read('book')) {
                settled.add(id);
                await backend.writeTombstone('book', id, deletedAt);
                if (remote.delete(id)) await backend.remove('book', id);
            }
            this.tombstones.write('book', []);
        }
        if (direction !== 'push-only') {
            for (const { id, deletedAt } of await backend.listTombstones('book')) {
                if (settled.has(id) || Math.max(timeHere(id), timeThere(id)) > deletedAt) continue;
                settled.add(id);
                if (local.has(id)) {
                    await adapter.deleteOver(id, timeHere(id));
                    local.delete(id);
                    deletedBookIds.add(id);
                }
                if (direction === 'two-way' && remote.delete(id)) await backend.remove('book', id);
            }
        }
        for (const id of new Set([...local.keys(), ...remote.keys()])) {
            const here = local.get(id);
            if (settled.has(id) || timeHere(id) === timeThere(id)) continue;
            if (here && timeHere(id) > timeThere(id)) {
                if (direction === 'pull-only') continue;
                const { json, lastActiveAt } = adapter.serialize(here);
                await backend.write('book', id, json, lastActiveAt);
                totals.uploaded++;
            } else if (direction !== 'push-only') {
                await adapter.applyRemoteOver(adapter.parseRemote(id, await backend.read('book', id)), here ? timeHere(id) : null);
                downloadedBookIds.add(id);
                totals.downloaded++;
            }
        }
        return { totals, downloadedBookIds, deletedBookIds, conflicts: [] };
    }
}

class DeviceKVStore extends InMemoryKVStore {
    /** While set, baselines are not stored, as when the app stops right before storing one. */
    losesBaselines = false;

    override set(key: string, value: string): void {
        if (this.losesBaselines && key.startsWith(BASELINE_KEYS)) throw new Error('stopped');
        super.set(key, value);
    }
}

export interface DeviceOptions {
    /** How far this device's clock is ahead. */
    readonly skew?: number;
    /** A build that only compares times. */
    readonly old?: boolean;
    readonly direction?: SyncDirection;
    /** More services of its app, or others in place of the ones here; called at each start. */
    readonly providers?: () => Provider[];
}

/** Every device, cloud and clock of one test; `Date.now()` is the clock of the device acting. */
export class SyncWorld {
    readonly devices: SyncDevice[] = [];
    readonly clouds: FakeBlobStore[] = [];
    readonly cloud = this.addCloud();
    private now = 1_000_000;
    private skew = 0;
    private ids = 0;

    constructor() {
        vi.spyOn(Date, 'now').mockImplementation(() => this.now + this.skew);
    }

    tick(ms = 10): void { this.now += ms; }

    nextId(): string { return `m${++this.ids}`; }

    addCloud(): FakeBlobStore {
        const cloud = new FakeBlobStore();
        this.clouds.push(cloud);
        return cloud;
    }

    device(name: string, options: DeviceOptions = {}): SyncDevice {
        const device = new SyncDevice(this, name, options);
        this.devices.push(device);
        return device;
    }

    /** Another tab of `device`, over the same stores. */
    tab(device: SyncDevice): SyncDevice {
        return new SyncDevice(this, `${device.name}, another tab`, { skew: device.skew }, device);
    }

    /** Runs `work` on the clock of a device `skew` ahead; a device acting inside another's sync gives the clock back. */
    async at<T>(skew: number, work: () => T | Promise<T>): Promise<T> {
        const before = this.skew;
        this.skew = skew;
        try {
            return await work();
        } finally {
            this.skew = before;
        }
    }

    /** Every text in some Book, on a device or in a cloud, and every version ever kept, those dropped as beyond the limits too. */
    texts(): Set<string> {
        return new Set([
            ...this.devices.flatMap(d => [...d.books.values(), ...d.everKept.map(k => k.book)]),
            ...this.clouds.flatMap(c => c.books()),
        ].flatMap(textsOf));
    }

    lost(texts: Iterable<string>): string[] {
        const held = this.texts();
        return [...texts].filter(text => !held.has(text));
    }
}

/** One device: its own local stores under the real session, sync service, reconciler, conflict resolver, baselines, kept versions and snapshots. */
export class SyncDevice {
    readonly books: Map<string, Book>;
    readonly collections: Map<string, Collection>;
    readonly kept: Map<string, BookBackup>;
    /** Every version kept so far, those dropped as beyond the limits too. */
    readonly everKept: BookBackup[];
    readonly kv: DeviceKVStore;
    readonly notices: SyncConflict[] = [];
    readonly errors: string[] = [];
    /** What a turn in the session does not tell: a dialog is open. */
    dialogOpen = false;
    /** The file agent runs. */
    agentRuns = false;
    direction: SyncDirection;
    cloud: FakeBlobStore;
    readonly skew: number;
    private readonly providers: () => Provider[];
    private injector!: EnvironmentInjector;

    /** With `sharing`, over the stores of that device. */
    constructor(private readonly world: SyncWorld, readonly name: string, options: DeviceOptions, sharing?: SyncDevice) {
        this.books = sharing?.books ?? new Map<string, Book>();
        this.collections = sharing?.collections ?? new Map<string, Collection>();
        this.kept = sharing?.kept ?? new Map<string, BookBackup>();
        this.everKept = sharing?.everKept ?? [];
        this.kv = sharing?.kv ?? new DeviceKVStore();
        this.direction = options.direction ?? 'two-way';
        this.skew = options.skew ?? 0;
        this.providers = options.providers ?? (() => []);
        this.cloud = world.cloud;
        this.start(options.old ?? false);
    }

    /** Starts the app again on what is stored, as the `old` build or the current one. */
    start(old = false): void {
        this.injector = createEnvironmentInjector([
            SyncService, AutoSyncNoticeService, SyncConflictResolver, SyncBaselineStore, ResourceAdapterRegistry, SyncTombstoneTracker,
            BookBackupService, BookCopyService, SessionService, SessionBookWriter, SnapshotService, CollectionService,
            { provide: SyncReconciler, useClass: old ? TimeOnlyReconciler : SyncReconciler },
            { provide: KVStore, useValue: this.kv },
            { provide: OpenBookUse, useValue: {
                isRunning: () => this.agentRuns || this.status() === 'generating',
                isInUse: () => this.dialogOpen || this.agentRuns || this.status() === 'generating',
            } },
            { provide: BookRepository, useValue: bookRepositoryOver(this.books) },
            { provide: CollectionRepository, useValue: rowsOver(this.collections, cleanCollectionForSync) },
            { provide: BookBackupRepository, useValue: backupRepositoryOver(this.kept, this.everKept) },
            { provide: SyncBackendResolver, useValue: { activeBackendId: () => this.cloud.backendId, getActiveBackend: async () => backendOver(this.cloud) } },
            { provide: AutoSyncScheduler, useValue: { register: vi.fn(), notifySyncCompleted: vi.fn(), cancel: vi.fn(), activeDirection: () => this.direction, recordRun: vi.fn() } },
            { provide: PromptCloudSyncService, useValue: { registerBackendResolver: vi.fn() } },
            { provide: GameStateService, useValue: sessionMemory() },
            { provide: FileRepository, useValue: { save: async () => undefined, clear: async () => undefined } },
            { provide: ChatHistoryRepository, useValue: {
                saveMessages: async () => undefined, saveSunkUsage: async () => undefined, deleteMessages: async () => undefined, deleteSunkUsage: async () => undefined,
            } },
            { provide: LLMProviderRegistryService, useValue: { getActiveModelId: () => '', getActiveModels: () => [] } },
            { provide: CacheManagerService, useValue: { resetCacheState: vi.fn(), startStorageTimer: vi.fn() } },
            { provide: LastActiveBookStore, useValue: { id: signal(null), set: vi.fn() } },
            { provide: MatSnackBar, useValue: { open: vi.fn() } },
            { provide: I18nService, useValue: { translate: (key: string, p?: Record<string, string>) => (key === 'ui.CONFLICT_COPY_NAME' ? `${p?.['name']} (copy)` : key) } },
            ...[CostService, FileSystemService, AppConfigStore, SessionFileService].map(token => ({ provide: token, useValue: {} })),
            ...this.providers(),
        ], TestBed.inject(EnvironmentInjector));
    }

    get app(): EnvironmentInjector { return this.injector; }
    get session(): SessionService { return this.injector.get(SessionService); }
    get sync(): SyncService { return this.injector.get(SyncService); }
    get pending(): SyncTombstoneTracker { return this.injector.get(SyncTombstoneTracker); }
    status(): string { return this.injector.get(GameStateService).status(); }

    /** More services of the app running now, over the ones here. */
    extend(providers: readonly Provider[]): EnvironmentInjector { return createEnvironmentInjector([...providers], this.injector); }

    /** The times of the baseline of `bookId`; what it was matched as is in {@link matchedAs}. */
    baseline(bookId: string): BookBaseline | undefined {
        const known = this.baselines().get(bookId);
        return known && { local: known.local, remote: known.remote };
    }

    matchedAs(bookId: string): BookMark | undefined {
        return this.baselines().get(bookId)?.matched;
    }

    /** Has this device have matched the Book with the cloud it syncs with, which gets an id when it has none. */
    setBaseline(bookId: string, baseline: BookBaseline): void {
        if (!this.cloud.files.has(LOCATION_KEY)) this.cloud.files.set(LOCATION_KEY, { text: '{"id":"location"}', meta: {}, modifiedAt: 0 });
        this.baselines().set(bookId, baseline);
    }

    /** Has this device have matched nothing with any cloud. */
    forgetBaselines(): void {
        for (const key of this.kv.keys()) if (key.startsWith(BASELINE_KEYS)) this.kv.remove(key);
    }

    /** Those of the cloud it syncs with. */
    private baselines(): SyncBaseline {
        const file = this.cloud.files.get(LOCATION_KEY);
        return this.injector.get(SyncBaselineStore).open(this.cloud.backendId, file ? (JSON.parse(file.text) as { id: string }).id : null);
    }

    book(id: string): Book {
        const book = this.books.get(id);
        if (!book) throw new Error(`${this.name} has no Book ${id}`);
        return book;
    }

    texts(id: string): string[] { return textsOf(this.book(id)); }

    copies(): Book[] { return [...this.books.values()].filter(b => b.name.includes('(copy)')); }

    put(book: Book): void { this.books.set(book.id, book); }

    create(id: string, texts: readonly string[] = []): Promise<void> {
        return this.act(() => this.put(buildBook(id, {
            lastActiveAt: Date.now(), messages: texts.map(text => this.message(text)), files: [{ name: 'kb.md', content: 'kb' }],
        })));
    }

    /** Changes a stored Book now, as another tab does. */
    change(id: string, edit: (book: Book) => void): Promise<void> {
        return this.act(() => {
            const book = structuredClone(this.book(id));
            edit(book);
            this.put({ ...book, lastActiveAt: Date.now() });
        });
    }

    /** A turn saying `text`: through the session when the Book is open, in the stored Book otherwise. */
    play(id: string, text: string): Promise<void> {
        if (this.session.currentBookId() !== id) return this.change(id, book => { book.messages.push(this.message(text)); });
        return this.act(() => {
            this.type(text);
            return this.session.saveCurrentSessionToBook();
        });
    }

    /** Adds `text` to the open session, saving nothing, as a turn that was stopped. */
    type(text: string): void {
        this.injector.get(GameStateService).messages.update(messages => [...messages, this.message(text)]);
    }

    regenerate(id: string, text: string): Promise<void> {
        return this.change(id, book => { book.messages.splice(-1, 1, this.message(text)); });
    }

    editFile(id: string, text: string): Promise<void> {
        return this.change(id, book => { book.files[0].content += `|${text}`; });
    }

    /** The last `count` messages taken away, as {@link play} adds one. */
    rewind(id: string, count = 1): Promise<void> {
        if (this.session.currentBookId() !== id) return this.change(id, book => { book.messages.splice(-count); });
        return this.act(() => {
            this.injector.get(GameStateService).messages.update(messages => messages.slice(0, -count));
            return this.session.saveCurrentSessionToBook();
        });
    }

    rename(id: string, name: string): Promise<void> { return this.act(() => this.session.renameBook(id, name)); }

    /** Moves the Book to the Collection `collectionId`, made on this device when there is none. */
    async move(id: string, collectionId: string): Promise<void> {
        if (!this.collections.has(collectionId)) await this.nameCollection(collectionId, collectionId);
        await this.act(() => this.session.moveBook(id, collectionId));
    }

    summarize(id: string, text: string): Promise<void> {
        return this.change(id, book => { book.messages[0].summary = text; });
    }

    open(id: string): Promise<void> { return this.act(() => this.session.loadBook(id, false)); }

    remove(id: string): Promise<void> {
        return this.act(() => {
            this.pending.track('book', id);
            this.books.delete(id);
        });
    }

    async runSync(direction: SyncDirection = this.direction): Promise<SyncReport> {
        const report = await this.act(() => this.sync.syncAll(direction));
        this.notices.push(...report.conflicts);
        this.errors.push(...report.errors.map(e => `${e.op} ${e.id}: ${e.message}`));
        return report;
    }

    /** Puts a Collection here as of now. */
    nameCollection(id: string, name: string): Promise<void> {
        return this.act(() => { this.collections.set(id, { id, name, createdAt: 1, updatedAt: Date.now() }); });
    }

    /** A snapshot of the cloud; resolves its id. */
    async snapshot(): Promise<string> {
        const { id } = await this.act(() => this.injector.get(SnapshotService).manualSnapshot());
        return id;
    }

    /** Runs `work` on this device's clock. */
    act<T>(work: () => T | Promise<T>): Promise<T> {
        return this.world.at(this.skew, work);
    }

    private message(text: string): ChatMessage {
        return { id: this.world.nextId(), role: 'model', content: text };
    }
}

/** The part of `GameStateService` the session reads and writes. */
function sessionMemory() {
    return {
        loadedFiles: signal(new Map<string, string>()),
        fileTokenCounts: signal(new Map<string, number>()),
        messages: signal<ChatMessage[]>([]),
        sunkUsageHistory: signal<unknown[]>([]),
        status: signal('idle'),
        tokenUsage: signal({ freshInput: 0, cached: 0, output: 0, total: 0 }),
        historyStorageUsageAccumulated: signal(0),
        storageUsageAccumulated: signal(0),
        estimatedKbTokens: signal(0),
        kbCacheTokens: signal(0),
        kbCacheName: signal<string | null>(null),
        kbCacheExpireTime: signal<number | null>(null),
        kbCacheHash: signal<string | null>(null),
        lastTurnUsage: signal<unknown>(null),
        lastTurnCost: signal(0),
        pendingActAdvance: signal(false),
        hasHunkValidationError: signal(false),
        hasStatsYaml: signal(false),
        activeProfileCompat: signal('current'),
        systemInstructionCache: signal(''),
        currentKbHash: signal(''),
        isContextInjected: false,
    };
}

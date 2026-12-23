import { describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Subject, of, type Observable } from 'rxjs';
import { I18nService } from '@app/core/i18n';
import type { Book, Collection } from '@app/core/models/types';
import { AgentBookJumperService, type BookJumpRequest } from '@app/core/services/agent-hints/agent-book-jumper.service';
import { CollectionService } from '@app/core/services/collection.service';
import { CostService } from '@app/core/services/cost.service';
import { DialogService } from '@app/core/services/dialog.service';
import { GameEngineService } from '@app/core/services/game-engine.service';
import { GameStateService } from '@app/core/services/game-state.service';
import { LLMProviderRegistryService } from '@app/core/services/llm-provider-registry.service';
import { LoadingService } from '@app/core/services/loading.service';
import { SessionService } from '@app/core/services/session.service';
import { BookRepository } from '@app/core/services/storage/book.repository';
import { AutoSyncScheduler } from '@app/core/services/sync/auto-sync-scheduler.service';
import { SyncBackendResolver } from '@app/core/services/sync/sync-backend-resolver.service';
import { SyncService } from '@app/core/services/sync/sync.service';
import type { SyncReport } from '@app/core/services/sync/sync.types';
import { SyncTombstoneTracker } from '@app/core/services/sync/tombstone-tracker.service';
import { BookListComponent } from './book-list.component';

const BOOK: Book = {
    id: 'b1',
    name: 'Act 1',
    collectionId: 'root',
    createdAt: 1,
    lastActiveAt: 1,
    preview: '',
    messages: [],
    files: [],
    stats: {
        tokenUsage: { freshInput: 0, cached: 0, output: 0, total: 0 },
        estimatedCost: 0,
        historyStorageUsage: 0,
        sunkUsageHistory: [],
        kbStorageUsageAcc: 0,
        kbCacheName: null,
        kbCacheExpireTime: null,
        kbCacheTokens: 0,
        estimatedKbTokens: 0,
        kbCacheHash: null,
    },
};

const REPORT: SyncReport = { uploaded: 1, downloaded: 2, deleted: 0, errors: [], conflicts: [] };

function setup(syncBackends: Partial<SyncBackendResolver> = { activeBackendLabel: signal('S3-compatible') }, report?: SyncReport) {
    const session = {
        currentBookId: signal<string | null>(null),
        deleteBook: vi.fn<(id: string) => Promise<void>>(async () => undefined),
        loadBook: vi.fn<(id: string) => Promise<void>>(async () => undefined),
        renameBook: vi.fn<(id: string, name: string) => Promise<void>>(async () => undefined),
    };
    const dialog = {
        confirm: vi.fn<(message: string) => Promise<boolean>>(async () => true),
        alert: vi.fn<(message: string, title?: string) => Promise<void>>(async () => undefined),
    };
    const tombstones = { track: vi.fn() };
    const collections = {
        load: async () => undefined,
        remove: vi.fn<(id: string) => Promise<void>>(async () => undefined),
        collections: signal<Collection[]>([]),
    };
    const jumps = signal<BookJumpRequest | null>(null);
    const snackBar = { open: vi.fn() };
    const matDialog = { open: vi.fn((): { afterClosed: () => Observable<string | undefined> } => ({ afterClosed: () => of(undefined) })) };
    const bookRepo = { list: vi.fn<() => Promise<Book[]>>(async () => [BOOK]) };
    const autoSync = { lastSyncAt: signal(0) };
    const syncAll = async () => {
        autoSync.lastSyncAt.update(at => at + 1);
        return report;
    };
    const translate = (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key);
    TestBed.configureTestingModule({
        providers: [
            { provide: SessionService, useValue: session },
            { provide: DialogService, useValue: dialog },
            { provide: SyncTombstoneTracker, useValue: tombstones },
            { provide: I18nService, useValue: { currentLang: signal('en'), translate } },
            { provide: BookRepository, useValue: bookRepo },
            { provide: CollectionService, useValue: collections },
            { provide: CostService, useValue: { displayCurrency: signal('USD'), displayRate: signal(1) } },
            { provide: AgentBookJumperService, useValue: { request: jumps } },
            { provide: GameEngineService, useValue: {} },
            { provide: GameStateService, useValue: { isBusy: signal(false) } },
            { provide: LLMProviderRegistryService, useValue: {} },
            { provide: MatDialog, useValue: matDialog },
            { provide: LoadingService, useValue: { show: vi.fn(), hide: vi.fn() } },
            { provide: MatSnackBar, useValue: snackBar },
            { provide: SyncService, useValue: { syncAll } },
            { provide: AutoSyncScheduler, useValue: autoSync },
            { provide: SyncBackendResolver, useValue: syncBackends },
        ],
    });
    const component = TestBed.runInInjectionContext(() => new BookListComponent());
    const reload = vi.spyOn(component, 'loadBooks').mockResolvedValue(undefined);
    return { component, session, dialog, tombstones, collections, jumps, snackBar, matDialog, bookRepo, autoSync, reload };
}

describe('BookListComponent — the sync source it names', () => {
    it('names the active sync source as the resolver does', () => {
        const s = setup({ activeBackendLabel: signal('Local Folder') });

        expect(s.component.syncBackendLabel()).toBe('Local Folder');
    });
});

describe('BookListComponent — deleting a Book', () => {
    describe('a Book naming a server cache', () => {
        const cached: Book = { ...BOOK, stats: { ...BOOK.stats, kbCacheName: 'cache' } };

        it('is deleted after one confirm', async () => {
            const s = setup();

            await s.component.deleteBook(cached, new Event('click'));

            expect(s.dialog.confirm).toHaveBeenCalledOnce();
            expect(s.session.deleteBook).toHaveBeenCalledExactlyOnceWith(BOOK.id);
        });

        it('is not deleted when the confirm is cancelled', async () => {
            const s = setup();
            s.dialog.confirm.mockResolvedValueOnce(false);

            await s.component.deleteBook(cached, new Event('click'));

            expect(s.dialog.confirm).toHaveBeenCalledOnce();
            expect(s.tombstones.track).not.toHaveBeenCalled();
            expect(s.session.deleteBook).not.toHaveBeenCalled();
            expect(s.reload).not.toHaveBeenCalled();
        });
    });
});

describe('BookListComponent — deleting a collection', () => {
    const collection: Collection = { id: 'c1', name: 'Tales', createdAt: 1, updatedAt: 1 };

    it('has the next sync delete it in the cloud', async () => {
        const s = setup();

        await s.component.removeCollection(collection, new Event('click'));

        expect(s.collections.remove).toHaveBeenCalledExactlyOnceWith('c1');
        expect(s.tombstones.track).toHaveBeenCalledExactlyOnceWith('collection', 'c1');
    });

    it('leaves it in the cloud when it is refused here, telling why', async () => {
        const s = setup();
        s.collections.remove.mockRejectedValueOnce(new Error('not empty'));

        await s.component.removeCollection(collection, new Event('click'));

        expect(s.tombstones.track).not.toHaveBeenCalled();
        expect(s.dialog.alert).toHaveBeenCalledExactlyOnceWith('not empty');
    });
});

describe('BookListComponent — a Book whose collection is not on this device', () => {
    const root: Collection = { id: 'root', name: 'Root', createdAt: 1, updatedAt: 1 };
    const tales: Collection = { id: 'c1', name: 'Tales', createdAt: 2, updatedAt: 2 };
    const lost: Book = { ...BOOK, id: 'b2', collectionId: 'c1', createdAt: 2 };

    async function setupLost() {
        const s = setup();
        // The constructor's load ends first, so that it does not replace the Books set here.
        await new Promise<void>(resolve => setTimeout(resolve));
        s.collections.collections.set([root]);
        s.component.books.set([BOOK, lost]);
        const listed = () => s.component.bookGroups().map(g => [g.collection.id, ...g.books.map(b => b.id)]);
        return { ...s, listed };
    }

    it('is listed under the root one, as stored, until its own is there again', async () => {
        const s = await setupLost();

        expect(s.listed()).toEqual([['root', 'b2', 'b1']]);
        expect(s.component.bookGroups()[0].books[0]).toBe(lost);

        s.collections.collections.set([root, tales]);
        expect(s.listed()).toEqual([['root', 'b1'], ['c1', 'b2']]);
    });

    it('has the root one marked and open while it is the open Book, then its own', async () => {
        const s = await setupLost();
        s.session.currentBookId.set('b2');

        expect(s.component.activeCollectionId()).toBe('root');
        expect(s.component.isExpanded('root')).toBe(true);

        s.collections.collections.set([root, tales]);
        expect(s.component.activeCollectionId()).toBe('c1');
        expect(s.component.isExpanded('c1')).toBe(true);
    });

    it('is shown under the root one when a link leads to it', async () => {
        const s = await setupLost();
        s.component.toggleCollection('root');
        expect(s.component.isExpanded('root')).toBe(false);

        s.jumps.set({ kind: 'book', id: 'b2', action: null, tick: 1 });
        TestBed.tick();

        expect(s.component.isExpanded('root')).toBe(true);
    });
});

describe('BookListComponent — the result of a manual sync', () => {
    const backends = { activeBackendLabel: signal('S3-compatible'), activeBackendId: signal('s3' as const), isReady: () => true };
    const conflicts: SyncReport['conflicts'] = [{ bookId: 'b1', name: 'Act 1', outcome: 'kept', copy: { id: 'c1', name: 'Act 1 (copy)' } }];
    const told = 'sync.conflicts.keptOne {"name":"Act 1","copy":"Act 1 (copy)"}';

    it.each<[string, Partial<SyncReport>, RegExp, object]>([
        ['closes by itself without conflicts', {}, /^sidebar\.bookList\.syncCompleteSummary/, { duration: 3000 }],
        ['names the conflicts first and stays open with them', { conflicts }, /^sync\.conflicts\.keptOne .* sidebar\.bookList\.syncCompleteSummary/, { duration: 0 }],
        [
            'names them before the errors too', { conflicts, errors: [{ resource: 'book', id: 'b2', op: 'upload', message: 'offline' }] },
            /^sync\.conflicts\.keptOne .* sidebar\.bookList\.syncErrorSample/, { panelClass: ['snackbar-error'] },
        ],
    ])('%s, in one message', async (_what, report, text, config) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const s = setup(backends as unknown as Partial<SyncBackendResolver>, { ...REPORT, ...report });

        await s.component.syncAllToCloud();

        expect(s.snackBar.open).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(text), 'ui.CLOSE', config);
        if (report.conflicts) expect(s.snackBar.open.mock.calls[0][0]).toContain(told);
    });
});

describe('BookListComponent — after a sync', () => {
    const copy: Book = { ...BOOK, id: 'b2', name: 'Act 1 (copy)', createdAt: 2 };

    async function render(shown = true) {
        const s = setup({ activeBackendLabel: signal('S3-compatible'), activeBackendId: signal('s3'), isReady: () => true } as unknown as Partial<SyncBackendResolver>, REPORT);
        s.collections.collections.set([
            { id: 'root', name: 'Unsorted', createdAt: 0, updatedAt: 0 },
            { id: 'c1', name: 'Tales', createdAt: 1, updatedAt: 1 },
        ]);
        const fixture = TestBed.createComponent(BookListComponent);
        fixture.componentRef.setInput('shown', shown);
        const settle = async () => {
            await fixture.whenStable();
            await new Promise<void>(resolve => setTimeout(resolve));
            await fixture.whenStable();
        };
        await settle();
        s.bookRepo.list.mockClear();
        const host: HTMLElement = fixture.nativeElement;
        const titles = () => [...host.querySelectorAll('.book-title')];
        /** An automatic sync that left `books` on this device. */
        const autoSync = async (books: Book[]) => {
            s.bookRepo.list.mockResolvedValue(books);
            s.autoSync.lastSyncAt.update(at => at + 1);
            await settle();
        };
        return { ...s, fixture, host, settle, titles, autoSync };
    }

    it('shows the copy an automatic sync went on in as the open Book, loading once', async () => {
        const s = await render();
        s.session.currentBookId.set('b1');
        await s.settle();

        s.session.currentBookId.set('b2');
        await s.autoSync([{ ...BOOK, name: 'Act 1, elsewhere' }, copy]);

        expect(s.titles().map(t => [t.textContent.trim(), t.closest('mat-list-item')?.classList.contains('active-book')])).toEqual([
            ['Act 1 (copy)', true], ['Act 1, elsewhere', false],
        ]);
        expect(s.bookRepo.list).toHaveBeenCalledOnce();
    });

    it('loads once after a sync by hand', async () => {
        const s = await render();
        s.bookRepo.list.mockResolvedValue([BOOK, copy]);

        s.host.querySelector<HTMLButtonElement>('.sync-btn')?.click();
        await s.settle();

        expect(s.titles()).toHaveLength(2);
        expect(s.bookRepo.list).toHaveBeenCalledOnce();
    });

    it('waits with it while its panel is closed, and loads once when that opens', async () => {
        const s = await render(false);
        await s.autoSync([BOOK, copy]);
        expect(s.bookRepo.list).not.toHaveBeenCalled();

        s.fixture.componentRef.setInput('shown', true);
        await s.settle();

        expect(s.titles()).toHaveLength(2);
        expect(s.bookRepo.list).toHaveBeenCalledOnce();
    });

    it('keeps the name being typed, the open menu, the row and the open collection', async () => {
        const s = await render();
        const typed = new Subject<string>();
        s.matDialog.open.mockReturnValue({ afterClosed: () => typed });
        const row = s.host.querySelector('[data-book-id="b1"]');
        s.host.querySelector<HTMLButtonElement>('[data-book-action="rename-book"]')?.click();
        s.host.querySelector<HTMLButtonElement>('.sync-more-btn')?.click();
        await s.settle();

        await s.autoSync([{ ...BOOK, lastActiveAt: 9 }, copy]);

        expect(s.titles()).toHaveLength(2);
        expect(s.host.ownerDocument.querySelector('.mat-mdc-menu-panel')).not.toBeNull();
        expect(row?.isConnected).toBe(true);
        typed.next('Act one');
        typed.complete();
        await s.settle();
        expect(s.session.renameBook).toHaveBeenCalledExactlyOnceWith('b1', 'Act one');

        s.host.querySelector<HTMLElement>('[data-collection-id="c1"]')?.click();
        await s.autoSync([BOOK]);
        expect(['root', 'c1'].map(id => s.fixture.componentInstance.isExpanded(id))).toEqual([false, true]);
    });
});

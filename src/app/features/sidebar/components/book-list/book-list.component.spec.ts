import { describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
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

function setup(syncBackends: Partial<SyncBackendResolver> = { activeBackendLabel: signal('S3-compatible') }, report?: SyncReport) {
    const session = {
        currentBookId: signal<string | null>(null),
        deleteBook: vi.fn<(id: string) => Promise<void>>(async () => undefined),
        loadBook: vi.fn<(id: string) => Promise<void>>(async () => undefined),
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
    const translate = (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key);
    TestBed.configureTestingModule({
        providers: [
            { provide: SessionService, useValue: session },
            { provide: DialogService, useValue: dialog },
            { provide: SyncTombstoneTracker, useValue: tombstones },
            { provide: I18nService, useValue: { translate } },
            { provide: BookRepository, useValue: { list: async () => [BOOK] } },
            { provide: CollectionService, useValue: collections },
            { provide: CostService, useValue: { displayCurrency: signal('USD'), displayRate: signal(1) } },
            { provide: AgentBookJumperService, useValue: { request: jumps } },
            { provide: GameEngineService, useValue: {} },
            { provide: GameStateService, useValue: {} },
            { provide: LLMProviderRegistryService, useValue: {} },
            { provide: MatDialog, useValue: {} },
            { provide: LoadingService, useValue: { show: vi.fn(), hide: vi.fn() } },
            { provide: MatSnackBar, useValue: snackBar },
            { provide: SyncService, useValue: { syncAll: async () => report } },
            { provide: SyncBackendResolver, useValue: syncBackends },
        ],
    });
    const component = TestBed.runInInjectionContext(() => new BookListComponent());
    const reload = vi.spyOn(component, 'loadBooks').mockResolvedValue(undefined);
    return { component, session, dialog, tombstones, collections, jumps, snackBar, reload };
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
    const REPORT: SyncReport = { uploaded: 1, downloaded: 2, deleted: 0, errors: [], conflicts: [] };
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

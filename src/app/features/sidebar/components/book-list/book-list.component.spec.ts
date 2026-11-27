import { describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { I18nService } from '@app/core/i18n';
import type { Book } from '@app/core/models/types';
import { AgentBookJumperService } from '@app/core/services/agent-hints/agent-book-jumper.service';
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

function setup(syncBackends: Partial<SyncBackendResolver> = { activeBackendLabel: signal('S3-compatible') }) {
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
    const translate = (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key);
    TestBed.configureTestingModule({
        providers: [
            { provide: SessionService, useValue: session },
            { provide: DialogService, useValue: dialog },
            { provide: SyncTombstoneTracker, useValue: tombstones },
            { provide: I18nService, useValue: { translate } },
            { provide: BookRepository, useValue: { list: async () => [BOOK] } },
            { provide: CollectionService, useValue: { load: async () => undefined, collections: signal([]) } },
            { provide: CostService, useValue: { displayCurrency: signal('USD'), displayRate: signal(1) } },
            { provide: AgentBookJumperService, useValue: { request: signal(null) } },
            { provide: GameEngineService, useValue: {} },
            { provide: GameStateService, useValue: {} },
            { provide: LLMProviderRegistryService, useValue: {} },
            { provide: MatDialog, useValue: {} },
            { provide: LoadingService, useValue: {} },
            { provide: MatSnackBar, useValue: {} },
            { provide: SyncService, useValue: {} },
            { provide: SyncBackendResolver, useValue: syncBackends },
        ],
    });
    const component = TestBed.runInInjectionContext(() => new BookListComponent());
    const reload = vi.spyOn(component, 'loadBooks').mockResolvedValue(undefined);
    return { component, session, dialog, tombstones, reload };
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

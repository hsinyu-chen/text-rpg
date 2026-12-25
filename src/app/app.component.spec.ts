import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { SwUpdate } from '@angular/service-worker';
import { NEVER, Subject, type Observable } from 'rxjs';
import { AppComponent } from './app.component';
import type { ChatMessage } from './core/models/types';
import { I18nService } from './core/i18n';
import { AppConfigStore } from './core/services/app-config-store';
import { BackgroundFetchService } from './core/services/background-fetch.service';
import { BridgeService } from './core/services/dev/bridge.service';
import { AgentPanelStateService } from './core/services/file-agent/agent-panel-state.service';
import { GameEngineService } from './core/services/game-engine.service';
import { GameStateService } from './core/services/game-state.service';
import { IdleService } from './core/services/idle.service';
import { LLMProviderInitService } from './core/services/llm-provider-init.service';
import { LoadingService } from './core/services/loading.service';
import { MigrationService } from './core/services/migration.service';
import { SessionService } from './core/services/session.service';
import { AutoSyncNoticeService, type AutoSyncNotice } from './core/services/sync/auto-sync-notice.service';
import { SyncProviderInitService } from './core/services/sync/sync-provider-init.service';
import { StoryLanguageService } from './core/services/story-language.service';
import { SyncService } from './core/services/sync/sync.service';
import type { SyncConflict, SyncError } from './core/services/sync/sync.types';
import { WakeLockService } from './core/services/wake-lock.service';
import { WINDOW } from './core/tokens/window.token';
import { EmbeddedAgentSlotService } from './shared/components/agent-console/embedded-agent-slot.service';

// Resolving the template's deferred screensavers imports Phaser, which draws on a canvas jsdom does not have.
vi.mock('phaser', () => ({ default: { Scene: class {} } }));

type Step = 'storyLanguage' | 'prompts' | 'init' | 'loadFiles' | 'bootSync' | 'startSession';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
}

/** Lets every pending promise reaction run. */
const flush = () => new Promise<void>(resolve => setTimeout(resolve));

interface OpenSnackBar {
    readonly text: string;
    onAction(): Observable<void>;
    afterDismissed(): Observable<void>;
    dismiss(): void;
}

/**
 * Creates the shell over stubs: each boot step records its name when called and
 * resolves as `steps` says (at once by default); the current Book and its messages
 * are what the boot load left.
 */
async function create(opts: {
    steps?: Partial<Record<Step, () => Promise<void>>>;
    /** When the session queue becomes idle: at once by default. */
    idle?: () => Promise<void>;
    currentBookId?: string | null;
    messages?: ChatMessage[];
    status?: string;
} = {}) {
    const order: Step[] = [];
    const step = (name: Step) => vi.fn(async () => {
        order.push(name);
        await opts.steps?.[name]?.();
    });
    const session = {
        init: step('init'),
        loadFiles: step('loadFiles'),
        loadBook: vi.fn(async () => undefined),
        idle: vi.fn(async () => { await opts.idle?.(); }),
        currentBookId: signal<string | null>(opts.currentBookId === undefined ? 'b1' : opts.currentBookId),
    };
    const engine = { init: vi.fn(async () => { await opts.steps?.prompts?.(); }), startSession: step('startSession') };
    const sync = { bootSync: step('bootSync'), remoteUpdateAvailable: signal<{ bookId: string; remoteModifiedAt: number } | null>(null) };
    const autoSync = { notice: signal<AutoSyncNotice | null>(null) };
    const status = signal(opts.status ?? 'idle');
    const state = { status, messages: signal<ChatMessage[]>(opts.messages ?? []) };
    const snackBar = { open: vi.fn(), _openedSnackBarRef: null as OpenSnackBar | null };

    TestBed.overrideComponent(AppComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
        providers: [
            { provide: GameEngineService, useValue: engine },
            { provide: GameStateService, useValue: state },
            { provide: AgentPanelStateService, useValue: { embedded: signal(false), isOpen: signal(false) } },
            { provide: EmbeddedAgentSlotService, useValue: { set: vi.fn(), get: vi.fn() } },
            { provide: AppConfigStore, useValue: {} },
            { provide: SessionService, useValue: session },
            { provide: LoadingService, useValue: { show: vi.fn(), hide: vi.fn() } },
            { provide: MatDialog, useValue: {} },
            { provide: MatSnackBar, useValue: snackBar },
            { provide: I18nService, useValue: { translate: (k: string, p?: Record<string, unknown>) => (p ? [k, ...Object.values(p)].join('|') : k) } },
            { provide: LLMProviderInitService, useValue: { initialize: vi.fn(async () => undefined) } },
            { provide: SyncProviderInitService, useValue: { initialize: vi.fn() } },
            { provide: StoryLanguageService, useValue: { settleAtStart: async () => { await opts.steps?.storyLanguage?.(); } } },
            { provide: SyncService, useValue: sync },
            { provide: AutoSyncNoticeService, useValue: autoSync },
            { provide: IdleService, useValue: {} },
            { provide: WakeLockService, useValue: {} },
            { provide: BackgroundFetchService, useValue: { install: vi.fn() } },
            { provide: BridgeService, useValue: {} },
            { provide: SwUpdate, useValue: { versionUpdates: NEVER, activateUpdate: vi.fn() } },
            { provide: WINDOW, useValue: { location: { reload: vi.fn() } } },
            { provide: MigrationService, useValue: { runMigrations: vi.fn(async () => undefined) } },
        ],
    });
    // The template's @defer block makes the component's metadata async.
    await TestBed.compileComponents();
    const setStatus = vi.spyOn(status, 'set');
    TestBed.createComponent(AppComponent);
    return { order, session, engine, sync, autoSync, state, snackBar, setStatus };
}

describe('AppComponent startup', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('loads the prompts once the story language is settled', async () => {
        const settled = deferred();
        const prompts = vi.fn(async () => undefined);
        await create({ steps: { storyLanguage: () => settled.promise, prompts } });
        await flush();
        expect(prompts).not.toHaveBeenCalled();

        settled.resolve();
        await flush();
        expect(prompts).toHaveBeenCalledOnce();
    });

    it('starts the boot sync once session.init and loadFiles(\'stored\', false) have both resolved', async () => {
        const init = deferred();
        const loadFiles = deferred();
        const shell = await create({ steps: { init: () => init.promise, loadFiles: () => loadFiles.promise } });

        await flush();
        expect(shell.order).toEqual(['init']);

        init.resolve();
        await flush();
        expect(shell.order).toEqual(['init', 'loadFiles']);
        expect(shell.session.loadFiles).toHaveBeenCalledWith('stored', false);

        loadFiles.resolve();
        await flush();
        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync', 'startSession']);
    });

    it('holds the opening of a Book without messages, loading, until the boot sync is done', async () => {
        const bootSync = deferred();
        const shell = await create({ steps: { bootSync: () => bootSync.promise } });

        await flush();
        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync']);
        expect(shell.state.status()).toBe('loading');

        bootSync.resolve();
        await flush();
        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync', 'startSession']);
        expect(shell.state.status()).toBe('idle');
    });

    it('starts no opening of a Book without messages when the boot sync only offers the cloud version', async () => {
        const bootSync = deferred();
        const shell = await create({ steps: { bootSync: () => bootSync.promise } });
        shell.snackBar.open.mockReturnValue({ onAction: () => NEVER, afterDismissed: () => NEVER, dismiss: vi.fn() });

        shell.sync.remoteUpdateAvailable.set({ bookId: 'b1', remoteModifiedAt: 5 });
        bootSync.resolve();
        await flush();

        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync']);
        expect(shell.state.status()).toBe('idle');
    });

    it('gives back the error status the file re-read left once the hold ends', async () => {
        const bootSync = deferred();
        const shell = await create({ status: 'error', steps: { bootSync: () => bootSync.promise } });

        await flush();
        expect(shell.state.status()).toBe('loading');

        bootSync.resolve();
        await flush();
        expect(shell.engine.startSession).toHaveBeenCalledOnce();
        expect(shell.state.status()).toBe('error');
    });

    it('keeps the status a reload set while the hold lasted', async () => {
        const bootSync = deferred();
        const shell = await create({ status: 'error', steps: { bootSync: () => bootSync.promise } });

        await flush();
        shell.state.status.set('idle');
        bootSync.resolve();
        await flush();

        expect(shell.state.status()).toBe('idle');
    });

    it('opens a Book without messages after 15 seconds when the boot sync does not end', async () => {
        vi.useFakeTimers();
        const shell = await create({ steps: { bootSync: () => new Promise<void>(() => undefined) } });

        await vi.advanceTimersByTimeAsync(0);
        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync']);
        expect(shell.state.status()).toBe('loading');

        await vi.advanceTimersByTimeAsync(14_999);
        expect(shell.engine.startSession).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(shell.engine.startSession).toHaveBeenCalledOnce();
        expect(shell.state.status()).toBe('idle');
    });

    it('stays loading past the 15 seconds while a reload runs in the session queue, and opens once it is done', async () => {
        vi.useFakeTimers();
        const reload = deferred();
        const shell = await create({ steps: { bootSync: () => new Promise<void>(() => undefined) }, idle: () => reload.promise });

        await vi.advanceTimersByTimeAsync(15_000);
        expect(shell.session.idle).toHaveBeenCalledOnce();
        expect(shell.engine.startSession).not.toHaveBeenCalled();
        expect(shell.state.status()).toBe('loading');

        reload.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(shell.engine.startSession).toHaveBeenCalledOnce();
        expect(shell.state.status()).toBe('idle');
    });

    it('waits for the session queue after a boot sync that ended before the 15 seconds', async () => {
        const reload = deferred();
        const shell = await create({ idle: () => reload.promise });

        await flush();
        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync']);
        expect(shell.state.status()).toBe('loading');

        reload.resolve();
        await flush();
        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync', 'startSession']);
    });

    it.each<[string, { currentBookId: string | null; messages: ChatMessage[] }]>([
        ['a Book with messages', { currentBookId: 'b1', messages: [{ id: 'm1', role: 'model', content: 's' }] }],
        ['no current Book', { currentBookId: null, messages: [] }],
    ])('opens %s without waiting for the boot sync or setting the loading state', async (_case, boot) => {
        const shell = await create({ ...boot, steps: { bootSync: () => new Promise<void>(() => undefined) } });

        await flush();

        expect(shell.order).toEqual(['init', 'loadFiles', 'bootSync', 'startSession']);
        expect(shell.setStatus).not.toHaveBeenCalledWith('loading');
    });
});

describe('AppComponent newer cloud version', () => {
    it('loads the Book, saving the session first, when the prompt\'s action is pressed', async () => {
        const shell = await create();
        const action = new Subject<void>();
        shell.snackBar.open.mockReturnValue({ onAction: () => action, afterDismissed: () => NEVER, dismiss: vi.fn() });
        await flush();

        shell.sync.remoteUpdateAvailable.set({ bookId: 'b2', remoteModifiedAt: 5 });
        TestBed.tick();
        expect(shell.snackBar.open).toHaveBeenCalledWith('app.cloudNewerVersion', 'app.loadAction', { duration: 0 });

        action.next();
        await flush();
        expect(shell.session.loadBook).toHaveBeenCalledExactlyOnceWith('b2', true);
    });
});

describe('AppComponent what an automatic sync has to tell', () => {
    const kept: SyncConflict = { bookId: 'b1', name: 'Act 1', outcome: 'kept', copy: { id: 'c1', name: 'Act 1 (copy)' } };
    const KEPT = 'sync.conflicts.keptOne|Act 1|Act 1 (copy)';
    const failed: SyncError = { resource: 'book', id: 'b2', op: 'upload', message: 'full' };
    const ofConflicts = (...conflicts: SyncConflict[]): AutoSyncNotice => ({ conflicts, errors: [], names: [] });

    it.each<[string, string, AutoSyncNotice, string]>([
        ['is a conflict, in a notice that stays until closed', 'b1', ofConflicts(kept), KEPT],
        ['is a conflict, the open Book being the copy', 'c1', ofConflicts(kept), `${KEPT} sync.conflicts.openIsCopy`],
        ['is a Book that keeps failing', 'b1', { conflicts: [], errors: [failed], names: ['Act 2'] }, 'sync.repeatedErrors.named|1|Act 2|full'],
        [
            'is both, in one notice with the conflict first', 'b1', { conflicts: [kept], errors: [failed], names: ['Act 2'] },
            `${KEPT} sync.repeatedErrors.named|1|Act 2|full`,
        ],
    ])('%s', async (_what, currentBookId, notice, text) => {
        const shell = await create({ currentBookId });
        await flush();

        shell.autoSync.notice.set(notice);
        TestBed.tick();
        await flush();

        expect(shell.snackBar.open).toHaveBeenCalledExactlyOnceWith(text, 'ui.CLOSE', { duration: 0 });
    });

    describe('while another message is open', () => {
        let shell: Awaited<ReturnType<typeof create>>;
        const open = () => shell.snackBar._openedSnackBarRef;
        const settle = async () => {
            TestBed.tick();
            await flush();
        };

        /** One message at a time, as Material shows them: opening one dismisses the one before. */
        const openSnackBar = (text: string): OpenSnackBar => {
            const dismissed = new Subject<void>();
            const ref: OpenSnackBar = {
                text,
                onAction: () => NEVER,
                afterDismissed: () => dismissed,
                dismiss: () => {
                    if (open() === ref) shell.snackBar._openedSnackBarRef = null;
                    dismissed.next();
                    dismissed.complete();
                },
            };
            open()?.dismiss();
            return shell.snackBar._openedSnackBarRef = ref;
        };

        beforeEach(async () => {
            shell = await create();
            await flush();
            shell.snackBar.open.mockImplementation(openSnackBar);
            shell.sync.remoteUpdateAvailable.set({ bookId: 'b1', remoteModifiedAt: 5 });
            shell.autoSync.notice.set(ofConflicts(kept));
            await settle();
        });

        it('waits for the prompt of a newer version of the open Book to close', async () => {
            expect(open()?.text).toBe('app.cloudNewerVersion');

            open()?.dismiss();
            await settle();

            expect(open()?.text).toBe(KEPT);
        });

        it.each<[string, () => void, string]>([
            ['the result of a sync by hand', () => { shell.snackBar.open('result'); }, 'result'],
            ['a prompt of a still newer version', () => shell.sync.remoteUpdateAvailable.set({ bookId: 'b1', remoteModifiedAt: 6 }), 'app.cloudNewerVersion'],
        ])('waits for %s that replaced the prompt too', async (_what, replace, text) => {
            const prompt = open();
            replace();
            await settle();
            expect(open()).not.toBe(prompt);
            expect(open()?.text).toBe(text);

            open()?.dismiss();
            await settle();

            expect(open()?.text).toBe(KEPT);
        });

        it('comes one notice after the other', async () => {
            shell.autoSync.notice.set(ofConflicts({ bookId: 'b2', name: 'Act 2', outcome: 'kept', copy: { id: 'c2', name: 'Act 2 (copy)' } }));
            await settle();

            const texts = [];
            for (let i = 0; i < 2; i++) {
                open()?.dismiss();
                await settle();
                texts.push(open()?.text);
            }

            expect(texts).toEqual([KEPT, 'sync.conflicts.keptOne|Act 2|Act 2 (copy)']);
        });
    });
});

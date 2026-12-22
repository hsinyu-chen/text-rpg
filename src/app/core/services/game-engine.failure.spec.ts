import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal, type WritableSignal } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { GameEngineService } from './game-engine.service';
import { GameStateService } from './game-state.service';
import { ChatHistoryService } from './chat-history.service';
import { CacheManagerService, type CacheCheckResult } from './cache-manager.service';
import { SessionService } from './session.service';
import { ContextBuilderService } from './context-builder.service';
import { ConfigService } from './config.service';
import { SingleCallTurnEngine } from './turn-engines/single-call-turn-engine.service';
import { TwoCallTurnEngine } from './turn-engines/two-call-turn-engine.service';
import { InjectionService } from './injection.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { AppConfigStore } from './app-config-store';
import { SceneBootService } from './scene-boot.service';
import { TurnCommitService } from './turn-commit.service';
import { MultiAgentSaveService } from './multi-agent-save/multi-agent-save.service';
import { SaveProgressTracker } from './multi-agent-save/progress/save-progress-tracker.service';
import { DialogService } from './dialog.service';
import type { StreamProcessResult } from './stream-processor.service';
import { I18nService } from '../i18n';
import type { ChatMessage } from '../models/types';

const NO_CACHE: CacheCheckResult = { cacheName: null, expireTime: null, hash: null, tokens: 0, sunkUsageTokens: 0 };
const REPLY = { finalFinishReason: 'stop' } as StreamProcessResult;
const FAILURE = new Error('connection refused');

/** How the engine saves the Book after a failed turn or save run; every collaborator is a stub. */
describe('GameEngineService saving after a failure', () => {
    let engine: GameEngineService;
    let messages: WritableSignal<ChatMessage[]>;
    const session = {
        mark: () => ({ generation: 1 }),
        isCurrent: () => true,
        saveCurrentSessionToBook: vi.fn<(opts?: { bumpTimestamp?: boolean }) => Promise<void>>(),
    };
    const singleCallEngine = { runTurn: vi.fn<() => Promise<StreamProcessResult>>() };
    const commitService = {
        applyCorrection: vi.fn(),
        commitModelMessage: vi.fn<() => Promise<void>>(),
        recordUsageAndPersist: vi.fn<() => Promise<void>>(),
        buildAutoResendPayload: vi.fn(),
    };
    const multiAgentSave = { run: vi.fn<(userText: string) => Promise<boolean>>() };

    beforeEach(() => {
        vi.resetAllMocks();
        TestBed.resetTestingModule();
        messages = signal<ChatMessage[]>([]);
        session.saveCurrentSessionToBook.mockResolvedValue(undefined);
        singleCallEngine.runTurn.mockResolvedValue(REPLY);
        commitService.applyCorrection.mockReturnValue('');
        commitService.commitModelMessage.mockResolvedValue(undefined);
        commitService.recordUsageAndPersist.mockResolvedValue(undefined);
        commitService.buildAutoResendPayload.mockReturnValue(null);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);

        const state = {
            status: signal('idle'),
            messages,
            pendingActAdvance: signal(false),
            hasHunkValidationError: signal(false),
            hasStatsYaml: signal(false),
            activeProfileCompat: signal('current'),
            systemInstructionCache: signal(''),
            loadedFiles: signal(new Map<string, string>()),
            currentKbHash: signal(''),
            kbCacheName: signal<string | null>(null),
            kbCacheExpireTime: signal<number | null>(null),
            kbCacheHash: signal<string | null>(null),
            kbCacheTokens: signal(0),
        };
        TestBed.configureTestingModule({
            providers: [
                { provide: MatSnackBar, useValue: { open: vi.fn() } },
                { provide: GameStateService, useValue: state },
                {
                    provide: ChatHistoryService,
                    useValue: { updateMessages: async (next: (prev: ChatMessage[]) => ChatMessage[]) => { messages.set(next(messages())); } },
                },
                {
                    provide: CacheManagerService,
                    useValue: { checkCacheAndRefresh: async () => NO_CACHE, stopStorageTimer: vi.fn(), startStorageTimer: vi.fn(), resetCacheState: vi.fn() },
                },
                { provide: SessionService, useValue: session },
                {
                    provide: ContextBuilderService,
                    useValue: {
                        snapshotForTurn: () => ({ outputLanguage: 'zh-tw', engineMode: 'single', provider: {}, kbCacheName: null }),
                        getLLMHistory: () => [],
                        augmentSingleCallHistory: () => [],
                        shouldOmitKbFromSystemInstruction: () => false,
                        getEffectiveSystemInstruction: () => '',
                    },
                },
                { provide: ConfigService, useValue: {} },
                { provide: SingleCallTurnEngine, useValue: singleCallEngine },
                { provide: TwoCallTurnEngine, useValue: {} },
                { provide: InjectionService, useValue: {} },
                {
                    provide: LLMProviderRegistryService,
                    useValue: { getActive: () => ({}), getActiveModelId: () => 'model', getActiveConfig: () => ({}), isCacheEnabled: () => false },
                },
                { provide: AppConfigStore, useValue: { engineMode: () => 'single' } },
                { provide: SceneBootService, useValue: {} },
                { provide: TurnCommitService, useValue: commitService },
                { provide: I18nService, useValue: { translate: (k: string, p?: Record<string, unknown>) => (p ? [k, ...Object.values(p)].join('|') : k) } },
                { provide: MultiAgentSaveService, useValue: multiAgentSave },
                { provide: SaveProgressTracker, useValue: { isRunning: () => false } },
                { provide: DialogService, useValue: {} },
            ],
        });
        engine = TestBed.inject(GameEngineService);
    });

    it.each<[string, () => void]>([
        ['the reply fails', () => singleCallEngine.runTurn.mockRejectedValueOnce(FAILURE)],
        ['persisting the committed reply fails', () => commitService.recordUsageAndPersist.mockRejectedValueOnce(FAILURE)],
    ])('saves the error message without stamping the Book when %s', async (_case, fail) => {
        fail();

        await engine.sendMessage('問王大福渡船幾點開');

        expect(session.saveCurrentSessionToBook).toHaveBeenCalledExactlyOnceWith({ bumpTimestamp: false });
        expect(messages().at(-1)).toMatchObject({ role: 'model', content: 'ui.ERR_PREFIX|connection refused' });
    });

    it('stamps the Book when a save run fails', async () => {
        multiAgentSave.run.mockRejectedValueOnce(FAILURE);

        await engine.runSave();

        expect(session.saveCurrentSessionToBook).toHaveBeenCalledExactlyOnceWith({ bumpTimestamp: true });
        expect(messages()).toEqual([expect.objectContaining({ role: 'model', content: 'ui.ERR_PREFIX|connection refused', isRefOnly: true })]);
    });
});

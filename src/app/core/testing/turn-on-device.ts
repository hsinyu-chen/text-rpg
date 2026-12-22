import { CacheManagerService, type CacheCheckResult } from '../services/cache-manager.service';
import { AppConfigStore } from '../services/app-config-store';
import { ChatHistoryService } from '../services/chat-history.service';
import { ConfigService } from '../services/config.service';
import { ContextBuilderService } from '../services/context-builder.service';
import { CostService } from '../services/cost.service';
import { DialogService } from '../services/dialog.service';
import { GameEngineService } from '../services/game-engine.service';
import { InjectionService } from '../services/injection.service';
import { LLMProviderRegistryService } from '../services/llm-provider-registry.service';
import { MultiAgentSaveService } from '../services/multi-agent-save/multi-agent-save.service';
import { SaveProgressTracker } from '../services/multi-agent-save/progress/save-progress-tracker.service';
import { SceneBootService } from '../services/scene-boot.service';
import type { StreamProcessResult } from '../services/stream-processor.service';
import { TurnCommitService } from '../services/turn-commit.service';
import { SingleCallTurnEngine } from '../services/turn-engines/single-call-turn-engine.service';
import type { TurnRunInput } from '../services/turn-engines/turn-engine.interface';
import { TwoCallTurnEngine } from '../services/turn-engines/two-call-turn-engine.service';
import type { SyncDevice } from './sync-devices';

const NO_CACHE: CacheCheckResult = { cacheName: null, expireTime: null, hash: null, tokens: 0, sunkUsageTokens: 0 };

/** What happens at each step of a turn; each is awaited. */
export interface TurnSteps {
    /** While the server cache is checked, before the model is asked. */
    readonly beforeReply?: () => Promise<unknown>;
    /** Once the model has begun its reply, before the rest of it. */
    readonly duringReply?: () => Promise<unknown>;
    /** Ends the reply with this error. */
    readonly failure?: Error;
}

/** Plays a turn of `text` in the session open on `device`, through the real engine, history and commit; the model answers `answer`. */
export async function playTurn(device: SyncDevice, text: string, answer: string, steps: TurnSteps = {}): Promise<void> {
    const runTurn = async (input: TurnRunInput): Promise<StreamProcessResult> => {
        input.updateMessages(prev => [...prev, { id: input.modelMsgId, role: 'model', content: '', isThinking: true }]);
        await steps.duringReply?.();
        input.updateMessages(prev => prev.map((m, i) => (i === prev.length - 1 ? { ...m, content: `${answer}…` } : m)));
        if (steps.failure) throw steps.failure;
        return {
            finalFinishReason: 'stop', finalStory: answer, finalThought: '', finalAnalysis: '', capturedFCs: [], turnUsage: { prompt: 1, cached: 0, candidates: 1 },
        } as unknown as StreamProcessResult;
    };
    const injector = device.extend([
        GameEngineService, ChatHistoryService, TurnCommitService,
        { provide: CacheManagerService, useValue: { checkCacheAndRefresh: async () => { await steps.beforeReply?.(); return NO_CACHE; }, stopStorageTimer: () => undefined } },
        { provide: ContextBuilderService, useValue: {
            snapshotForTurn: () => ({ outputLanguage: 'zh-tw', engineMode: 'single', provider: {}, kbCacheName: null }),
            getLLMHistory: () => [], augmentSingleCallHistory: () => [], shouldOmitKbFromSystemInstruction: () => false, getEffectiveSystemInstruction: () => '',
        } },
        { provide: SingleCallTurnEngine, useValue: { runTurn } },
        { provide: LLMProviderRegistryService, useValue: { getActive: () => ({}), getActiveModelId: () => 'model', getActiveConfig: () => ({}), isCacheEnabled: () => false } },
        { provide: AppConfigStore, useValue: { engineMode: () => 'single' } },
        { provide: CostService, useValue: { calculateTurnCost: () => 0 } },
        { provide: SaveProgressTracker, useValue: { isRunning: () => false } },
        ...[ConfigService, DialogService, InjectionService, MultiAgentSaveService, SceneBootService, TwoCallTurnEngine].map(token => ({ provide: token, useValue: {} })),
    ]);
    await device.act(() => injector.get(GameEngineService).sendMessage(text));
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signal, type Provider } from '@angular/core';
import { LOCALES } from '../constants/locales';
import { SyncWorld,type SyncDevice } from '../testing/sync-devices';
import { ActiveProfileStore } from './active-profile-store';
import { AppConfigStore } from './app-config-store';
import { CacheManagerService } from './cache-manager.service';
import { ConfigService } from './config.service';
import { CostService } from './cost.service';
import { GameStateService } from './game-state.service';
import { InjectionService } from './injection.service';
import { LLMConfigService } from './llm-config.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { PromptHunkOverrideService } from './prompt-hunk-override.service';
import { PromptProfileRegistryService } from './prompt-profile-registry.service';
import { SessionFileService } from './session-file.service';
import { ProfileMetaRepository } from './storage/profile-meta.repository';
import { PromptRepository } from './storage/prompt.repository';

/** The real settings, session, KB state, server cache and prompts of one tab; the model, its server and the prompt files are made up. */
describe('ConfigService.saveConfig', () => {
    const model = signal('m1');
    const countTokens = vi.fn(async () => 7);
    const deleteCache = vi.fn(async () => undefined);
    const promptFile = async (path: string) => new Response(`text of ${path}`);
    const fetchFile = vi.fn(promptFile);
    let tab: SyncDevice;
    let state: GameStateService;

    const providers = (): Provider[] => [
        AppConfigStore, ConfigService, GameStateService, SessionFileService, CacheManagerService, CostService, InjectionService, ActiveProfileStore,
        { provide: LLMProviderRegistryService, useValue: {
            getActive: () => ({ countTokens, deleteCache }), getActiveConfig: () => ({}), getActiveModelId: () => model(), getActiveModels: () => [],
        } },
        { provide: PromptProfileRegistryService, useValue: { get: (id: string) => ({ id, isBuiltIn: true }) } },
        { provide: PromptRepository, useValue: { getProfilePrompt: async () => undefined, saveProfilePrompt: async () => undefined } },
        { provide: PromptHunkOverrideService, useValue: {
            loadForProfile: async () => undefined, refreshValidation: () => undefined, hunksFor: () => [], compose: (base: string) => ({ effective: base }),
        } },
        ...[LLMConfigService, ProfileMetaRepository].map(token => ({ provide: token, useValue: {} })),
    ];

    /** Saves the settings as the dialog does, the story language as it is unless given. */
    const saveSettings = (outputLanguage = 'default') => tab.act(() => tab.app.get(ConfigService).saveConfig({ fontSize: 18, outputLanguage }));

    beforeEach(async () => {
        vi.clearAllMocks();
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        fetchFile.mockImplementation(promptFile);
        vi.stubGlobal('fetch', fetchFile);
        model.set('m1');
        const world = new SyncWorld();
        tab = world.device('a tab', { providers });
        state = tab.app.get(GameStateService);
        await tab.create('X', ['x1']);
        await tab.open('X');
        world.tick();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    /** Has the open Book use a server cache of its files made with the model as it is now. */
    async function useServerCache(): Promise<void> {
        state.kbCacheName.set('cache');
        state.kbCacheHash.set(state.currentKbHash());
        state.estimatedKbTokens.set(5);
        await tab.act(() => tab.session.saveCurrentSessionToBook({ bumpTimestamp: false }));
    }

    it('drops the server cache of the model used before, in the Book too, which keeps its time', async () => {
        await useServerCache();
        const { lastActiveAt, files } = tab.book('X');
        model.set('m2');

        await saveSettings();

        expect(state.kbCacheName()).toBeNull();
        expect(deleteCache).toHaveBeenCalledExactlyOnceWith({}, 'cache');
        expect(tab.book('X')).toMatchObject({ lastActiveAt, files, stats: { kbCacheName: null, estimatedKbTokens: 7 } });
    });

    it('keeps the server cache and the token estimate when nothing they are made of changed', async () => {
        await useServerCache();

        await saveSettings();

        expect([state.kbCacheName(), state.estimatedKbTokens()]).toEqual(['cache', 5]);
        expect([countTokens, deleteCache].map(fn => fn.mock.calls.length)).toEqual([0, 0]);
    });

    it('counts a token estimate of 0 again', async () => {
        await useServerCache();
        state.estimatedKbTokens.set(0);

        await saveSettings();

        expect([state.kbCacheName(), state.estimatedKbTokens(), tab.book('X').stats.estimatedKbTokens]).toEqual(['cache', 7, 7]);
    });

    it('keeps the server cache a turn makes under a new hash while the tokens are counted', async () => {
        await useServerCache();
        model.set('m2');
        let hashOfTurn = '';
        countTokens.mockImplementationOnce(async () => {
            model.set('m3');
            hashOfTurn = state.currentKbHash();
            state.kbCacheName.set('cache of the turn');
            state.kbCacheHash.set(hashOfTurn);
            return 7;
        });

        await saveSettings();

        expect([state.kbCacheName(), tab.book('X').stats.kbCacheName]).toEqual(['cache of the turn', 'cache of the turn']);
        expect(state.kbCacheHash()).toBe(hashOfTurn);
        expect(deleteCache).not.toHaveBeenCalled();
    });

    it('loads the prompts in the story language saved', async () => {
        await saveSettings('English');

        const folders = fetchFile.mock.calls.map(([path]) => path.split('/')[2]);
        expect([...new Set(folders)]).toEqual([LOCALES['English'].folder]);
    });

    it('loads the prompts again after a load that failed, the story language as it is', async () => {
        fetchFile.mockRejectedValue(new Error('offline'));
        await saveSettings('English');
        expect(state.systemInstructionCache()).toBe('');

        fetchFile.mockImplementation(promptFile);
        await saveSettings('English');

        expect(state.systemInstructionCache()).toContain('text of ');
    });

    it('only writes a patch without the story language', async () => {
        await useServerCache();
        model.set('m2');

        await tab.app.get(ConfigService).saveConfig({ fontSize: 18 });

        expect(tab.app.get(AppConfigStore).fontSize()).toBe(18);
        expect(state.kbCacheName()).toBe('cache');
        expect(fetchFile).not.toHaveBeenCalled();
    });

    it('loads the prompts again when the story language follows the interface into another one', async () => {
        const save = (interfaceLanguage: 'en' | 'zh-TW') => tab.act(() => tab.app.get(ConfigService).saveConfig({ interfaceLanguage }));
        await save('en');
        fetchFile.mockClear();

        await save('zh-TW');
        expect(tab.app.get(AppConfigStore).outputLanguage()).toBe('Traditional Chinese');
        expect(fetchFile).toHaveBeenCalled();
        fetchFile.mockClear();

        await save('zh-TW');
        expect(fetchFile).not.toHaveBeenCalled();
    });
});

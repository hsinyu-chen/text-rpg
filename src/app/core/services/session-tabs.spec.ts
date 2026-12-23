import type { Provider } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../models/types';
import { SyncDevice, SyncWorld } from '../testing/sync-devices';
import { ActiveProfileStore } from './active-profile-store';
import { AppConfigStore } from './app-config-store';
import { CacheManagerService } from './cache-manager.service';
import { ConfigService } from './config.service';
import { FileSystemService } from './file-system.service';
import { GameStateService } from './game-state.service';
import { InjectionService } from './injection.service';
import { LLMConfigService } from './llm-config.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { PromptProfileRegistryService } from './prompt-profile-registry.service';
import { SessionFileService } from './session-file.service';
import { ChatHistoryRepository } from './storage/chat-history.repository';
import { FileRepository } from './storage/file.repository';

/** `file_store` and `chat_store`, which every tab of a browser shares. */
class SharedStores {
    readonly files = new Map<string, { name: string; content: string; tokens?: number }>();
    readonly chat = new Map<string, unknown>();

    providers(): Provider[] {
        const { files, chat } = this;
        return [
            { provide: FileRepository, useValue: {
                save: async (name: string, content: string, tokens?: number) => { files.set(name, { name, content, tokens }); },
                list: async () => [...files.values()],
                clear: async () => files.clear(),
            } },
            { provide: ChatHistoryRepository, useValue: {
                saveMessages: async (messages: ChatMessage[]) => { chat.set('messages', messages); },
                deleteMessages: async () => { chat.delete('messages'); },
                saveSunkUsage: async (usage: unknown) => { chat.set('sunk', usage); },
                deleteSunkUsage: async () => { chat.delete('sunk'); },
            } },
        ];
    }
}

/** The real session, files and settings of each tab, over the stores the tabs share. */
describe('Tabs of one browser', () => {
    const loadPrompts = vi.fn(async () => undefined);
    let world: SyncWorld;
    let stores: SharedStores;
    let tab: SyncDevice;

    const providers = (): Provider[] => [
        ...stores.providers(),
        FileSystemService, SessionFileService, AppConfigStore, ConfigService,
        { provide: HttpClient, useValue: {} },
        { provide: InjectionService, useValue: { loadDynamicInjectionSettings: loadPrompts } },
        { provide: LLMProviderRegistryService, useValue: {
            getActive: () => ({ countTokens: async () => 1 }), getActiveConfig: () => ({}), getActiveModelId: () => '', getActiveModels: () => [],
        } },
        { provide: CacheManagerService, useValue: { resetCacheState: () => undefined, startStorageTimer: () => undefined, cleanupCache: async () => undefined } },
        ...[PromptProfileRegistryService, ActiveProfileStore, LLMConfigService].map(token => ({ provide: token, useValue: {} })),
    ];

    const otherTab = () => new SyncDevice(world, 'another tab', { providers }, tab);
    const loaded = (of: SyncDevice) => of.app.get(GameStateService).loadedFiles();
    const saveStoryLanguage = (outputLanguage: string) => tab.act(() => tab.app.get(ConfigService).saveConfig({ outputLanguage }));

    beforeEach(() => {
        for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
        loadPrompts.mockClear();
        stores = new SharedStores();
        world = new SyncWorld();
        tab = world.device('a tab', { providers });
    });

    afterEach(() => vi.restoreAllMocks());

    it.each([
        ['another story language', 'English'],
        ['the story language as it is', 'default'],
    ])('saving %s leaves each open Book its own files, whichever tab opened a Book last', async (_case, language) => {
        await tab.create('X', ['x1']);
        await tab.create('Y', ['y1']);
        await tab.editFile('X', 'of X');
        await tab.editFile('Y', 'of Y');
        await tab.open('X');
        const other = otherTab();
        await other.open('Y');
        const { lastActiveAt } = tab.book('X');
        world.tick();

        await saveStoryLanguage(language);

        expect([tab.texts('X'), tab.texts('Y')]).toEqual([['x1', 'kb', 'of X'], ['y1', 'kb', 'of Y']]);
        expect([loaded(tab).get('kb.md'), loaded(other).get('kb.md')]).toEqual(['kb|of X', 'kb|of Y']);
        expect(tab.book('X').lastActiveAt).toBe(lastActiveAt);
        expect(loadPrompts).toHaveBeenCalledOnce();
    });

    it('changing the story language in a tab without a Book reads in nothing of the Book open in another one', async () => {
        await tab.create('Y', ['y1']);
        await otherTab().open('Y');

        await saveStoryLanguage('English');

        expect([...loaded(tab)]).toEqual([]);
        expect(tab.app.get(GameStateService).status()).toBe('idle');
        expect(loadPrompts).toHaveBeenCalledOnce();
    });
});

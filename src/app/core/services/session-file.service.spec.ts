import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { CacheManagerService } from './cache-manager.service';
import { FileSystemService } from './file-system.service';
import { GameStateService } from './game-state.service';
import { KnowledgeService } from './knowledge.service';
import { LLMProviderRegistryService } from './llm-provider-registry.service';
import { SessionFileService } from './session-file.service';
import { FileRepository } from './storage/file.repository';

describe('SessionFileService.loadFilesIntoState', () => {
    const fileSystem = { selectDirectory: vi.fn(), syncDiskToDb: vi.fn(), loadInitialFiles: vi.fn() };
    const state = {
        status: signal('idle'),
        loadedFiles: signal(new Map<string, string>()),
        fileTokenCounts: signal(new Map<string, number>()),
        estimatedKbTokens: signal(0),
        kbCacheHash: signal<string | null>('h'),
        currentKbHash: signal('h'),
    };
    let service: SessionFileService;

    beforeEach(() => {
        vi.resetAllMocks();
        state.status.set('idle');
        fileSystem.syncDiskToDb.mockResolvedValue(undefined);
        fileSystem.loadInitialFiles.mockResolvedValue(new Map([['a.md', { content: 'A', tokens: 1 }]]));

        TestBed.configureTestingModule({
            providers: [
                { provide: GameStateService, useValue: state },
                { provide: FileRepository, useValue: {} },
                { provide: FileSystemService, useValue: fileSystem },
                { provide: LLMProviderRegistryService, useValue: { getActiveModelId: () => 'm1' } },
                { provide: CacheManagerService, useValue: {} },
                { provide: KnowledgeService, useValue: { buildKnowledgeBaseParts: () => [] } },
            ],
        });
        service = TestBed.inject(SessionFileService);
    });

    it('syncs the picked folder into file_store, loading, and reads it back without opening a picker', async () => {
        fileSystem.syncDiskToDb.mockImplementation(async () => { expect(state.status()).toBe('loading'); });

        await service.loadFilesIntoState(true);

        expect(fileSystem.syncDiskToDb).toHaveBeenCalledOnce();
        expect(fileSystem.selectDirectory).not.toHaveBeenCalled();
        expect(state.loadedFiles()).toEqual(new Map([['a.md', 'A']]));
        expect(state.status()).toBe('loading');
    });

    it('only reads file_store back when the files are not from a folder', async () => {
        await service.loadFilesIntoState(false);

        expect(fileSystem.syncDiskToDb).not.toHaveBeenCalled();
        expect(state.loadedFiles()).toEqual(new Map([['a.md', 'A']]));
        expect(state.status()).toBe('loading');
    });
});

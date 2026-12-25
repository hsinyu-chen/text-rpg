import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EN_US_LOCALE } from '../constants/locales/en';
import { ZH_TW_LOCALE } from '../constants/locales/zh-tw';
import type { Book } from '../models/types';
import { InMemoryKVStore } from '../testing/in-memory-kv-store';
import { AppConfigStore, type AppConfigShape } from './app-config-store';
import { ConfigService } from './config.service';
import { KVStore } from './kv/kv-store';
import { SessionService } from './session.service';
import { BookRepository } from './storage/book.repository';
import { StoryLanguageService } from './story-language.service';
import { AutoSyncScheduler } from './sync/auto-sync-scheduler.service';

const KEY = 'app_output_language';
const drainTasks = () => new Promise<void>(resolve => setTimeout(resolve));
const CHINESE = [ZH_TW_LOCALE.coreFilenames.BASIC_SETTINGS];
const ENGLISH = [EN_US_LOCALE.coreFilenames.BASIC_SETTINGS];

function setup(library: string[][], kvSeed: Record<string, string> = {}) {
    const bookOf = (names: string[]) => ({ files: names.map(name => ({ name, content: '' })) }) as Book;
    const books = library.map(bookOf);
    const kv = new InMemoryKVStore({ app_interface_language: 'en', ...kvSeed });
    const session = { currentBookId: signal<string | null>(null), lastSavedAt: signal(0) };
    const lastSyncAt = signal(0);
    const list = vi.fn(async () => books);
    TestBed.configureTestingModule({
        providers: [
            { provide: KVStore, useValue: kv },
            { provide: BookRepository, useValue: { list } },
            { provide: SessionService, useValue: session },
            { provide: AutoSyncScheduler, useValue: { lastSyncAt } },
            { provide: ConfigService, useValue: { saveConfig: vi.fn(async (patch: Partial<AppConfigShape>) => { TestBed.inject(AppConfigStore).patch(patch); }) } },
        ],
    });
    const service = TestBed.inject(StoryLanguageService);
    TestBed.tick();
    return {
        service, kv, list, session, lastSyncAt,
        store: TestBed.inject(AppConfigStore),
        saveConfig: TestBed.inject(ConfigService).saveConfig,
        bring: (names: string[]) => { books.push(bookOf(names)); },
    };
}

describe('StoryLanguageService', () => {
    beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
    afterEach(() => { vi.restoreAllMocks(); });

    describe('at the start, with the interface in English and no story language chosen', () => {
        it.each<[string, string[][], string | null]>([
            ['a Chinese Book', [CHINESE], 'Traditional Chinese'],
            ['Books in both languages', [ENGLISH, CHINESE], 'Traditional Chinese'],
            ['a Book whose files have other names', [['notes.md']], 'Traditional Chinese'],
            ['English Books only', [ENGLISH, ENGLISH], 'English'],
            ['an English Book beside a blank one', [[], ENGLISH], 'English'],
            ['only a Book without files', [[]], null],
            ['no Book', [], null],
        ])('%s settles it', async (_what, library, stored) => {
            const { service, kv, store, saveConfig } = setup(library);

            await service.settleAtStart();

            expect(kv.get(KEY)).toBe(stored);
            expect(store.outputLanguage()).toBe(stored ?? 'English');
            expect(saveConfig).not.toHaveBeenCalled();
        });
    });

    it('leaves a chosen language alone and reads no Book for it', async () => {
        const { service, kv, list, lastSyncAt } = setup([ENGLISH], { [KEY]: 'Japanese' });

        await service.settleAtStart();
        lastSyncAt.set(1);
        TestBed.tick();
        await drainTasks();

        expect(kv.get(KEY)).toBe('Japanese');
        expect(list).not.toHaveBeenCalled();
    });

    it.each<[string, (s: ReturnType<typeof setup>) => void]>([
        ['a sync', s => s.lastSyncAt.set(1)],
        ['a Book that opens', s => s.session.currentBookId.set('b1')],
        ['a save into the open Book', s => s.session.lastSavedAt.set(1)],
    ])('is settled, prompts and all, by the first Book %s brings', async (_what, happens) => {
        const s = setup([]);
        await s.service.settleAtStart();
        s.bring(CHINESE);

        happens(s);
        TestBed.tick();
        await drainTasks();

        expect(s.saveConfig).toHaveBeenCalledExactlyOnceWith({ outputLanguage: 'Traditional Chinese' });
        expect(s.kv.get(KEY)).toBe('Traditional Chinese');
    });

    it('takes over what another tab chose meanwhile', async () => {
        const s = setup([]);
        await s.service.settleAtStart();
        s.bring(CHINESE);
        s.kv.set(KEY, 'Japanese');

        s.lastSyncAt.set(1);
        TestBed.tick();
        await drainTasks();

        expect(s.store.outputLanguage()).toBe('Japanese');
        expect(s.kv.get(KEY)).toBe('Japanese');
    });

    it('waits for the start, whose language the prompts are loaded in', async () => {
        const s = setup([CHINESE]);

        s.session.currentBookId.set('b1');
        TestBed.tick();
        await drainTasks();

        expect(s.kv.get(KEY)).toBeNull();
    });

    it('lets the app start when the Books cannot be read', async () => {
        const { service, kv, list } = setup([CHINESE]);
        list.mockRejectedValue(new Error('no database'));

        await expect(service.settleAtStart()).resolves.toBeUndefined();

        expect(kv.get(KEY)).toBeNull();
    });
});

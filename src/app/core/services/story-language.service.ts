import { Injectable, effect, inject, signal, untracked } from '@angular/core';
import { EN_US_LOCALE } from '../constants/locales/en';
import { ZH_TW_LOCALE } from '../constants/locales/zh-tw';
import type { Book } from '../models/types';
import { AppConfigStore } from './app-config-store';
import { ConfigService } from './config.service';
import { SessionService } from './session.service';
import { BookRepository } from './storage/book.repository';
import { AutoSyncScheduler } from './sync/auto-sync-scheduler.service';

/**
 * Settles the story language where none was ever chosen. Without a story it follows the interface language; the first Books
 * with files settle it, so that a story does not change its language with the interface or the system.
 */
@Injectable({ providedIn: 'root' })
export class StoryLanguageService {
    private readonly appConfig = inject(AppConfigStore);
    private readonly config = inject(ConfigService);
    private readonly books = inject(BookRepository);
    private readonly session = inject(SessionService);
    private readonly autoSync = inject(AutoSyncScheduler);
    private readonly started = signal(false);

    constructor() {
        effect(() => {
            // What brings Books here: making or opening one, saving into it, a sync.
            this.session.currentBookId();
            this.session.lastSavedAt();
            this.autoSync.lastSyncAt();
            if (!this.started() || this.appConfig.isOutputLanguageChosen()) return;
            untracked(() => void this.settle());
        });
    }

    /** For the start of the app, before the prompts are loaded: they are those of the story language. */
    async settleAtStart(): Promise<void> {
        try {
            if (this.appConfig.isOutputLanguageChosen()) return;
            const outputLanguage = await this.languageOfBooks();
            if (outputLanguage) this.appConfig.patch({ outputLanguage });
        } catch (e: unknown) {
            console.error('[StoryLanguage] The Books could not be read', e);
        } finally {
            this.started.set(true);
        }
    }

    private async settle(): Promise<void> {
        try {
            const languageOfBooks = await this.languageOfBooks();
            const outputLanguage = this.appConfig.storedOutputLanguage() ?? languageOfBooks;
            if (outputLanguage) await this.config.saveConfig({ outputLanguage });
        } catch (e: unknown) {
            console.error('[StoryLanguage] The language of the Books could not be settled', e);
        }
    }

    /** English when every Book with files is in English: any other may have been told in Chinese, which was the language where none was chosen. */
    private async languageOfBooks(): Promise<string | null> {
        const areEnglish = (await this.books.list()).filter(({ files }) => files.length > 0).map(({ files }) => isEnglish(files));
        if (areEnglish.length === 0) return null;
        return areEnglish.every(Boolean) ? 'English' : 'Traditional Chinese';
    }
}

function isEnglish(files: Book['files']): boolean {
    const names = new Set(files.map(f => f.name));
    return names.has(EN_US_LOCALE.coreFilenames.BASIC_SETTINGS) && !names.has(ZH_TW_LOCALE.coreFilenames.BASIC_SETTINGS);
}

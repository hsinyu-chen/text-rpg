import { Injectable, computed, inject } from '@angular/core';
import { AppConfigStore } from '../services/app-config-store';
import { WINDOW } from '../tokens/window.token';
import {
    FALLBACK_UI_LOCALE_ID,
    UI_LOCALES,
    type TranslationDict,
    type UiLocaleId,
} from './ui-locales';
import { ParamsBag } from './ParamsBag';
import { translateIn } from './translate-in.util';

@Injectable({ providedIn: 'root' })
export class I18nService {
    private appConfig = inject(AppConfigStore);
    private window = inject(WINDOW);

    /** Resolved active language. Tracks `interfaceLanguage` and resolves `'system'`. */
    readonly currentLang = computed<UiLocaleId>(() => {
        const setting = this.appConfig.interfaceLanguage();
        return setting === 'system' ? this.resolveSystemLang() : setting;
    });

    /**
     * Active dictionary, memoized via `computed` so the `pure: false` pipe's
     * per-CD-cycle `translate()` calls don't repeat the `UI_LOCALES.find` walk.
     */
    private readonly currentDict = computed<TranslationDict>(() =>
        UI_LOCALES.find(l => l.id === this.currentLang())?.dictionary ?? {});

    /** The text at the dotted `key` in the active language; see {@link translateIn}. */
    translate(key: string, params?: ParamsBag): string {
        return translateIn(this.currentDict(), key, params);
    }

    private resolveSystemLang(): UiLocaleId {
        const browser = this.window.navigator.language.toLowerCase();
        return UI_LOCALES.find(l => l.matchPrefixes.some(p => browser.startsWith(p)))?.id
            ?? FALLBACK_UI_LOCALE_ID;
    }
}

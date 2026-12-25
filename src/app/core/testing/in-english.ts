import type { Provider } from '@angular/core';
import { en } from '../i18n/dictionaries/en';
import { I18nService } from '../i18n/i18n.service';
import type { I18nMessage, ParamsBag } from '../i18n/ParamsBag';
import { translateIn } from '../i18n/translate-in.util';

/** `message` as the English interface shows it. */
export function inEnglish({ key, params }: I18nMessage): string {
  return translateIn(en, key, params);
}

/** Stands in for the interface's texts where a test needs nothing else of the app's settings. */
export const ENGLISH_TEXTS: Provider = {
  provide: I18nService,
  useValue: { translate: (key: string, params?: ParamsBag) => translateIn(en, key, params) },
};

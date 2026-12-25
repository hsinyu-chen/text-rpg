import type { ParamsBag } from './ParamsBag';
import type { TranslationDict } from './ui-locales';

const PLACEHOLDER_RE = /\{\{\s*(\w+)\s*\}\}/g;

/**
 * The text at the dotted `key` of `dict`, its `{{name}}` placeholders replaced by `params`; the key itself where there is none,
 * which shows a typo in the UI without throwing.
 */
export function translateIn(dict: TranslationDict, key: string, params?: ParamsBag): string {
    const text = key.split('.').reduce<string | TranslationDict | undefined>(
        (at, step) => (at && typeof at === 'object' && step in at ? at[step] : undefined), dict);
    if (typeof text !== 'string') return key;
    if (!params) return text;
    return text.replace(PLACEHOLDER_RE, (match, name: string) => (name in params ? String(params[name] ?? '') : match));
}

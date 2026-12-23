import type { ParamsBag } from '../../i18n/ParamsBag';
import type { AutoSyncNotice } from './auto-sync-notice.service';

/** What to tell the user of the `errors` automatic syncs keep meeting; empty without any. */
export function syncErrorText(
    { errors, names }: Pick<AutoSyncNotice, 'errors' | 'names'>, translate: (key: string, params?: ParamsBag) => string,
): string {
    const items = errors.filter(e => e.op !== 'list');
    const unlisted = errors.find(e => e.op === 'list');

    const sentences: string[] = [];
    if (items.length > 0) {
        const key = names.length === 0 ? 'unnamed' : items.length > 1 ? 'more' : 'named';
        sentences.push(translate(`sync.repeatedErrors.${key}`, { count: items.length, names: names.join(', '), message: items[0].message }));
    }
    if (unlisted) sentences.push(translate('sync.repeatedErrors.unlisted', { message: unlisted.message }));
    return sentences.join(' ');
}

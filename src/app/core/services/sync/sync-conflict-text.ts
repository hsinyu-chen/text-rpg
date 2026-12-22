import type { ParamsBag } from '../../i18n/ParamsBag';
import type { SyncConflict } from './sync.types';

/** What to tell the user of `conflicts`, `openBookId` being the Book open once they were settled; empty without any. */
export function syncConflictText(
    conflicts: readonly SyncConflict[], openBookId: string | null, translate: (key: string, params?: ParamsBag) => string,
): string {
    const kept = conflicts.filter(c => c.outcome === 'kept');
    const deleted = conflicts.filter(c => c.outcome === 'deleted');
    const left = conflicts.filter(c => c.outcome === 'left');

    const sentences = deleted.map(c => translate('ui.CONFLICT_COPY_SAVED_DELETED', { name: c.copy.name }));
    if (kept.length === 1) sentences.push(translate('sync.conflicts.keptOne', { name: kept[0].name, copy: kept[0].copy.name }));
    if (kept.length > 1) sentences.push(translate('sync.conflicts.keptMany', { count: kept.length }));
    if ([...kept, ...deleted].some(c => c.copy.id === openBookId)) sentences.push(translate('sync.conflicts.openIsCopy'));
    if (left.length > 0) sentences.push(translate('sync.conflicts.left', { names: left.map(c => c.name).join(', ') }));
    return sentences.join(' ');
}

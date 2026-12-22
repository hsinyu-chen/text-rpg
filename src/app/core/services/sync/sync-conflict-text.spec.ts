import { describe, expect, it } from 'vitest';
import { UI_LOCALES } from '../../i18n/ui-locales';
import { syncConflictText } from './sync-conflict-text';
import type { SyncConflict } from './sync.types';

const translate = (key: string, params?: Record<string, unknown>) => [key, ...Object.values(params ?? {})].join('|');
const kept = (n: number): SyncConflict => ({ bookId: `b${n}`, name: `Act ${n}`, outcome: 'kept', copy: { id: `c${n}`, name: `Copy ${n}` } });
const deleted: SyncConflict = { bookId: 'b8', name: 'Act 8', outcome: 'deleted', copy: { id: 'c8', name: 'Copy 8' } };
const left = (n: number): SyncConflict => ({ bookId: `b${n}`, name: `Act ${n}`, outcome: 'left' });

describe('syncConflictText', () => {
    it.each<[string, SyncConflict[], string | null, string]>([
        ['nothing without a conflict', [], 'b1', ''],
        ['the Book and its copy', [kept(1)], null, 'sync.conflicts.keptOne|Act 1|Copy 1'],
        ['how many Books', [kept(1), kept(2)], 'b1', 'sync.conflicts.keptMany|2'],
        ['that the open Book is now a copy', [kept(1), kept(2)], 'c2', 'sync.conflicts.keptMany|2 sync.conflicts.openIsCopy'],
        ['a Book deleted elsewhere, open or not', [deleted], 'c8', 'ui.CONFLICT_COPY_SAVED_DELETED|Copy 8 sync.conflicts.openIsCopy'],
        ['every Book a push-only sync left', [left(1), left(2)], 'b1', 'sync.conflicts.left|Act 1, Act 2'],
        ['deletions, then copies', [kept(1), deleted], null, 'ui.CONFLICT_COPY_SAVED_DELETED|Copy 8 sync.conflicts.keptOne|Act 1|Copy 1'],
    ])('tells %s', (_what, conflicts, open, text) => {
        expect(syncConflictText(conflicts, open, translate)).toBe(text);
    });

    it('has a text in every language for each key', () => {
        for (const { dictionary } of UI_LOCALES) {
            const { conflicts } = dictionary['sync'] as unknown as { conflicts: Record<string, string> };
            expect(Object.keys(conflicts).sort()).toEqual(['keptMany', 'keptOne', 'left', 'openIsCopy']);
        }
    });
});

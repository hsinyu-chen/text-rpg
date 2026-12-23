import { describe, expect, it } from 'vitest';
import { UI_LOCALES } from '../../i18n/ui-locales';
import { syncErrorText } from './sync-error-text';
import type { SyncError } from './sync.types';

const translate = (key: string, params?: Record<string, unknown>) => [key, ...Object.values(params ?? {})].join('|');
const failed = (n: number): SyncError => ({ resource: 'book', id: `b${n}`, op: 'upload', message: `reason ${n}` });
const unlisted: SyncError = { resource: 'collection', id: '', op: 'list', message: 'denied' };

describe('syncErrorText', () => {
    it.each<[string, SyncError[], string[], string]>([
        ['nothing without an error', [], [], ''],
        ['the one item by name, and why', [failed(1)], ['Act 1'], 'sync.repeatedErrors.named|1|Act 1|reason 1'],
        ['how many items, all by name, and the first reason', [failed(1), failed(2)], ['Act 1', 'Act 2'], 'sync.repeatedErrors.more|2|Act 1, Act 2|reason 1'],
        ['how many items, some by name', [failed(1), failed(2), failed(3)], ['Act 1', 'Act 2'], 'sync.repeatedErrors.more|3|Act 1, Act 2|reason 1'],
        ['how many items none of which has a name', [failed(1), failed(2)], [], 'sync.repeatedErrors.unnamed|2||reason 1'],
        ['that the deletions could not be read', [unlisted, { ...unlisted, resource: 'book' }], [], 'sync.repeatedErrors.unlisted|denied'],
        ['of items and of the deletions apart', [unlisted, failed(1)], ['Act 1'], 'sync.repeatedErrors.named|1|Act 1|reason 1 sync.repeatedErrors.unlisted|denied'],
    ])('tells %s', (_what, errors, names, text) => {
        expect(syncErrorText({ errors, names }, translate)).toBe(text);
    });

    it('has a Chinese text for items without a name that reads as well for one', () => {
        const { repeatedErrors } = UI_LOCALES.find(l => l.id === 'zh-TW')!.dictionary['sync'] as unknown as { repeatedErrors: Record<string, string> };
        expect(repeatedErrors['unnamed']).toMatch(/^自動同步有 \{\{count\}\} 個項目一直失敗，這台查不到名稱。/);
    });

    it('has a text in every language for each key', () => {
        for (const { dictionary } of UI_LOCALES) {
            const { repeatedErrors } = dictionary['sync'] as unknown as { repeatedErrors: Record<string, string> };
            expect(Object.keys(repeatedErrors).sort()).toEqual(['more', 'named', 'unlisted', 'unnamed']);
        }
    });
});

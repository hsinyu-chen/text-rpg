import { describe, expect, it } from 'vitest';
import type { Book, ChatMessage } from '../../models/types';
import { holdsAllOf } from './book-containment';
import { cleanBookForSync } from './clean.util';

const FULL: ChatMessage = {
    id: 'm1', role: 'model', content: 'story', summary: 'summary', correction: 'correction', character_log: ['c'], inventory_log: ['i'],
    quest_log: ['q'], world_log: ['w'], stat_delta: [{ key: 'hp', delta: -1 }], isRefOnly: true,
};

const book = (messages: ChatMessage[], files: Book['files'] = []): Book => cleanBookForSync({ id: 'X', messages, files });
const file = (name: string, content: string) => ({ name, content });

describe('holdsAllOf', () => {
    it('holds for the same Book, and for one that only went on', () => {
        expect(holdsAllOf(book([FULL]), book([FULL]))).toBe(true);
        expect(holdsAllOf(book([FULL, { id: 'm2', role: 'user', content: 'on' }], [file('a.md', 'a')]), book([FULL]))).toBe(true);
        expect(holdsAllOf(book([]), book([]))).toBe(true);
    });

    it.each<[string, Partial<ChatMessage>]>([
        ['content', { content: 'another' }], ['summary', { summary: 'another' }], ['correction', { correction: 'another' }],
        ['character_log', { character_log: ['c', 'd'] }], ['inventory_log', { inventory_log: undefined }], ['quest_log', { quest_log: [] }],
        ['world_log', { world_log: ['v'] }], ['stat_delta', { stat_delta: undefined }], ['isRefOnly', { isRefOnly: false }],
    ])('does not hold when the %s of a message differs', (_field, change) => {
        expect(holdsAllOf(book([{ ...FULL, ...change }]), book([FULL]))).toBe(false);
        expect(holdsAllOf(book([FULL]), book([{ ...FULL, ...change }]))).toBe(false);
    });

    it('does not look at how a message was generated, or at the Book\'s name and time', () => {
        const other = { ...book([{ ...FULL, thought: 'hm', usage: { prompt: 1, candidates: 1, cached: 0 } } as ChatMessage]), name: 'Renamed', lastActiveAt: 9 };

        expect(holdsAllOf(book([FULL]), other)).toBe(true);
    });

    it('takes a field that is absent for one that is empty', () => {
        const bare: ChatMessage = { id: 'm1', role: 'model', content: 'story' };

        expect(holdsAllOf(book([bare]), book([{ ...bare, summary: '', quest_log: [], isRefOnly: false }]))).toBe(true);
    });

    it('does not hold without one of the messages or files, or with another content of a file', () => {
        expect(holdsAllOf(book([]), book([FULL]))).toBe(false);
        expect(holdsAllOf(book([]), book([], [file('a.md', '')]))).toBe(false);
        expect(holdsAllOf(book([], [file('a.md', 'new')]), book([], [file('a.md', 'old')]))).toBe(false);
        expect(holdsAllOf(book([], [file('a.md', 'a'), file('b.md', 'b')]), book([], [file('b.md', 'b')]))).toBe(true);
    });

    it('holds neither way when one of the two has a damaged message or file, but for the same version', () => {
        for (const damaged of [book([FULL, null as unknown as ChatMessage]), book([FULL], ['a.md' as unknown as Book['files'][number]])]) {
            expect(holdsAllOf(damaged, book([FULL]))).toBe(false);
            expect(holdsAllOf(book([FULL]), damaged)).toBe(false);
            expect(holdsAllOf(damaged, structuredClone(damaged))).toBe(true);
        }
    });
});

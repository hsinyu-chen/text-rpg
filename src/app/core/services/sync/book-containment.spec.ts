import { describe, expect, it } from 'vitest';
import { LOCALES } from '../../constants/locales';
import type { Book, ChatMessage } from '../../models/types';
import { contentOf, holdsAllOf, markOf, partsOf } from './book-containment';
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

describe('what loading a stored Book changes in it', () => {
    /** Whether each holds all of the other, and whether they count as one content and length. */
    const compared = (a: Book, b: Book) => [holdsAllOf(a, b), holdsAllOf(b, a), contentOf(a) === contentOf(b), partsOf(a) === partsOf(b)];
    const on: ChatMessage = { id: 'm2', role: 'user', content: 'on' };

    it.each<[string, Partial<ChatMessage>, Partial<ChatMessage>]>([
        ['LaTeX in the content', { content: 'HP $\\rightarrow$ 50' }, { content: 'HP → 50' }],
        ['LaTeX in the summary', { summary: '$\\alpha$ 門開了' }, { summary: 'α 門開了' }],
        ['LaTeX in the logs', { character_log: ['好感 $5 \\times 2$'], inventory_log: ['\\rightarrow 鑰匙'], quest_log: ['$\\to$ 燈塔'], world_log: ['\\(a \\to b\\)'] },
            { character_log: ['好感 5 × 2'], inventory_log: ['→ 鑰匙'], quest_log: ['→ 燈塔'], world_log: ['a → b'] }],
        ['the old mark of a correction', { correction: undefined, isCorrection: true } as Partial<ChatMessage>, { correction: '(legacy correction — original note unavailable)' }],
    ])('is no difference: %s', (_what, stored, loaded) => {
        expect(compared(book([{ ...FULL, ...stored }]), book([{ ...FULL, ...loaded }]))).toEqual([true, true, true, true]);
    });

    it.each(['save', ...Object.values(LOCALES).map(l => l.intentTags.SAVE)])('is no difference: a message of the intent %s', intent => {
        expect(compared(book([FULL, { ...on, intent }]), book([FULL]))).toEqual([true, true, true, true]);
    });

    it('hides neither another text with LaTeX nor a message less beside those left out', () => {
        const save: ChatMessage = { id: 's1', role: 'user', content: 'save', intent: 'save' };

        expect(compared(book([{ ...FULL, summary: '$\\alpha$ 門' }]), book([{ ...FULL, summary: 'β 門' }]))).toEqual([false, false, false, true]);
        expect(compared(book([FULL, save]), book([FULL, on]))).toEqual([false, true, false, false]);
    });
});

describe('the mark of a Book', () => {
    const plain = book([FULL, { id: 'm2', role: 'user', content: 'on' }], [file('a.md', 'a'), file('b.md', 'b')]);
    const edited = (edit: (b: Book) => void): Book => {
        const other = structuredClone(plain);
        edit(other);
        return other;
    };

    it.each<[string, (b: Book) => void]>([
        ['its name, folder and time', b => { Object.assign(b, { name: 'Renamed', collectionId: 'c2', lastActiveAt: 9 }); }],
        ['how a message was generated', b => { b.messages[0].thought = 'hm'; }],
        ['the order of its messages and files', b => { b.messages.reverse(); b.files.reverse(); }],
        ['an empty field instead of an absent one', b => { b.messages[1].summary = ''; }],
        ['the tokens counted of a file', b => { b.files[0].tokens = 5; }],
    ])('has the same content whatever %s', (_what, edit) => {
        const other = edited(edit);

        expect([holdsAllOf(other, plain), holdsAllOf(plain, other)]).toEqual([true, true]);
        expect([contentOf(other), partsOf(other)]).toEqual([contentOf(plain), partsOf(plain)]);
    });

    it.each<[string, (b: Book) => void, number]>([
        ['content', b => { b.messages[1].content = 'off'; }, 4], ['summary', b => { b.messages[1].summary = 's'; }, 4], ['correction', b => { b.messages[1].correction = 's'; }, 4],
        ['character log', b => { b.messages[1].character_log = ['s']; }, 4], ['inventory log', b => { b.messages[1].inventory_log = ['s']; }, 4],
        ['quest log', b => { b.messages[1].quest_log = ['s']; }, 4], ['world log', b => { b.messages[1].world_log = ['s']; }, 4],
        ['stat change', b => { b.messages[1].stat_delta = [{ key: 'hp', delta: 1 }]; }, 4], ['place in the context', b => { b.messages[1].isRefOnly = true; }, 4],
        ['id', b => { b.messages[1].id = 'm3'; }, 4], ['absence', b => { b.messages.pop(); }, 3],
        ['KB file', b => { b.files[0].content = 'c'; }, 4], ['KB file\'s name', b => { b.files[0].name = 'c.md'; }, 4], ['KB file\'s absence', b => { b.files.pop(); }, 3],
    ])('has another content for another %s', (_what, edit, parts) => {
        const other = edited(edit);

        expect(contentOf(other)).not.toBe(contentOf(plain));
        expect(partsOf(other)).toBe(parts);
    });

    it('tells its name, folder, content and parts, and nothing with a damaged part', () => {
        expect(markOf({ ...plain, name: 'N', collectionId: 'c1' })).toEqual({ name: 'N', collectionId: 'c1', content: contentOf(plain), parts: 4 });
        expect(markOf(book([FULL, null as unknown as ChatMessage]))).toBeUndefined();
    });
});

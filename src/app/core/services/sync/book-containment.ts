import type { Book, ChatMessage } from '../../models/types';
import { contentHash } from '../../utils/content-hash.util';
import { convertLatexToSymbols } from '../../utils/latex.util';
import { withoutLegacyForms } from '../../utils/legacy-message.util';

/** The parts of a message a player would miss; how it was generated (thought, usage, progress) is not among them. */
const MESSAGE_FIELDS = [
    'content', 'summary', 'correction', 'character_log', 'inventory_log', 'quest_log', 'world_log', 'stat_delta', 'isRefOnly',
] as const satisfies readonly (keyof ChatMessage)[];

/**
 * One text per value; a field that is absent and one that is empty hold the same. Texts are taken with their LaTeX converted,
 * which a device does to a stored Book only once it opens it.
 */
function comparable(value: unknown): string {
    const empty = value === undefined || value === null || value === '' || value === false || (Array.isArray(value) && value.length === 0);
    return empty ? '' : JSON.stringify(value, (_key, part: unknown) => (typeof part === 'string' ? convertLatexToSymbols(part) : part));
}

/** Whether some message or file of `book` is not an object, so that nothing can be told of what it held. */
export function hasDamagedPart(book: Book): boolean {
    return [...book.messages, ...book.files].some(part => part === null || typeof part !== 'object');
}

/**
 * Whether `holder` has every message and every KB file of `other` as `other` has it once both are loaded, so that `other` can
 * be replaced by it unmissed. When either has a damaged part, only if both hold exactly the same.
 */
export function holdsAllOf(holder: Book, other: Book): boolean {
    if (hasDamagedPart(holder) || hasDamagedPart(other)) {
        return JSON.stringify([holder.messages, holder.files]) === JSON.stringify([other.messages, other.files]);
    }
    const messages = new Map(withoutLegacyForms(holder.messages).map(m => [m.id, m]));
    const files = new Map(holder.files.map(f => [f.name, f.content]));
    return other.files.every(f => files.get(f.name) === f.content)
        && withoutLegacyForms(other.messages).every(m => {
            const own = messages.get(m.id);
            return own !== undefined && MESSAGE_FIELDS.every(field => comparable(own[field]) === comparable(m[field]));
        });
}

/** What a Book was at some time, enough to tell later what changed in it since. */
export interface BookMark {
    readonly name: string;
    readonly collectionId: string;
    /** The {@link contentOf} it had. */
    readonly content: string;
    /** The {@link partsOf} it had. */
    readonly parts: number;
}

/** A hash of all {@link holdsAllOf} compares of `book`, the order of its messages and files left out. */
export function contentOf(book: Book): string {
    return contentHash(JSON.stringify([
        withoutLegacyForms(book.messages).map(m => JSON.stringify([m.id, ...MESSAGE_FIELDS.map(field => comparable(m[field]))])).sort(),
        book.files.map(f => JSON.stringify([f.name, f.content])).sort(),
    ]));
}

/** How many messages and KB files `book` has once it is loaded. */
export function partsOf(book: Book): number {
    return withoutLegacyForms(book.messages).length + book.files.length;
}

/** The mark of `book`; none for one with a damaged part. */
export function markOf(book: Book): BookMark | undefined {
    if (hasDamagedPart(book)) return undefined;
    return { name: book.name, collectionId: book.collectionId, content: contentOf(book), parts: partsOf(book) };
}

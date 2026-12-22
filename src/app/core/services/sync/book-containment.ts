import type { Book, ChatMessage } from '../../models/types';

/** The parts of a message a player would miss; how it was generated (thought, usage, progress) is not among them. */
const MESSAGE_FIELDS = [
    'content', 'summary', 'correction', 'character_log', 'inventory_log', 'quest_log', 'world_log', 'stat_delta', 'isRefOnly',
] as const satisfies readonly (keyof ChatMessage)[];

/** One text per value; a field that is absent and one that is empty hold the same. */
function comparable(value: unknown): string {
    const empty = value === undefined || value === null || value === '' || value === false || (Array.isArray(value) && value.length === 0);
    return empty ? '' : JSON.stringify(value);
}

/** Whether some message or file of `book` is not an object, so that nothing can be told of what it held. */
export function hasDamagedPart(book: Book): boolean {
    return [...book.messages, ...book.files].some(part => part === null || typeof part !== 'object');
}

/**
 * Whether `holder` has every message and every KB file of `other` as `other` has it, so that `other` can be replaced by it
 * unmissed. When either has a damaged part, only if both hold exactly the same.
 */
export function holdsAllOf(holder: Book, other: Book): boolean {
    if (hasDamagedPart(holder) || hasDamagedPart(other)) {
        return JSON.stringify([holder.messages, holder.files]) === JSON.stringify([other.messages, other.files]);
    }
    const messages = new Map(holder.messages.map(m => [m.id, m]));
    const files = new Map(holder.files.map(f => [f.name, f.content]));
    return other.files.every(f => files.get(f.name) === f.content)
        && other.messages.every(m => {
            const own = messages.get(m.id);
            return own !== undefined && MESSAGE_FIELDS.every(field => comparable(own[field]) === comparable(m[field]));
        });
}

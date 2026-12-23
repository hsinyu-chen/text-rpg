/** A 32-bit hash of `text` as a decimal string, line endings taken as LF; `'0'` for `''`. */
export function contentHash(text: string): string {
    const normalized = text.replace(/\r\n/g, '\n');
    let hash = 0;
    for (let i = 0; i < normalized.length; i++) {
        hash = ((hash << 5) - hash) + normalized.charCodeAt(i);
        hash |= 0;
    }
    return hash.toString();
}

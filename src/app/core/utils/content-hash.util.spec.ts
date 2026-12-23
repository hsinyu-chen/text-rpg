import { describe, expect, it } from 'vitest';
import { contentHash } from './content-hash.util';

describe('contentHash', () => {
    it.each([
        ['plain text', 'Tidemouth harbour', '903471444'],
        ['text with leading and trailing whitespace, kept', '  a\nb \n', '-658545821'],
        ['the empty string', '', '0'],
    ])('gives the hash stored for prompts and server caches for %s', (_case, text, expected) => {
        expect(contentHash(text)).toBe(expected);
    });

    it('hashes CRLF and LF line endings alike', () => {
        expect(contentHash('a\r\nb\r\n')).toBe(contentHash('a\nb\n'));
        expect(contentHash('a\r\nb\r\n')).toBe('2902385');
    });

    it('changes with the content', () => {
        expect(contentHash('a\nb')).not.toBe(contentHash('a\nc'));
    });
});

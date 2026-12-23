import { describe, expect, it } from 'vitest';
import { normalizeText } from './normalize-text.util';

describe('normalizeText', () => {
    it.each([
        ['CRLF', 'a\r\nb\r\n', 'a\nb\n'],
        ['a lone CR', 'a\rb\r', 'a\nb\n'],
        ['a CR before a CRLF, which are two line ends', 'a\r\r\nb', 'a\n\nb'],
        ['LF', 'a\n\nb', 'a\n\nb'],
        ['a leading byte order mark', '\uFEFFa\uFEFF', 'a\uFEFF'],
    ])('takes %s', (_case, text, expected) => {
        expect(normalizeText(text)).toBe(expected);
    });
});

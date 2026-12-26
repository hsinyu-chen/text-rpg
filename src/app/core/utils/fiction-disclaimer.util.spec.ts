import { describe, expect, it } from 'vitest';
import { stripFictionDisclaimer } from './fiction-disclaimer.util';

describe('stripFictionDisclaimer', () => {
    it.each([
        ['at the start', '<CREATIVE FICTION CONTEXT>\n他推開門。', '他推開門。'],
        ['after the scene header', '[1000年 / 旅店 / 程楊宗]\n\n<CREATIVE FICTION CONTEXT>\n他推開門。', '[1000年 / 旅店 / 程楊宗]\n\n他推開門。'],
        ['after a header with an alias', '[1000年 / 旅店 / 程楊宗[阿宗](清醒)]\n<creative fiction context>他推開門。', '[1000年 / 旅店 / 程楊宗[阿宗](清醒)]\n他推開門。'],
        ['after a stored header that is broken behind the alias', '[1000年 / 旅店 / 程楊宗[阿宗]\n(清醒)]\n\n<CREATIVE FICTION CONTEXT>\n他推開門。', '[1000年 / 旅店 / 程楊宗[阿宗]\n(清醒)]\n\n他推開門。'],
        ['not when it is missing', '[1000年 / 旅店 / 程楊宗]\n\n他推開門。', '[1000年 / 旅店 / 程楊宗]\n\n他推開門。'],
    ])('removes the line %s', (_, text, left) => {
        expect(stripFictionDisclaimer(text)).toBe(left);
    });
});

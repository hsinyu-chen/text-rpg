import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import enScript from '../../../../public/assets/system_files/en/postprocess_template.js' with { loader: 'text' };
import enLocalScript from '../../../../public/assets/system_files/en/profiles/local/postprocess_template.js' with { loader: 'text' };
import zhScript from '../../../../public/assets/system_files/zh-tw/postprocess_template.js' with { loader: 'text' };
import zhLocalScript from '../../../../public/assets/system_files/zh-tw/profiles/local/postprocess_template.js' with { loader: 'text' };
import { GameStateService } from './game-state.service';
import { PostProcessorService, type PostProcessFields } from './post-processor.service';
import { KVStore } from './kv/kv-store';
import { InMemoryKVStore } from '../testing/in-memory-kv-store';

const FIELDS: PostProcessFields = {
    story: '程楊宗推開酒館的木門，王大福抬頭看了一眼。',
    summary: '程楊宗進了酒館。',
    character_log: [],
    inventory_log: [],
    quest_log: [],
    world_log: []
};

describe('PostProcessorService', () => {
    const script = signal('');
    let snackBar: { open: ReturnType<typeof vi.fn> };

    beforeEach(() => {
        script.set('');
        snackBar = { open: vi.fn() };
        TestBed.configureTestingModule({
            providers: [
                { provide: KVStore, useValue: new InMemoryKVStore() },
                { provide: GameStateService, useValue: { postProcessScript: script } },
                { provide: MatSnackBar, useValue: snackBar }
            ]
        });
    });

    describe.each([['default', zhScript], ['local', zhLocalScript]])('the Traditional Chinese script of the %s profile', (_, shipped) => {
        const storyOf = (story: string) => {
            script.set(shipped);
            const result = TestBed.inject(PostProcessorService).process({ ...FIELDS, story });
            expect(snackBar.open).not.toHaveBeenCalled();
            return result.story;
        };

        it.each([
            ['當前進度與當前的任務', '目前進度與目前的任務'],
            ['他看了看屏幕上的數據。當前，沒有人說話。', '他看了看螢幕上的資料。目前，沒有人說話。']
        ])('words %s as in Taiwan', (story, worded) => {
            expect(storyOf(story)).toBe(worded);
        });

        it.each([
            '當前方地平線亮起', '當前往渡口的船靠岸', '當前面的人停下腳步', '當前來求見的人散去',
            '他正當前鋒', '眾人應當前進', '這不是適當前提', '衣著相當前衛', '大敵當前，誰也不敢退'
        ])(
            'leaves %s, which does not speak of the present', story => {
                expect(storyOf(story)).toBe(story);
            }
        );
    });

    describe.each([['en', enScript], ['en local', enLocalScript], ['zh-tw', zhScript], ['zh-tw local', zhLocalScript]])('the %s script and the scene header', (_, shipped) => {
        it.each([
            ['[1000年 / 旅店 / 程楊宗]他推開門。', '[1000年 / 旅店 / 程楊宗]\n他推開門。'],
            ['[1000年 / 旅店 / 程楊宗[阿宗](清醒), 王如花[阿花]]他推開門。', '[1000年 / 旅店 / 程楊宗[阿宗](清醒), 王如花[阿花]]\n他推開門。'],
            ['[1000年 / 旅店 / 程楊宗[阿宗](清醒)]\n\n他推開門。', '[1000年 / 旅店 / 程楊宗[阿宗](清醒)]\n\n他推開門。']
        ])('puts the story of %j on its own line', (story, separated) => {
            script.set(shipped);
            expect(TestBed.inject(PostProcessorService).process({ ...FIELDS, story }).story).toBe(separated);
        });
    });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { MonacoLoaderService } from '@app/core/services/monaco-loader.service';
import { MonacoEditorComponent } from './monaco-editor.component';

const LF = 1;

/** What Monaco takes for the end of a line. */
const LINE_END = /\r\n|\r|\n/;

/** A Monaco model as Windows makes one: its lines end in CRLF, and it gives them so unless asked for LF. */
class WindowsModel {
    private lines: string[];
    private readonly listeners: (() => void)[] = [];

    constructor(text: string) {
        this.lines = text.split(LINE_END);
    }

    getValue(eol?: number): string {
        return this.lines.join(eol === LF ? '\n' : '\r\n');
    }

    getValueInRange(range: { startLineNumber: number; endLineNumber: number }, eol?: number): string {
        return this.lines.slice(range.startLineNumber - 1, range.endLineNumber).join(eol === LF ? '\n' : '\r\n');
    }

    setValue(text: string): void {
        this.lines = text.split(LINE_END);
        this.listeners.forEach(listener => listener());
    }

    onDidChangeContent(listener: () => void) {
        this.listeners.push(listener);
        return { dispose: () => undefined };
    }

    getLanguageId(): string { return 'markdown'; }
    dispose(): void { /* holds nothing */ }
}

/** A code editor on `model`; `mouseUp` ends a selection of its first two lines. */
class FakeEditor {
    mouseUp: () => void = () => undefined;
    private changed: () => void = () => undefined;

    constructor(private model: WindowsModel | null) {
        model?.onDidChangeContent(() => this.changed());
    }

    getModel() { return this.model; }
    setModel(model: WindowsModel | null) {
        this.model = model;
        model?.onDidChangeContent(() => { if (this.model === model) this.changed(); });
    }
    getValue() { return this.model!.getValue(); }
    setValue(text: string) { this.model!.setValue(text); }
    getSelection() { return { startLineNumber: 1, endLineNumber: 2, isEmpty: () => false }; }
    onDidChangeModelContent(listener: () => void) { this.changed = listener; }
    onDidBlurEditorText() { /* never blurs */ }
    onKeyUp() { return { dispose: () => undefined }; }
    onMouseUp(listener: () => void) {
        this.mouseUp = listener;
        return { dispose: () => undefined };
    }
    updateOptions() { /* has none */ }
    layout() { /* shows nothing */ }
    dispose() { /* holds nothing */ }
}

interface ModelPair { original: WindowsModel; modified: WindowsModel }

class FakeDiffEditor {
    private readonly original = new FakeEditor(null);
    private readonly modified = new FakeEditor(null);
    private models: ModelPair | null = null;

    getModel() { return this.models; }
    setModel(models: ModelPair) { this.models = models; }
    getOriginalEditor() { return this.original; }
    getModifiedEditor() { return this.modified; }
    onDidChangeModel() { return { dispose: () => undefined }; }
    updateOptions() { /* has none */ }
    layout() { /* shows nothing */ }
    dispose() { /* holds nothing */ }
}

describe('MonacoEditorComponent giving out its text', () => {
    beforeEach(() => {
        vi.stubGlobal('monaco', {
            Uri: { parse: (uri: string) => uri },
            editor: {
                EndOfLinePreference: { TextDefined: 0, LF, CRLF: 2 },
                create: (_host: unknown, { value }: { value: string }) => new FakeEditor(new WindowsModel(value)),
                createDiffEditor: () => new FakeDiffEditor(),
                createModel: (text: string) => new WindowsModel(text),
                setTheme: () => undefined,
                setModelLanguage: () => undefined,
            },
        });
        TestBed.configureTestingModule({
            providers: [{ provide: MonacoLoaderService, useValue: { load: async () => undefined } }],
        });
    });

    afterEach(() => vi.unstubAllGlobals());

    /** The editor with `inputs` and `value` set, once Monaco has made it, and what it has given out. */
    async function setup(inputs: Record<string, unknown>, value = '') {
        const fixture = TestBed.createComponent(MonacoEditorComponent);
        const component = fixture.componentInstance;
        const given = { changes: [] as string[], values: [] as string[], selections: [] as (string | undefined)[] };
        component.registerOnChange(text => given.changes.push(text));
        component.valueChange.subscribe(text => given.values.push(text));
        component.selectionChange.subscribe(selection => given.selections.push(selection?.text));
        for (const [name, input] of Object.entries(inputs)) fixture.componentRef.setInput(name, input);
        component.writeValue(value);
        await vi.waitFor(async () => {
            await fixture.whenStable();
            expect(component.getEditor()).not.toBeNull();
        });
        await fixture.whenStable();
        return { fixture, component, given };
    }

    it('gives the text typed and selected in a plain editor with LF line ends', async () => {
        const { component, given } = await setup({}, 'a\r\nb');
        const editor = component.getEditor() as unknown as FakeEditor;
        component.writeValue('a\r\nb');
        component.writeValue('a\nb');
        expect(given.changes).toEqual([]);

        editor.getModel()!.setValue('a\r\nb\r\nc');
        editor.mouseUp();

        expect(given).toEqual({ changes: ['a\nb\nc'], values: ['a\nb\nc'], selections: ['a\nb'] });
    });

    it('gives the text of each file with LF line ends', async () => {
        const { fixture, component, given } = await setup({ multiModelMode: true, files: new Map([['a.md', 'a\r\n1'], ['b.md', 'b\n1']]), activeFile: 'a.md' });
        expect([component.getFileContent('a.md'), component.getFileContent('b.md'), component.getFileContent('c.md')]).toEqual(['a\n1', 'b\n1', undefined]);

        fixture.componentRef.setInput('activeFile', 'b.md');
        await fixture.whenStable();
        component.updateFileContent('b.md', 'b\r\n2');

        expect(given.values).toEqual(['b\n2']);
        expect(component.getFileContent('b.md')).toBe('b\n2');
    });

    it('gives nothing out of a diff that was only set, and an edit with LF line ends', async () => {
        const { fixture, component, given } = await setup({ isDiff: true, originalValue: 'a\r\nb' }, 'a\r\nc');
        component.writeValue('a\nc');
        fixture.componentRef.setInput('originalValue', 'a\nb');
        await fixture.whenStable();
        expect(given.changes).toEqual([]);

        (component.getEditor() as unknown as FakeDiffEditor).getModel()!.modified.setValue('a\r\nd');

        expect(given).toEqual({ changes: ['a\nd'], values: ['a\nd'], selections: [] });
    });

    it.each([
        ['a lone CR', 'a\rb'],
        ['a CR before a CRLF', 'a\r\r\nb'],
    ])('gives nothing out of a diff that was only set to texts with %s', async (_case, text) => {
        const { fixture, component, given } = await setup({ isDiff: true, originalValue: text }, text);
        component.writeValue(text);
        fixture.componentRef.setInput('originalValue', `${text}\r`);
        await fixture.whenStable();

        expect(given).toEqual({ changes: [], values: [], selections: [] });
    });
});

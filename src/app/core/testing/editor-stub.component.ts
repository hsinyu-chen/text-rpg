import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { NG_VALUE_ACCESSOR, type ControlValueAccessor } from '@angular/forms';

/** Stands in for the Monaco editor, which loads its library from the page. It shows nothing. */
@Component({ selector: 'app-monaco-editor', template: '', changeDetection: ChangeDetectionStrategy.OnPush, providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: EditorStub, multi: true }] })
export class EditorStub implements ControlValueAccessor {
  readonly options = input<unknown>();
  readonly language = input<string>();
  readonly isDiff = input<boolean>();
  readonly originalValue = input<string>();
  /** The text it was last given. */
  text: string | null = null;
  /** Reports `text` as the editor's, as a player's edit does. */
  edit: (text: string) => void = () => undefined;

  /** The editor reports the text it is given, too. */
  writeValue(text: string | null): void {
    this.text = text;
    if (text !== null) this.edit(text);
  }
  registerOnChange(report: (text: string) => void): void { this.edit = report; }
  registerOnTouched(): void { /* reports nothing */ }
}

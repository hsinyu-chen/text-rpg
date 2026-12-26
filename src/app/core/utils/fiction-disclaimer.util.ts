import { BRACKETED } from './scene-header.util';

/** A line that stored stories may open with, before or after their scene header; it is neither shown nor sent to the model. */
const FICTION_DISCLAIMER_PATTERN = new RegExp(String.raw`^(${BRACKETED}\s*)?<CREATIVE FICTION CONTEXT>\s*`, 'i');

/** A story's text without that line; the scene header in front of it stays. */
export function stripFictionDisclaimer(text: string): string {
    return text.replace(FICTION_DISCLAIMER_PATTERN, '$1');
}

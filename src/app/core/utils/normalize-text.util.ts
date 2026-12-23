/** `text` without a leading byte order mark and with LF line ends, the form files are compared and written in. */
export function normalizeText(text: string): string {
    return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

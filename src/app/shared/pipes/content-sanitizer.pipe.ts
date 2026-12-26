import { Pipe, PipeTransform } from '@angular/core';
import { stripFictionDisclaimer } from '@app/core/utils/fiction-disclaimer.util';

/**
 * Unified content sanitizer pipe that strips various markers and tags from LLM output.
 * Consolidates multiple strip operations into one pipe for cleaner templates.
 *
 * Current operations:
 * - Strips <possible save point> tags
 * - Strips intent tags at start (e.g. <行動意圖>, <系統>, <存檔>, <繼續>)
 * - Strips the fiction-disclaimer line that stored stories may open with
 */
@Pipe({
    name: 'sanitize',
    standalone: true
})
export class ContentSanitizerPipe implements PipeTransform {
    // Save point marker pattern
    private static readonly SAVE_POINT_PATTERN = /<possible save point>/gi;

    // Intent tag pattern (matches tags like <行動意圖>, <system>, etc. at start)
    private static readonly INTENT_TAG_PATTERN = /^<[^>]+>/;

    transform(value: string | null | undefined, options?: SanitizeOptions): string {
        if (!value) return '';

        let result = stripFictionDisclaimer(value);

        // Strip save point markers (always applied)
        result = result.replace(ContentSanitizerPipe.SAVE_POINT_PATTERN, '');

        // Strip intent tags (only if requested, for backward compatibility)
        if (options?.stripIntent) {
            result = result.replace(ContentSanitizerPipe.INTENT_TAG_PATTERN, '');
        }

        return result.trim();
    }
}

export interface SanitizeOptions {
    stripIntent?: boolean;
}

import type { CORSRule } from '@aws-sdk/client-s3';

/** `scheme://host[:port]`: any scheme (a desktop build's origin can be `tauri://localhost`), a host or a bracketed IPv6 address. */
const ORIGIN_RE = /^[a-z][a-z0-9+.-]*:\/\/(\[[0-9a-f:.]+\]|[^\s/?#@:*[\]]+)(:\d{1,5})?$/i;

/** The rule written for `origins`, which the bucket's rules do not cover yet. */
function ruleFor(origins: readonly string[], exposeHeader: string): CORSRule {
    return {
        // Narrow to the origins asked for — broad `*` would expose the
        // bucket's CORS surface to any site the user visits.
        AllowedOrigins: [...origins],
        AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD', 'DELETE'],
        AllowedHeaders: ['*'],
        ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type', 'Last-Modified', exposeHeader, 'x-amz-request-id'],
        MaxAgeSeconds: 3600,
    };
}

/** Whether an `AllowedOrigins` entry admits `origin`: `*` admits every origin, a single `*` stands for any run of characters. */
function admits(pattern: string, origin: string): boolean {
    const star = pattern.indexOf('*');
    if (star === -1 || star !== pattern.lastIndexOf('*')) return pattern === origin;
    const head = pattern.slice(0, star);
    const tail = pattern.slice(star + 1);
    return origin.length >= head.length + tail.length && origin.startsWith(head) && origin.endsWith(tail);
}

/**
 * The CORS rules to write so that every one of `origins` is allowed and every rule
 * exposes `exposeHeader`, or `null` when `existing` already does both. Existing
 * rules are kept as they are, except for the header added where it is missing; the
 * origins no rule admits get one new rule after them. `AllowedMethods` is not read.
 */
export function corsRulesToWrite(existing: readonly CORSRule[], origins: readonly string[], exposeHeader: string): CORSRule[] | null {
    const wanted = [...new Set(origins)];
    if (existing.length === 0) return [ruleFor(wanted, exposeHeader)];

    const header = exposeHeader.toLowerCase();
    let headerAdded = false;
    const kept = existing.map(rule => {
        if ((rule.ExposeHeaders ?? []).some(h => h.toLowerCase() === header)) return rule;
        headerAdded = true;
        return { ...rule, ExposeHeaders: [...(rule.ExposeHeaders ?? []), exposeHeader] };
    });
    const missing = wanted.filter(origin => !existing.some(rule => (rule.AllowedOrigins ?? []).some(pattern => admits(pattern, origin))));
    if (!headerAdded && missing.length === 0) return null;
    return missing.length > 0 ? [...kept, ruleFor(missing, exposeHeader)] : kept;
}

/**
 * `line` as the origin a browser sends — lower case, an `http(s)` origin without
 * its default port — or `null` when it is not `scheme://host[:port]`.
 */
function asOrigin(line: string): string | null {
    const typed = line.replace(/\/+$/, '');
    if (!ORIGIN_RE.test(typed)) return null;
    // URL gives an origin only for the schemes it knows; any other scheme's is "null".
    if (!/^https?:/i.test(typed)) return typed.toLowerCase();
    return URL.canParse(typed) ? new URL(typed).origin : null;
}

/**
 * The origins of `text`, one per line, written as a browser sends them: blank
 * lines are dropped and a trailing `/` is cut, each origin once. `invalid` holds
 * the lines, as typed, that are not `scheme://host[:port]`.
 */
export function parseOrigins(text: string): { origins: string[]; invalid: string[] } {
    const origins = new Set<string>();
    const invalid: string[] = [];
    for (const line of text.split(/\r?\n/).map(l => l.trim())) {
        if (line === '') continue;
        const origin = asOrigin(line);
        if (origin) origins.add(origin);
        else invalid.push(line);
    }
    return { origins: [...origins], invalid };
}

/**
 * `error` with `hint` after its message when it is a `TypeError` — how fetch
 * fails a request that got no response, a CORS refusal among them; any other
 * error is returned as it is.
 */
export function withCorsHint(error: unknown, hint: string): unknown {
    if (!(error instanceof TypeError)) return error;
    return new TypeError(`${error.message} — ${hint}`, { cause: error });
}

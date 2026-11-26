import { describe, expect, it } from 'vitest';
import type { CORSRule } from '@aws-sdk/client-s3';
import { corsRulesToWrite, parseOrigins, withCorsHint } from './s3-cors.util';

const HEADER = 'x-amz-meta-last-active';
const HERE = 'https://localhost:4700';
const OTHER = 'https://127.0.0.1:4700';

/** The rule written for `origins` the bucket does not allow yet. */
function added(origins: string[]): CORSRule {
    return {
        AllowedOrigins: origins,
        AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD', 'DELETE'],
        AllowedHeaders: ['*'],
        ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type', 'Last-Modified', HEADER, 'x-amz-request-id'],
        MaxAgeSeconds: 3600,
    };
}

const rule = (origins: string[], expose: string[] = [HEADER]): CORSRule => ({
    AllowedOrigins: origins,
    AllowedMethods: ['GET'],
    AllowedHeaders: ['Authorization'],
    ExposeHeaders: expose,
    MaxAgeSeconds: 60,
});

describe('corsRulesToWrite', () => {
    it('writes one rule for every wanted origin when the bucket has no rules', () => {
        expect(corsRulesToWrite([], [HERE, OTHER, HERE], HEADER)).toEqual([added([HERE, OTHER])]);
    });

    it('writes nothing when the rules allow every wanted origin and expose the header', () => {
        expect(corsRulesToWrite([rule([HERE]), rule([OTHER, 'https://example.test'])], [HERE, OTHER], HEADER)).toBeNull();
    });

    it('counts a rule allowing * as allowing every origin', () => {
        expect(corsRulesToWrite([rule(['*'])], [HERE, 'tauri://localhost'], HEADER)).toBeNull();
    });

    it('matches an origin pattern with one * as a wildcard', () => {
        const existing = [rule(['https://*:4700'])];

        expect(corsRulesToWrite(existing, [HERE, OTHER], HEADER)).toBeNull();
        expect(corsRulesToWrite(existing, ['http://localhost:4700'], HEADER)).toEqual([...existing, added(['http://localhost:4700'])]);
    });

    it('adds one rule after the existing ones for the origins they do not allow, leaving the existing ones as they are', () => {
        const existing = [rule([HERE]), rule(['https://example.test'], ['ETag', HEADER])];

        expect(corsRulesToWrite(existing, [HERE, OTHER, 'tauri://localhost'], HEADER)).toEqual([
            existing[0],
            existing[1],
            added([OTHER, 'tauri://localhost']),
        ]);
    });

    it('adds the header to a rule that does not expose it, and writes no rule when every origin is allowed', () => {
        const rules = corsRulesToWrite([rule([HERE], ['ETag']), rule([OTHER], ['X-AMZ-META-LAST-ACTIVE'])], [HERE, OTHER], HEADER);

        expect(rules).toEqual([rule([HERE], ['ETag', HEADER]), rule([OTHER], ['X-AMZ-META-LAST-ACTIVE'])]);
    });

    it('adds the header and a rule for the missing origins together', () => {
        const rules = corsRulesToWrite([rule(['https://example.test'], [])], [HERE], HEADER);

        expect(rules).toEqual([rule(['https://example.test'], [HEADER]), added([HERE])]);
    });

    it('does not read the allowed methods', () => {
        expect(corsRulesToWrite([{ AllowedOrigins: [HERE], AllowedMethods: [], ExposeHeaders: [HEADER] }], [HERE], HEADER)).toBeNull();
    });
});

describe('parseOrigins', () => {
    it('keeps one origin per line, dropping blank lines and a trailing /, each origin once', () => {
        expect(parseOrigins(`  ${OTHER}/ \n\n\r\ntauri://localhost\nhttp://[::1]:4700\n${OTHER}\nhttps://s3.example.test\n`)).toEqual({
            origins: [OTHER, 'tauri://localhost', 'http://[::1]:4700', 'https://s3.example.test'],
            invalid: [],
        });
    });

    it('writes an origin as a browser sends it: in lower case, an http(s) origin without its default port', () => {
        expect(parseOrigins('HTTPS://S3.Example.Test:8443\nhttps://s3.example.test:8443\nhttps://ok.test:443\nhttp://ok.test:80\nTauri://Localhost')).toEqual({
            origins: ['https://s3.example.test:8443', 'https://ok.test', 'http://ok.test', 'tauri://localhost'],
            invalid: [],
        });
    });

    it('lists an http(s) line whose port is out of range', () => {
        expect(parseOrigins('https://ok.test:99999')).toEqual({ origins: [], invalid: ['https://ok.test:99999'] });
    });

    it('lists the lines that are not scheme://host[:port], as typed', () => {
        expect(parseOrigins('localhost:4700\nhttps://example.test/app\nhttps://*.example.test\nhttps://example.test:port\n/\nhttps://ok.test')).toEqual({
            origins: ['https://ok.test'],
            invalid: ['localhost:4700', 'https://example.test/app', 'https://*.example.test', 'https://example.test:port', '/'],
        });
    });

    it('reads an empty field as no origins', () => {
        expect(parseOrigins('')).toEqual({ origins: [], invalid: [] });
    });
});

describe('withCorsHint', () => {
    it('puts the hint after the message of a TypeError, keeping the original as the cause', () => {
        const blocked = new TypeError('Failed to fetch');

        const hinted = withCorsHint(blocked, `CORS may not include ${OTHER}`);

        expect(hinted).toBeInstanceOf(TypeError);
        expect((hinted as TypeError).message).toBe(`Failed to fetch — CORS may not include ${OTHER}`);
        expect((hinted as TypeError).cause).toBe(blocked);
    });

    it('returns any other error as it is', () => {
        const denied = new Error('AccessDenied');

        expect(withCorsHint(denied, 'hint')).toBe(denied);
        expect(withCorsHint('offline', 'hint')).toBe('offline');
    });
});

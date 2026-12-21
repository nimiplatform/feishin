import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const MUSIC_PROXY_PREFIX = '/_music_proxy';

function hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

const BLOCKED_METADATA_HOSTS = new Set([
    '0.0.0.0',
    '100.100.100.200',
    '169.254.169.254',
    '169.254.170.2',
    '::',
    '[::]',
    '[::ffff:169.254.169.254]',
    '[::ffff:a9fe:a9fe]',
    '[::ffff:a9fe:aa02]',
    '[fd00:ec2::254]',
    'fd00:ec2::254',
    'feishin.invalid',
    'instance-data',
    'metadata',
    'metadata.google.internal',
]);

const ALLOWED_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 3;

const CREDENTIAL_REQUEST_HEADERS = [
    'authorization',
    'cookie',
    'x-api-key',
    'x-emby-authorization',
    'x-mediabrowser-token',
    'x-nd-authorization',
    'x-nd-client-unique-id',
] as const;

const FORWARDED_REQUEST_HEADERS = [
    'accept',
    'accept-language',
    'authorization',
    'cache-control',
    'content-type',
    'if-modified-since',
    'if-none-match',
    'if-range',
    'range',
    'x-api-key',
    'x-emby-authorization',
    'x-mediabrowser-token',
    'x-nd-authorization',
    'x-nd-client-unique-id',
] as const;

const CREDENTIAL_QUERY_KEYS = new Set([
    'access_token',
    'api_key',
    'apikey',
    'p',
    'password',
    's',
    't',
    'token',
    'u',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
    'clear-site-data',
    'connection',
    'content-security-policy',
    'content-security-policy-report-only',
    'keep-alive',
    'location',
    'proxy-authenticate',
    'proxy-authorization',
    'set-cookie',
    'set-cookie2',
    'strict-transport-security',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'x-frame-options',
]);

export interface MusicProxyHandlerOptions {
    readonly allowlist: MusicServerOriginAllowlist;
    readonly fetchImpl?: typeof fetch;
    readonly rendererOrigin: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface ParsedMusicProxyTarget {
    readonly targetOrigin: string;
    readonly targetUrl: URL;
}

export class MusicProxyValidationError extends Error {
    readonly statusCode: number;

    constructor(message: string, statusCode = 400) {
        super(message);
        this.name = 'MusicProxyValidationError';
        this.statusCode = statusCode;
    }
}

export class MusicServerOriginAllowlist {
    private readonly origins = new Set<string>();
    private readonly storageFilePath: null | string;

    constructor(storageFilePath: null | string = null, initialUrls: readonly string[] = []) {
        this.storageFilePath = storageFilePath;
        for (const rawUrl of initialUrls) {
            try {
                this.origins.add(validateMusicServerOrigin(rawUrl));
            } catch {
                // Ignore invalid initial entries.
            }
        }
    }

    async allowOrigin(rawUrl: string): Promise<string> {
        const canonical = validateMusicServerOrigin(rawUrl);
        if (!this.origins.has(canonical)) {
            this.origins.add(canonical);
            await this.persist();
        }
        return canonical;
    }

    isAllowed(origin: string): boolean {
        try {
            const canonical = validateMusicServerOrigin(origin);
            return this.origins.has(canonical);
        } catch {
            return false;
        }
    }

    list(): readonly string[] {
        return [...this.origins].sort();
    }

    async load(): Promise<void> {
        if (!this.storageFilePath) {
            return;
        }
        try {
            const raw = await readFile(this.storageFilePath, 'utf8');
            const parsed = JSON.parse(raw) as { origins?: unknown };
            if (!Array.isArray(parsed?.origins)) {
                return;
            }
            for (const item of parsed.origins) {
                if (typeof item !== 'string') {
                    continue;
                }
                try {
                    this.origins.add(validateMusicServerOrigin(item));
                } catch {
                    // Skip invalid or retired origins.
                }
            }
        } catch {
            // Allowlist file does not exist yet on fresh install.
        }
    }

    async syncOrigins(rawUrls: readonly string[]): Promise<readonly string[]> {
        const next = new Set<string>();
        for (const item of rawUrls) {
            if (typeof item !== 'string' || !item.trim()) {
                continue;
            }
            try {
                next.add(validateMusicServerOrigin(item));
            } catch {
                // Ignore invalid URL drafts.
            }
        }
        this.origins.clear();
        for (const origin of next) {
            this.origins.add(origin);
        }
        await this.persist();
        return this.list();
    }

    private async persist(): Promise<void> {
        if (!this.storageFilePath) {
            return;
        }
        const dir = path.dirname(this.storageFilePath);
        await mkdir(dir, { mode: 0o700, recursive: true });
        await writeFile(
            this.storageFilePath,
            `${JSON.stringify({ origins: this.list() }, null, 2)}\n`,
            { encoding: 'utf8', mode: 0o600 },
        );
    }
}

export function encodeMusicServerProxyBaseUrl(rawServerUrl: string, proxyOrigin: string): string {
    const trimmed = rawServerUrl.trim();
    const normalizedProxyOrigin = new URL(proxyOrigin).origin;
    const existingPrefix = `${normalizedProxyOrigin}${MUSIC_PROXY_PREFIX}/`;
    if (trimmed.startsWith(existingPrefix)) {
        return trimmed.replace(/\/+$/u, '');
    }

    validateMusicServerOrigin(trimmed);
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol === 'https:' ? 'https' : 'http';
    const hostSegment = parsed.hostname.includes(':')
        ? encodeURIComponent(parsed.host)
        : parsed.host;
    const cleanSubpath = parsed.pathname.replace(/\/+$/u, '');
    const subpath = cleanSubpath === '/' ? '' : cleanSubpath;

    return `${normalizedProxyOrigin}${MUSIC_PROXY_PREFIX}/${scheme}/${hostSegment}${subpath}`;
}

export async function handleMusicProxyRequest(
    request: Request,
    options: MusicProxyHandlerOptions,
): Promise<Response> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const secFetchSite = request.headers.get('sec-fetch-site');
    const requestOrigin = request.headers.get('origin');

    if (
        secFetchSite === 'cross-site' ||
        (requestOrigin !== null && requestOrigin !== options.rendererOrigin)
    ) {
        return Response.json(
            { error: 'Cross-origin access to Feishin music proxy is forbidden.' },
            { status: 403 },
        );
    }

    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') {
        return new Response(null, { status: 204 });
    }
    if (!ALLOWED_METHODS.has(method)) {
        return Response.json({ error: `Unsupported HTTP method: ${method}` }, { status: 405 });
    }

    let parsedTarget: ParsedMusicProxyTarget;
    try {
        parsedTarget = parseMusicProxyRequestUrl(new URL(request.url));
    } catch (error) {
        const status = error instanceof MusicProxyValidationError ? error.statusCode : 400;
        const message = error instanceof Error ? error.message : 'Invalid music proxy URL.';
        return Response.json({ error: message }, { status });
    }

    if (!options.allowlist.isAllowed(parsedTarget.targetOrigin)) {
        return Response.json(
            { error: 'Target music server origin is not authorized in Feishin.' },
            { status: 403 },
        );
    }

    const forwardedHeaders = new Headers();
    for (const headerName of FORWARDED_REQUEST_HEADERS) {
        const value = request.headers.get(headerName);
        if (value && !hasControlChars(value)) {
            forwardedHeaders.set(headerName, value);
        }
    }
    // Request unencoded upstream bytes so Content-Length and Content-Range stay exact for 200/206 media streams.
    forwardedHeaders.set('accept-encoding', 'identity');

    const signals: AbortSignal[] = [request.signal];
    if (options.signal) {
        signals.push(options.signal);
    }
    if (options.timeoutMs && options.timeoutMs > 0) {
        signals.push(AbortSignal.timeout(options.timeoutMs));
    }
    const combinedSignal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    const hasBody = method !== 'GET' && method !== 'HEAD';
    const bufferedBody = hasBody && request.body ? await request.arrayBuffer() : undefined;

    let currentUrl = parsedTarget.targetUrl;
    let currentMethod = method;
    let currentBody = bufferedBody;
    let upstream: Response | undefined;

    try {
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
            upstream = await fetchImpl(currentUrl, {
                headers: forwardedHeaders,
                method: currentMethod,
                ...(currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD'
                    ? { body: currentBody }
                    : {}),
                redirect: 'manual',
                signal: combinedSignal,
            });

            if (!REDIRECT_STATUSES.has(upstream.status)) {
                break;
            }

            const locationHeader = upstream.headers.get('location');
            if (!locationHeader || hop === MAX_REDIRECT_HOPS) {
                return Response.json(
                    { error: 'Upstream music server returned an invalid or excessive redirect.' },
                    { status: 502 },
                );
            }

            let nextUrl: URL;
            try {
                nextUrl = new URL(locationHeader, currentUrl);
                validateMusicServerOrigin(nextUrl.origin);
            } catch (error) {
                const status = error instanceof MusicProxyValidationError ? error.statusCode : 403;
                return Response.json(
                    { error: 'Upstream redirect target was blocked by security policy.' },
                    { status },
                );
            }

            if (!options.allowlist.isAllowed(nextUrl.origin)) {
                return Response.json(
                    { error: 'Upstream redirect to an unconfigured server origin is forbidden.' },
                    { status: 403 },
                );
            }

            if (
                upstream.status === 303 ||
                ((upstream.status === 301 || upstream.status === 302) && currentMethod === 'POST')
            ) {
                currentMethod = 'GET';
                currentBody = undefined;
                forwardedHeaders.delete('content-type');
            }

            if (nextUrl.origin !== currentUrl.origin) {
                if (currentBody !== undefined) {
                    return Response.json(
                        { error: 'Upstream cross-origin redirect with request body is forbidden.' },
                        { status: 403 },
                    );
                }
                for (const headerName of CREDENTIAL_REQUEST_HEADERS) {
                    forwardedHeaders.delete(headerName);
                }
                stripCrossOriginQueryCredentials(currentUrl, nextUrl);
            }
            currentUrl = nextUrl;
        }
    } catch (error) {
        if (combinedSignal?.aborted) {
            return new Response(null, { status: 499 });
        }
        return Response.json(
            {
                error:
                    error instanceof Error
                        ? `Unable to reach music server: ${error.message}`
                        : 'Unable to reach music server.',
            },
            { status: 502 },
        );
    }

    if (!upstream) {
        return Response.json({ error: 'No response from music server.' }, { status: 502 });
    }

    const hadContentEncoding = upstream.headers.has('content-encoding');
    const responseHeaders = new Headers();
    upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (STRIPPED_RESPONSE_HEADERS.has(lower) || lower.startsWith('access-control-')) {
            return;
        }
        if (hadContentEncoding && (lower === 'content-encoding' || lower === 'content-length')) {
            return;
        }
        responseHeaders.set(key, value);
    });

    responseHeaders.set('x-content-type-options', 'nosniff');
    if (!isMediaContentType(responseHeaders.get('content-type'))) {
        responseHeaders.set('content-security-policy', "sandbox; default-src 'none'");
    }

    const statusWithoutBody =
        upstream.status === 204 || upstream.status === 205 || upstream.status === 304;

    return new Response(statusWithoutBody ? null : upstream.body, {
        headers: responseHeaders,
        status: upstream.status,
    });
}

export function isMusicProxyPathname(pathname: string): boolean {
    return pathname === MUSIC_PROXY_PREFIX || pathname.startsWith(`${MUSIC_PROXY_PREFIX}/`);
}

export function parseMusicProxyRequestUrl(requestUrl: URL): ParsedMusicProxyTarget {
    const rawHref = requestUrl.href;
    if (hasControlChars(rawHref)) {
        throw new MusicProxyValidationError('Proxy request URL contains control characters.');
    }

    const prefixWithSlash = `${MUSIC_PROXY_PREFIX}/`;
    if (!requestUrl.pathname.startsWith(prefixWithSlash)) {
        throw new MusicProxyValidationError('Invalid music proxy path prefix.');
    }

    const remainder = requestUrl.pathname.slice(prefixWithSlash.length);
    const segments = remainder.split('/');
    const schemeSegment = segments[0] ?? '';
    const rawHostSegment = segments[1] ?? '';

    if (schemeSegment !== 'http' && schemeSegment !== 'https') {
        throw new MusicProxyValidationError('Proxy scheme segment must be http or https.');
    }
    if (!rawHostSegment) {
        throw new MusicProxyValidationError('Proxy target host segment is missing.');
    }

    let decodedHost: string;
    try {
        decodedHost = decodeURIComponent(rawHostSegment);
    } catch {
        throw new MusicProxyValidationError(
            'Proxy target host segment has invalid percent-encoding.',
        );
    }

    if (!decodedHost || hasControlChars(decodedHost) || /[\\/?#@\s]/u.test(decodedHost)) {
        throw new MusicProxyValidationError(
            'Proxy target host segment contains forbidden characters.',
        );
    }

    let candidateBase: URL;
    try {
        candidateBase = new URL(`${schemeSegment}://${decodedHost}`);
    } catch {
        throw new MusicProxyValidationError('Proxy target host is not a valid origin.');
    }

    if (
        candidateBase.host.toLowerCase() !== decodedHost.toLowerCase() ||
        candidateBase.pathname !== '/'
    ) {
        throw new MusicProxyValidationError(
            'Proxy target host failed canonical host verification.',
        );
    }

    const targetOrigin = validateMusicServerOrigin(candidateBase.origin);
    const restSegments = segments.slice(2);
    const restPath = restSegments.length > 0 ? `/${restSegments.join('/')}` : '/';

    const targetUrl = new URL(targetOrigin);
    targetUrl.pathname = restPath;
    targetUrl.search = requestUrl.search;

    if (targetUrl.origin !== targetOrigin) {
        throw new MusicProxyValidationError('Resolved target URL escaped target origin.');
    }

    return { targetOrigin, targetUrl };
}

export function validateMusicServerOrigin(rawUrl: string): string {
    if (typeof rawUrl !== 'string') {
        throw new MusicProxyValidationError('Music server URL must be a string.');
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 2048 || hasControlChars(trimmed)) {
        throw new MusicProxyValidationError(
            'Music server URL is empty or contains invalid characters.',
        );
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new MusicProxyValidationError(
            'Music server URL must be a valid absolute HTTP(S) URL.',
        );
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new MusicProxyValidationError(
            'Only http:// and https:// music server URLs are allowed.',
        );
    }

    if (parsed.username || parsed.password) {
        throw new MusicProxyValidationError('Music server URL must not embed credentials.');
    }

    if (isBlockedHostname(parsed.hostname)) {
        throw new MusicProxyValidationError(
            `Music server host "${parsed.hostname}" is blocked by security policy.`,
            403,
        );
    }

    if (isMusicProxyPathname(parsed.pathname)) {
        throw new MusicProxyValidationError('Music server URL cannot target the local proxy path.');
    }

    return parsed.origin;
}

function isBlockedHostname(hostname: string): boolean {
    const normalized = hostname.trim().toLowerCase();
    if (!normalized) {
        return true;
    }
    if (BLOCKED_METADATA_HOSTS.has(normalized)) {
        return true;
    }
    if (normalized.endsWith('.invalid')) {
        return true;
    }
    if (normalized.startsWith('169.254.')) {
        return true;
    }
    if (
        normalized.startsWith('[fe80:') ||
        normalized.startsWith('fe80:') ||
        normalized.startsWith('[::ffff:a9fe:')
    ) {
        return true;
    }
    return false;
}

function isMediaContentType(contentType: null | string): boolean {
    if (!contentType) {
        return false;
    }
    const lower = contentType.trim().toLowerCase();
    return lower.startsWith('audio/') || lower.startsWith('image/') || lower.startsWith('video/');
}

function stripCrossOriginQueryCredentials(sourceUrl: URL, targetUrl: URL): void {
    const sourceValues = new Map<string, Set<string>>();
    for (const [key, value] of sourceUrl.searchParams.entries()) {
        const lower = key.toLowerCase();
        if (!CREDENTIAL_QUERY_KEYS.has(lower)) {
            continue;
        }
        let values = sourceValues.get(lower);
        if (!values) {
            values = new Set<string>();
            sourceValues.set(lower, values);
        }
        values.add(value);
    }

    const keysToDelete: string[] = [];
    for (const [key, value] of targetUrl.searchParams.entries()) {
        const lower = key.toLowerCase();
        if (!CREDENTIAL_QUERY_KEYS.has(lower)) {
            continue;
        }
        const echoedFromSource = sourceValues.get(lower)?.has(value) ?? false;
        const alwaysStripKey =
            lower === 'apikey' ||
            lower === 'api_key' ||
            lower === 'password' ||
            lower === 'access_token';
        if (echoedFromSource || alwaysStripKey) {
            keysToDelete.push(key);
        }
    }
    for (const key of keysToDelete) {
        targetUrl.searchParams.delete(key);
    }
}

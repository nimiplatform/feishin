import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    encodeMusicServerProxyBaseUrl,
    handleMusicProxyRequest,
    MusicServerOriginAllowlist,
    parseMusicProxyRequestUrl,
    validateMusicServerOrigin,
} from '../music-proxy';

describe('Feishin bounded music server proxy', () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            if (fn) {
                await fn();
            }
        }
    });

    it('accepts valid http/https server URLs and rejects file:, cloud metadata, credentials, and control chars', () => {
        expect(validateMusicServerOrigin('http://127.0.0.1:4533/rest')).toBe(
            'http://127.0.0.1:4533',
        );
        expect(validateMusicServerOrigin('http://192.168.1.42:8096/jellyfin/')).toBe(
            'http://192.168.1.42:8096',
        );
        expect(validateMusicServerOrigin('https://music.example.com:8443')).toBe(
            'https://music.example.com:8443',
        );
        expect(validateMusicServerOrigin('http://[::1]:4533')).toBe('http://[::1]:4533');

        expect(() => validateMusicServerOrigin('file:///C:/Windows/win.ini')).toThrow();
        expect(() => validateMusicServerOrigin('ftp://127.0.0.1:21')).toThrow();
        expect(() => validateMusicServerOrigin('http://169.254.169.254/latest/meta-data')).toThrow(
            /blocked/i,
        );
        expect(() => validateMusicServerOrigin('http://[fd00:ec2::254]/latest')).toThrow(
            /blocked/i,
        );
        expect(() =>
            validateMusicServerOrigin('http://metadata.google.internal/computeMetadata/v1/'),
        ).toThrow(/blocked/i);
        expect(() => validateMusicServerOrigin('http://admin:secret@127.0.0.1:4533')).toThrow(
            /credentials/i,
        );
        expect(() => validateMusicServerOrigin('http://127.0.0.1:4533/\u0000evil')).toThrow();
        expect(() => validateMusicServerOrigin('https://feishin.invalid/')).toThrow(/blocked/i);
    });

    it('round-trips encoded proxy URLs including subpaths and IPv6 loopback', () => {
        const encoded = encodeMusicServerProxyBaseUrl(
            'http://127.0.0.1:4533/rest/',
            'https://feishin.invalid',
        );
        expect(encoded).toBe('https://feishin.invalid/_music_proxy/http/127.0.0.1:4533/rest');
        expect(encodeMusicServerProxyBaseUrl(encoded, 'https://feishin.invalid')).toBe(encoded);

        const parsed = parseMusicProxyRequestUrl(
            new URL(`${encoded}/stream.view?id=track-1&v=1.13.0`),
        );
        expect(parsed.targetOrigin).toBe('http://127.0.0.1:4533');
        expect(parsed.targetUrl.href).toBe(
            'http://127.0.0.1:4533/rest/stream.view?id=track-1&v=1.13.0',
        );

        const ipv6Encoded = encodeMusicServerProxyBaseUrl(
            'http://[::1]:4533',
            'https://feishin.invalid',
        );
        const ipv6Parsed = parseMusicProxyRequestUrl(new URL(`${ipv6Encoded}/api/album?_end=15`));
        expect(ipv6Parsed.targetOrigin).toBe('http://[::1]:4533');
        expect(ipv6Parsed.targetUrl.href).toBe('http://[::1]:4533/api/album?_end=15');
    });

    it('persists allowlisted origins and blocks unconfigured or cross-site proxy requests', async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'feishin-proxy-test-'));
        cleanups.push(() => rm(tempDir, { force: true, recursive: true }));

        const allowlistFile = path.join(tempDir, 'allowlist.json');
        const allowlist = new MusicServerOriginAllowlist(allowlistFile);
        await allowlist.allowOrigin('http://127.0.0.1:4533');

        const reloaded = new MusicServerOriginAllowlist(allowlistFile);
        await reloaded.load();
        expect(reloaded.isAllowed('http://127.0.0.1:4533')).toBe(true);
        expect(reloaded.isAllowed('http://127.0.0.1:9999')).toBe(false);

        const unconfiguredRes = await handleMusicProxyRequest(
            new Request('https://feishin.invalid/_music_proxy/http/127.0.0.1:9999/rest/ping.view'),
            {
                allowlist: reloaded,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(unconfiguredRes.status).toBe(403);

        const crossSiteRes = await handleMusicProxyRequest(
            new Request('https://feishin.invalid/_music_proxy/http/127.0.0.1:4533/rest/ping.view', {
                headers: {
                    origin: 'https://evil.example',
                    'sec-fetch-site': 'cross-site',
                },
            }),
            {
                allowlist: reloaded,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(crossSiteRes.status).toBe(403);
    });

    it('forwards POST /auth/login JSON and 206 Partial Content byte-range audio streams cleanly', async () => {
        const audioPayload = Buffer.from('ID3-FAKE-MP3-AUDIO-STREAM-0123456789ABCDEF', 'utf8');

        const server = http.createServer((req, res) => {
            if (req.method === 'POST' && req.url === '/auth/login') {
                const chunks: Buffer[] = [];
                req.on('data', (chunk: Buffer) => chunks.push(chunk));
                req.on('end', () => {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                        username?: string;
                    };
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Set-Cookie': 'nd_cookie=should_be_stripped',
                        'X-Total-Count': '42',
                    });
                    res.end(
                        JSON.stringify({
                            id: 'u1',
                            isAdmin: true,
                            subsonicSalt: 'salt123',
                            subsonicToken: 'tok123',
                            token: 'jwt-token',
                            username: body.username,
                        }),
                    );
                });
                return;
            }

            if (req.method === 'GET' && req.url?.startsWith('/rest/stream.view')) {
                const rangeHeader = req.headers.range;
                const match = rangeHeader?.match(/^bytes=(\d+)-(\d*)$/u);
                if (match) {
                    const start = Number(match[1]);
                    const end = match[2] ? Number(match[2]) : audioPayload.length - 1;
                    const slice = audioPayload.subarray(start, end + 1);
                    res.writeHead(206, {
                        'Accept-Ranges': 'bytes',
                        'Content-Length': String(slice.length),
                        'Content-Range': `bytes ${start}-${end}/${audioPayload.length}`,
                        'Content-Type': 'audio/mpeg',
                    });
                    res.end(slice);
                    return;
                }
                res.writeHead(200, {
                    'Accept-Ranges': 'bytes',
                    'Content-Length': String(audioPayload.length),
                    'Content-Type': 'audio/mpeg',
                });
                res.end(audioPayload);
                return;
            }

            if (req.method === 'GET' && req.url === '/redirect-to-metadata') {
                res.writeHead(302, {
                    Location: 'http://169.254.169.254/latest/meta-data/',
                });
                res.end();
                return;
            }

            res.writeHead(404);
            res.end();
        });

        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        cleanups.push(
            () =>
                new Promise<void>((resolve) => {
                    server.close(() => resolve());
                }),
        );

        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const upstreamOrigin = `http://127.0.0.1:${port}`;
        const allowlist = new MusicServerOriginAllowlist(null, [upstreamOrigin]);
        const proxyBase = encodeMusicServerProxyBaseUrl(upstreamOrigin, 'https://feishin.invalid');

        // 1. Verify POST /auth/login (no CORS preflight failure, strips Set-Cookie, preserves X-Total-Count)
        const loginRes = await handleMusicProxyRequest(
            new Request(`${proxyBase}/auth/login`, {
                body: JSON.stringify({ password: 'secret', username: 'nimiadmin' }),
                headers: {
                    'content-type': 'application/json',
                    origin: 'https://feishin.invalid',
                },
                method: 'POST',
            }),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(loginRes.status).toBe(200);
        expect(loginRes.headers.get('set-cookie')).toBeNull();
        expect(loginRes.headers.get('x-total-count')).toBe('42');
        const loginBody = (await loginRes.json()) as { token: string; username: string };
        expect(loginBody.username).toBe('nimiadmin');
        expect(loginBody.token).toBe('jwt-token');

        // 2. Verify Range 206 Partial Content audio streaming
        const rangeRes = await handleMusicProxyRequest(
            new Request(`${proxyBase}/rest/stream.view?id=song-1`, {
                headers: {
                    range: 'bytes=4-15',
                },
                method: 'GET',
            }),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(rangeRes.status).toBe(206);
        expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
        expect(rangeRes.headers.get('content-range')).toBe(`bytes 4-15/${audioPayload.length}`);
        expect(rangeRes.headers.get('content-length')).toBe('12');
        expect(rangeRes.headers.get('content-type')).toBe('audio/mpeg');
        const rangedBytes = Buffer.from(await rangeRes.arrayBuffer());
        expect(rangedBytes.equals(audioPayload.subarray(4, 16))).toBe(true);

        // 3. Verify SSRF redirect to cloud metadata is rejected
        const redirectRes = await handleMusicProxyRequest(
            new Request(`${proxyBase}/redirect-to-metadata`),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(redirectRes.status).toBe(403);
    });

    it('strips credential headers when redirecting across two different allowlisted origins', async () => {
        let seenAuthHeaders: Record<string, string | undefined> = {};

        const targetServer = http.createServer((req, res) => {
            seenAuthHeaders = {
                authorization: req.headers.authorization,
                'x-emby-authorization': req.headers['x-emby-authorization'] as string | undefined,
                'x-mediabrowser-token': req.headers['x-mediabrowser-token'] as string | undefined,
                'x-nd-authorization': req.headers['x-nd-authorization'] as string | undefined,
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        });
        await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => targetServer.close(() => resolve())));
        const targetPort = (targetServer.address() as { port: number }).port;
        const targetOrigin = `http://127.0.0.1:${targetPort}`;

        const sourceServer = http.createServer((_req, res) => {
            res.writeHead(302, { Location: `${targetOrigin}/rest/ping.view` });
            res.end();
        });
        await new Promise<void>((resolve) => sourceServer.listen(0, '127.0.0.1', () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => sourceServer.close(() => resolve())));
        const sourcePort = (sourceServer.address() as { port: number }).port;
        const sourceOrigin = `http://127.0.0.1:${sourcePort}`;

        const allowlist = new MusicServerOriginAllowlist(null, [sourceOrigin, targetOrigin]);
        const proxyBase = encodeMusicServerProxyBaseUrl(sourceOrigin, 'https://feishin.invalid');

        const res = await handleMusicProxyRequest(
            new Request(`${proxyBase}/rest/redirect`, {
                headers: {
                    authorization: 'Bearer secret-a',
                    'x-emby-authorization': 'MediaBrowser Token="secret-b"',
                    'x-mediabrowser-token': 'secret-c',
                    'x-nd-authorization': 'Bearer secret-d',
                },
                method: 'GET',
            }),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(res.status).toBe(200);
        expect(seenAuthHeaders.authorization).toBeUndefined();
        expect(seenAuthHeaders['x-emby-authorization']).toBeUndefined();
        expect(seenAuthHeaders['x-mediabrowser-token']).toBeUndefined();
        expect(seenAuthHeaders['x-nd-authorization']).toBeUndefined();
    });

    it('rejects cross-origin 307 redirect carrying a POST body with 403 while preserving 303 POST->GET redirects', async () => {
        let targetHitCount = 0;
        let lastTargetMethod: string | undefined;
        let lastTargetAuth: string | undefined;
        let lastTargetBody = '';

        const targetServer = http.createServer((req, res) => {
            targetHitCount += 1;
            lastTargetMethod = req.method;
            lastTargetAuth = req.headers.authorization;
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                lastTargetBody = Buffer.concat(chunks).toString('utf8');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            });
        });
        await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => targetServer.close(() => resolve())));
        const targetPort = (targetServer.address() as { port: number }).port;
        const targetOrigin = `http://127.0.0.1:${targetPort}`;

        const sourceServer = http.createServer((req, res) => {
            if (req.url === '/redirect-307') {
                res.writeHead(307, { Location: `${targetOrigin}/auth/login` });
                res.end();
                return;
            }
            if (req.url === '/redirect-303') {
                res.writeHead(303, { Location: `${targetOrigin}/rest/ping.view` });
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((resolve) => sourceServer.listen(0, '127.0.0.1', () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => sourceServer.close(() => resolve())));
        const sourcePort = (sourceServer.address() as { port: number }).port;
        const sourceOrigin = `http://127.0.0.1:${sourcePort}`;

        const allowlist = new MusicServerOriginAllowlist(null, [sourceOrigin, targetOrigin]);
        const proxyBase = encodeMusicServerProxyBaseUrl(sourceOrigin, 'https://feishin.invalid');

        // Cross-origin 307 with POST body must fail closed with 403 and never contact targetServer
        const rejectedRes = await handleMusicProxyRequest(
            new Request(`${proxyBase}/redirect-307`, {
                body: JSON.stringify({ password: 'secret', username: 'alice' }),
                headers: {
                    authorization: 'Bearer secret-token',
                    'content-type': 'application/json',
                    origin: 'https://feishin.invalid',
                },
                method: 'POST',
            }),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(rejectedRes.status).toBe(403);
        const rejectedPayload = (await rejectedRes.json()) as { error: string };
        expect(rejectedPayload.error).toBe(
            'Upstream cross-origin redirect with request body is forbidden.',
        );
        expect(targetHitCount).toBe(0);

        // Cross-origin 303 converts POST -> bodyless GET and strips credentials
        const seeOtherRes = await handleMusicProxyRequest(
            new Request(`${proxyBase}/redirect-303`, {
                body: JSON.stringify({ password: 'secret', username: 'alice' }),
                headers: {
                    authorization: 'Bearer secret-token',
                    'content-type': 'application/json',
                    origin: 'https://feishin.invalid',
                },
                method: 'POST',
            }),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(seeOtherRes.status).toBe(200);
        expect(targetHitCount).toBe(1);
        expect(lastTargetMethod).toBe('GET');
        expect(lastTargetAuth).toBeUndefined();
        expect(lastTargetBody).toBe('');
    });

    it('strips echoed credential query parameters and cookie/api-key headers on cross-origin redirects and blocks prior server after switch or disconnect', async () => {
        let seenUrl = '';
        let seenHeaders: Record<string, string | undefined> = {};

        const targetServer = http.createServer((req, res) => {
            seenUrl = req.url ?? '';
            seenHeaders = {
                authorization: req.headers.authorization,
                cookie: req.headers.cookie,
                'x-api-key': req.headers['x-api-key'] as string | undefined,
                'x-nd-client-unique-id': req.headers['x-nd-client-unique-id'] as string | undefined,
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        });
        await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => targetServer.close(() => resolve())));
        const targetPort = (targetServer.address() as { port: number }).port;
        const targetOrigin = `http://127.0.0.1:${targetPort}`;

        const sourceServer = http.createServer((_req, res) => {
            res.writeHead(302, {
                Location: `${targetOrigin}/rest/stream.view?id=track-7&v=1.13.0&c=Feishin&u=alice&s=salt1&t=tok1&apiKey=jf-secret`,
            });
            res.end();
        });
        await new Promise<void>((resolve) => sourceServer.listen(0, '127.0.0.1', () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => sourceServer.close(() => resolve())));
        const sourcePort = (sourceServer.address() as { port: number }).port;
        const sourceOrigin = `http://127.0.0.1:${sourcePort}`;

        const allowlist = new MusicServerOriginAllowlist(null, [sourceOrigin, targetOrigin]);
        const proxyBase = encodeMusicServerProxyBaseUrl(sourceOrigin, 'https://feishin.invalid');

        const res = await handleMusicProxyRequest(
            new Request(
                `${proxyBase}/rest/stream.view?id=track-7&u=alice&s=salt1&t=tok1&apiKey=jf-secret`,
                {
                    headers: {
                        authorization: 'Bearer leak-me-not',
                        cookie: 'session=secret',
                        'x-api-key': 'secret-api-key',
                        'x-nd-client-unique-id': 'client-123',
                    },
                    method: 'GET',
                },
            ),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );

        expect(res.status).toBe(200);
        expect(seenHeaders.authorization).toBeUndefined();
        expect(seenHeaders.cookie).toBeUndefined();
        expect(seenHeaders['x-api-key']).toBeUndefined();
        expect(seenHeaders['x-nd-client-unique-id']).toBeUndefined();

        const parsedSeen = new URL(seenUrl, targetOrigin);
        expect(parsedSeen.searchParams.get('id')).toBe('track-7');
        expect(parsedSeen.searchParams.get('v')).toBe('1.13.0');
        expect(parsedSeen.searchParams.get('c')).toBe('Feishin');
        expect(parsedSeen.searchParams.get('u')).toBeNull();
        expect(parsedSeen.searchParams.get('s')).toBeNull();
        expect(parsedSeen.searchParams.get('t')).toBeNull();
        expect(parsedSeen.searchParams.get('apiKey')).toBeNull();

        // Switching active server to targetOrigin revokes sourceOrigin immediately.
        await allowlist.syncOrigins([targetOrigin]);
        const switchedRes = await handleMusicProxyRequest(
            new Request(`${proxyBase}/rest/ping.view`),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(switchedRes.status).toBe(403);

        // Disconnecting clears all origins.
        await allowlist.syncOrigins([]);
        const targetProxyBase = encodeMusicServerProxyBaseUrl(
            targetOrigin,
            'https://feishin.invalid',
        );
        const disconnectedRes = await handleMusicProxyRequest(
            new Request(`${targetProxyBase}/rest/ping.view`),
            {
                allowlist,
                rendererOrigin: 'https://feishin.invalid',
            },
        );
        expect(disconnectedRes.status).toBe(403);
    });
});

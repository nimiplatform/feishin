import type { ServerListItem } from '/@/shared/types/domain-types';

import { getServerUrl, normalizeServerUrl } from '/@/renderer/utils/normalize-server-url';

export type DlnaPlayerBridge = Window['api']['dlnaPlayer'];
export type DlnaPlayerListenerBridge = Window['api']['dlnaPlayerListener'];

export const MUSIC_PROXY_PREFIX = '/_music_proxy';

export type CredentialStorageMode = 'os-encrypted' | 'session-only';

export interface FeishinCredentialHostBridge {
    readonly clearPassword: (serverId: string) => Promise<{ readonly ok: boolean }>;
    readonly clearServer: (serverId: string) => Promise<{ readonly ok: boolean }>;
    readonly getPassword: (serverId: string) => Promise<null | string>;
    readonly getStatus: () => Promise<{
        readonly encryptionAvailable: boolean;
        readonly storageMode: CredentialStorageMode;
    }>;
    readonly loadAll: () => Promise<{
        readonly credentials: Record<
            string,
            { readonly credential?: string; readonly ndCredential?: string }
        >;
        readonly encryptionAvailable: boolean;
        readonly storageMode: CredentialStorageMode;
    }>;
    readonly set: (payload: {
        readonly credential?: null | string;
        readonly ndCredential?: null | string;
        readonly password?: null | string;
        readonly serverId: string;
    }) => Promise<{
        readonly encryptionAvailable: boolean;
        readonly persisted: boolean;
        readonly storageMode: CredentialStorageMode;
    }>;
}

export interface FeishinNimiHostBridge {
    readonly allowMusicServerOrigin: (serverUrl: string) => Promise<string>;
    readonly credentials?: FeishinCredentialHostBridge;
    readonly dlnaPlayer?: DlnaPlayerBridge;
    readonly dlnaPlayerListener?: DlnaPlayerListenerBridge;
    readonly onNimiSessionInvalidated?: (
        cb: (payload: { readonly reasonCode: string }) => void,
    ) => () => void;
    readonly syncMusicServerOrigins: (serverUrls: readonly string[]) => Promise<readonly string[]>;
}

export function assertRequestMatchesServerOrigin(
    requestUrl: string,
    server: null | Pick<ServerListItem, 'preferRemoteUrl' | 'remoteUrl' | 'url'> | undefined,
    forceRemoteUrl?: boolean,
): void {
    if (!server) {
        return;
    }
    const expectedBase = getProxiedServerUrl(server, forceRemoteUrl);
    if (!expectedBase) {
        throw new Error('Selected music server URL is not configured.');
    }
    const expectedParsed = new URL(expectedBase);
    const actualParsed = new URL(requestUrl);

    if (actualParsed.origin !== expectedParsed.origin) {
        throw new Error(
            'Refused to send music server credentials to an origin that does not match the selected server.',
        );
    }

    // When routed via same-origin /_music_proxy/<scheme>/<host>, verify the encoded upstream
    // origin prefix also matches the selected server exactly.
    if (expectedParsed.pathname.startsWith(`${MUSIC_PROXY_PREFIX}/`)) {
        const expectedSegments = expectedParsed.pathname.split('/').slice(0, 4).join('/');
        const actualSegments = actualParsed.pathname.split('/').slice(0, 4).join('/');
        if (actualSegments.toLowerCase() !== expectedSegments.toLowerCase()) {
            throw new Error(
                'Refused to send music server credentials to a different proxied server origin.',
            );
        }
    }
}

export function buildProxiedMusicServerUrl(rawServerUrl: string, proxyOrigin: string): string {
    const trimmed = rawServerUrl.trim();
    if (!trimmed || hasControlChars(trimmed)) {
        throw new Error('Invalid music server URL.');
    }

    const normalizedProxyOrigin = new URL(proxyOrigin).origin;
    const existingPrefix = `${normalizedProxyOrigin}${MUSIC_PROXY_PREFIX}/`;
    if (trimmed.startsWith(existingPrefix)) {
        return normalizeServerUrl(trimmed);
    }

    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Music server URL must use http:// or https://.');
    }
    if (parsed.username || parsed.password) {
        throw new Error('Music server URL must not include embedded credentials.');
    }

    const scheme = parsed.protocol === 'https:' ? 'https' : 'http';
    const hostSegment = parsed.hostname.includes(':')
        ? encodeURIComponent(parsed.host)
        : parsed.host;
    const cleanSubpath = parsed.pathname.replace(/\/+$/u, '');
    const subpath = cleanSubpath === '/' ? '' : cleanSubpath;

    return `${normalizedProxyOrigin}${MUSIC_PROXY_PREFIX}/${scheme}/${hostSegment}${subpath}`;
}

export async function ensureMusicServerOriginAllowed(rawServerUrl: string): Promise<void> {
    const host = getFeishinNimiHostBridge();
    if (!host) {
        return;
    }
    const normalized = normalizeServerUrl(rawServerUrl);
    if (!normalized) {
        return;
    }
    await host.allowMusicServerOrigin(normalized);
}

export function getFeishinNimiHostBridge(): FeishinNimiHostBridge | null {
    if (typeof window === 'undefined') {
        return null;
    }
    const win = window as unknown as { feishinNimiHost?: FeishinNimiHostBridge };
    return win.feishinNimiHost ?? null;
}

export function getProxiedServerUrl(
    server: null | Pick<ServerListItem, 'preferRemoteUrl' | 'remoteUrl' | 'url'> | undefined,
    forceRemoteUrl?: boolean,
): string | undefined {
    const resolved = getServerUrl(server as null | ServerListItem | undefined, forceRemoteUrl);
    return toProxiedMusicServerUrl(resolved);
}

export function isNativeMusicProxyActive(): boolean {
    return getFeishinNimiHostBridge() !== null;
}

export async function syncConfiguredMusicServerOrigins(
    servers: ReadonlyArray<{ readonly remoteUrl?: string; readonly url?: string }>,
): Promise<void> {
    const host = getFeishinNimiHostBridge();
    if (!host) {
        return;
    }
    const urls: string[] = [];
    for (const server of servers) {
        if (server.url?.trim()) {
            urls.push(normalizeServerUrl(server.url));
        }
        if (server.remoteUrl?.trim()) {
            urls.push(normalizeServerUrl(server.remoteUrl));
        }
    }
    await host.syncMusicServerOrigins(urls);
}

export function toProxiedMusicServerUrl(
    rawServerUrl: null | string | undefined,
): string | undefined {
    if (!rawServerUrl) {
        return undefined;
    }
    const normalized = normalizeServerUrl(rawServerUrl);
    if (!normalized) {
        return undefined;
    }
    if (!isNativeMusicProxyActive() || typeof window === 'undefined') {
        return normalized;
    }
    try {
        return buildProxiedMusicServerUrl(normalized, window.location.origin);
    } catch {
        return normalized;
    }
}

function hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

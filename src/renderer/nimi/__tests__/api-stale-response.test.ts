import axios, { type AxiosAdapter, AxiosError } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoistedMocks = vi.hoisted(() => {
    const backingStore = new Map<string, string>();
    const memoryStorage: Storage = {
        clear() {
            backingStore.clear();
        },
        getItem(key: string) {
            return backingStore.get(key) ?? null;
        },
        key(index: number) {
            return [...backingStore.keys()][index] ?? null;
        },
        get length() {
            return backingStore.size;
        },
        removeItem(key: string) {
            backingStore.delete(key);
        },
        setItem(key: string, value: string) {
            backingStore.set(key, value);
        },
    };
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: memoryStorage,
        writable: true,
    });
    return {
        memoryStorage,
        toastError: vi.fn(),
        toastInfo: vi.fn(),
        toastSuccess: vi.fn(),
        toastWarn: vi.fn(),
    };
});

vi.mock('dompurify', () => ({
    default: {
        addHook: vi.fn(),
        sanitize: (value: string) => value,
    },
}));

vi.mock('/@/shared/components/toast/toast', () => ({
    toast: {
        error: hoistedMocks.toastError,
        info: hoistedMocks.toastInfo,
        success: hoistedMocks.toastSuccess,
        warn: hoistedMocks.toastWarn,
    },
}));

import { resetCredentialVaultSessionForTests } from '../credential-vault';

import { controller } from '/@/renderer/api/controller';
import { jfApiClient, jfAxiosClient } from '/@/renderer/api/jellyfin/jellyfin-api';
import { ndApiClient, ndAxiosClient } from '/@/renderer/api/navidrome/navidrome-api';
import { ssApiClient, ssAxiosClient } from '/@/renderer/api/subsonic/subsonic-api';
import { resetAuthHydrationForTests, useAuthStore } from '/@/renderer/store/auth.store';
import { ServerListItemWithCredential, ServerType } from '/@/shared/types/domain-types';
import { ServerFeature } from '/@/shared/types/features-types';

function makeJellyfinServer(
    id: string,
    url: string,
    credential: string,
): ServerListItemWithCredential {
    return {
        credential,
        id,
        name: `Jellyfin ${id}`,
        type: ServerType.JELLYFIN,
        url,
        userId: `jf-user-${id}`,
        username: 'alice',
    };
}

function makeNavidromeServer(
    id: string,
    url: string,
    ndCredential: string,
    overrides: Partial<ServerListItemWithCredential> = {},
): ServerListItemWithCredential {
    return {
        credential: `u=alice&s=salt-${id}&t=tok-${id}`,
        id,
        name: `Navidrome ${id}`,
        ndCredential,
        type: ServerType.NAVIDROME,
        url,
        userId: `user-${id}`,
        username: 'alice',
        ...overrides,
    };
}

function makeSubsonicServer(
    id: string,
    url: string,
    credential: string,
): ServerListItemWithCredential {
    return {
        credential,
        id,
        name: `Subsonic ${id}`,
        type: ServerType.SUBSONIC,
        url,
        userId: `ss-user-${id}`,
        username: 'alice',
    };
}

describe('Stale API response isolation across server switches and disconnects (real Axios 1.21 mergeConfig)', () => {
    const originalWindow = globalThis.window;
    const originalNdAdapter = ndAxiosClient.defaults.adapter;
    const originalJfAdapter = jfAxiosClient.defaults.adapter;
    const originalSsAdapter = ssAxiosClient.defaults.adapter;

    beforeEach(() => {
        resetAuthHydrationForTests();
        resetCredentialVaultSessionForTests();
        hoistedMocks.memoryStorage.clear();
        hoistedMocks.toastError.mockClear();
        hoistedMocks.toastWarn.mockClear();
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            value: hoistedMocks.memoryStorage,
            writable: true,
        });
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: undefined,
            writable: true,
        });
        useAuthStore.setState({
            credentialsHydrated: true,
            credentialStorageMode: 'session-only',
            currentServer: null,
            serverList: {},
        });
    });

    afterEach(() => {
        ndAxiosClient.defaults.adapter = originalNdAdapter;
        jfAxiosClient.defaults.adapter = originalJfAdapter;
        ssAxiosClient.defaults.adapter = originalSsAdapter;
        vi.restoreAllMocks();
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: originalWindow,
            writable: true,
        });
    });

    it('Navidrome: ignores stale 200 x-nd-authorization from Server A after switching to Server B, while updating matching active server', async () => {
        const serverA = makeNavidromeServer('nd-a', 'http://192.168.1.10:4533', 'jwt-a-initial');
        const serverB = makeNavidromeServer('nd-b', 'http://192.168.1.20:4533', 'jwt-b-initial');

        useAuthStore.getState().actions.addServer(serverA);
        useAuthStore.getState().actions.addServer(serverB);
        useAuthStore.getState().actions.setCurrentServer(serverA);

        let releaseServerA!: () => void;
        const gateA = new Promise<void>((resolve) => {
            releaseServerA = resolve;
        });

        const adapter: AxiosAdapter = async (config) => {
            if (config.url?.includes('192.168.1.10')) {
                await gateA;
                return {
                    config,
                    data: [],
                    headers: { 'x-nd-authorization': 'jwt-a-refreshed-stale' },
                    status: 200,
                    statusText: 'OK',
                };
            }
            return {
                config,
                data: [],
                headers: { 'x-nd-authorization': 'jwt-b-refreshed-live' },
                status: 200,
                statusText: 'OK',
            };
        };
        ndAxiosClient.defaults.adapter = adapter;

        const pendingA = ndApiClient({ server: serverA }).getGenreList({
            query: { _order: 'ASC' },
        });

        // Switch active server to Server B before Server A responds.
        useAuthStore.getState().actions.setCurrentServer(serverB);
        releaseServerA();
        await pendingA;

        // Server B MUST keep its own JWT (never overwritten by Server A's stale header).
        expect(useAuthStore.getState().currentServer?.id).toBe('nd-b');
        expect(useAuthStore.getState().currentServer?.ndCredential).toBe('jwt-b-initial');
        expect(useAuthStore.getState().serverList['nd-b']?.ndCredential).toBe('jwt-b-initial');

        // A live request bound to the currently active Server B DOES refresh Server B's JWT.
        await ndApiClient({ server: serverB }).getGenreList({ query: { _order: 'ASC' } });
        expect(useAuthStore.getState().currentServer?.ndCredential).toBe('jwt-b-refreshed-live');
        expect(useAuthStore.getState().serverList['nd-b']?.ndCredential).toBe(
            'jwt-b-refreshed-live',
        );
    });

    it('Navidrome: ignores stale 401 across server switch, disconnect, and mid-reauth server switch', async () => {
        const serverA = makeNavidromeServer('nd-a', 'http://192.168.1.10:4533', 'jwt-a', {
            savePassword: true,
        });
        const serverB = makeNavidromeServer('nd-b', 'http://192.168.1.20:4533', 'jwt-b');

        useAuthStore.getState().actions.addServer(serverA);
        useAuthStore.getState().actions.addServer(serverB);
        useAuthStore.getState().actions.setCurrentServer(serverA);

        let release401!: () => void;
        const gate401 = new Promise<void>((resolve) => {
            release401 = resolve;
        });

        ndAxiosClient.defaults.adapter = async (config) => {
            await gate401;
            throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, null, {
                config,
                data: { error: 'Unauthorized' },
                headers: {},
                status: 401,
                statusText: 'Unauthorized',
            });
        };

        // Case 1: Switch to Server B before Server A's 401 settles.
        const reqA = ndApiClient({ server: serverA }).getGenreList({ query: { _order: 'ASC' } });
        useAuthStore.getState().actions.setCurrentServer(serverB);
        release401();
        await reqA;

        expect(useAuthStore.getState().currentServer?.id).toBe('nd-b');
        expect(useAuthStore.getState().currentServer?.ndCredential).toBe('jwt-b');

        // Case 2: Re-authenticate starts while Server A is active, then user switches to Server B
        // while axios.post('/auth/login') is in flight.
        let releaseReauthPost!: () => void;
        const gateReauthPost = new Promise<void>((resolve) => {
            releaseReauthPost = resolve;
        });

        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                feishinNimiHost: {
                    allowMusicServerOrigin: vi.fn(async (u: string) => u),
                    credentials: {
                        clearPassword: vi.fn(async () => ({ ok: true })),
                        clearServer: vi.fn(async () => ({ ok: true })),
                        getPassword: vi.fn(async () => 'saved-password-a'),
                        getStatus: vi.fn(async () => ({
                            encryptionAvailable: true,
                            storageMode: 'os-encrypted' as const,
                        })),
                        loadAll: vi.fn(async () => ({
                            credentials: {},
                            encryptionAvailable: true,
                            storageMode: 'os-encrypted' as const,
                        })),
                        set: vi.fn(async () => ({
                            encryptionAvailable: true,
                            persisted: true,
                            storageMode: 'os-encrypted' as const,
                        })),
                    },
                    syncMusicServerOrigins: vi.fn(async (urls: readonly string[]) => [...urls]),
                },
                localStorage: hoistedMocks.memoryStorage,
                location: { origin: 'https://feishin.invalid' },
            },
            writable: true,
        });

        const postSpy = vi.spyOn(axios, 'post').mockImplementation(async () => {
            await gateReauthPost;
            return {
                data: {
                    subsonicSalt: 'new-salt-a',
                    subsonicToken: 'new-subsonic-a',
                    token: 'new-jwt-a-should-not-apply',
                },
                status: 200,
            } as any;
        });

        ndAxiosClient.defaults.adapter = async (config) => {
            throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, null, {
                config,
                data: { error: 'Unauthorized' },
                headers: {},
                status: 401,
                statusText: 'Unauthorized',
            });
        };

        useAuthStore.getState().actions.setCurrentServer(serverA);
        const reauthReq = ndApiClient({ server: serverA }).getGenreList({
            query: { _order: 'ASC' },
        });

        // Wait a microtask for getServerPassword + axios.post to enter flight.
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(postSpy).toHaveBeenCalledTimes(1);

        // User switches to Server B before Server A's reauth POST returns.
        useAuthStore.getState().actions.setCurrentServer(serverB);
        releaseReauthPost();
        await reauthReq;

        expect(useAuthStore.getState().currentServer?.id).toBe('nd-b');
        expect(useAuthStore.getState().currentServer?.ndCredential).toBe('jwt-b');
        expect(useAuthStore.getState().serverList['nd-a']?.ndCredential).toBe('jwt-a');

        // Case 3: Stale 401 after disconnect leaves currentServer null cleanly.
        useAuthStore.getState().actions.setCurrentServer(null);
        await ndApiClient({ server: serverB }).getGenreList({ query: { _order: 'ASC' } });
        expect(useAuthStore.getState().currentServer).toBeNull();
        expect(useAuthStore.getState().serverList['nd-b']?.ndCredential).toBe('jwt-b');
    });

    it('Jellyfin: ignores stale 401 from Server A after switch/disconnect, while handling live active-server 401', async () => {
        const jfA = makeJellyfinServer('jf-a', 'http://192.168.1.30:8096', 'jf-token-a');
        const jfB = makeJellyfinServer('jf-b', 'http://192.168.1.31:8096', 'jf-token-b');

        useAuthStore.getState().actions.addServer(jfA);
        useAuthStore.getState().actions.addServer(jfB);
        useAuthStore.getState().actions.setCurrentServer(jfA);

        let releaseA!: () => void;
        const gateA = new Promise<void>((resolve) => {
            releaseA = resolve;
        });

        jfAxiosClient.defaults.adapter = async (config) => {
            if (config.url?.includes('192.168.1.30')) {
                await gateA;
            }
            throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, null, {
                config,
                data: { message: 'Unauthorized' },
                headers: {},
                status: 401,
                statusText: 'Unauthorized',
            });
        };

        const staleReq = jfApiClient({ server: jfA }).getServerInfo({});
        // Switch to jfB while jfA request is pending.
        useAuthStore.getState().actions.setCurrentServer(jfB);
        releaseA();
        await staleReq;

        // jfB must stay logged in with credentials untouched!
        expect(useAuthStore.getState().currentServer?.id).toBe('jf-b');
        expect(useAuthStore.getState().currentServer?.credential).toBe('jf-token-b');
        expect(useAuthStore.getState().serverList['jf-b']?.credential).toBe('jf-token-b');
        expect(hoistedMocks.toastError).not.toHaveBeenCalled();

        // A live 401 on the currently active jfB DOES clear jfB credentials and log out.
        await jfApiClient({ server: jfB }).getServerInfo({});
        expect(useAuthStore.getState().currentServer).toBeNull();
        expect(useAuthStore.getState().serverList['jf-b']?.credential).toBe('');
        expect(hoistedMocks.toastError).toHaveBeenCalledTimes(1);
    });

    it('Subsonic: ignores stale auth error code 40 from Server A after switch/disconnect, while handling live active-server code 40', async () => {
        const ssA = makeSubsonicServer(
            'ss-a',
            'http://192.168.1.40:4533',
            'u=alice&s=saltA&t=tokA',
        );
        const ssB = makeSubsonicServer(
            'ss-b',
            'http://192.168.1.41:4533',
            'u=alice&s=saltB&t=tokB',
        );

        useAuthStore.getState().actions.addServer(ssA);
        useAuthStore.getState().actions.addServer(ssB);
        useAuthStore.getState().actions.setCurrentServer(ssA);

        let releaseA!: () => void;
        const gateA = new Promise<void>((resolve) => {
            releaseA = resolve;
        });

        ssAxiosClient.defaults.adapter = async (config) => {
            if (config.url?.includes('192.168.1.40')) {
                await gateA;
            }
            return {
                config,
                data: {
                    'subsonic-response': {
                        error: {
                            code: 40,
                            message: 'Wrong username or password',
                        },
                        status: 'failed',
                        version: '1.16.1',
                    },
                },
                headers: {},
                status: 200,
                statusText: 'OK',
            };
        };

        const staleReq = ssApiClient({ server: ssA }).ping({});
        // Switch to ssB while ssA ping is in flight.
        useAuthStore.getState().actions.setCurrentServer(ssB);
        releaseA();
        await staleReq;

        // ssB MUST stay authenticated and untouched!
        expect(useAuthStore.getState().currentServer?.id).toBe('ss-b');
        expect(useAuthStore.getState().currentServer?.credential).toBe('u=alice&s=saltB&t=tokB');
        expect(useAuthStore.getState().serverList['ss-b']?.credential).toBe(
            'u=alice&s=saltB&t=tokB',
        );
        expect(hoistedMocks.toastError).not.toHaveBeenCalled();

        // Disconnecting before a stale error code 40 settles does not throw or corrupt state.
        useAuthStore.getState().actions.setCurrentServer(null);
        await ssApiClient({ server: ssA }).ping({});
        expect(useAuthStore.getState().currentServer).toBeNull();
        expect(hoistedMocks.toastError).not.toHaveBeenCalled();

        // A live error code 40 on the active ssB DOES trigger logout.
        useAuthStore.getState().actions.setCurrentServer(ssB);
        await ssApiClient({ server: ssB }).ping({});
        expect(useAuthStore.getState().currentServer).toBeNull();
        expect(useAuthStore.getState().serverList['ss-b']?.credential).toBe('');
        expect(hoistedMocks.toastError).toHaveBeenCalledTimes(1);
    });

    it('Subsonic getStreamUrl: uses direct server URL when forRenderer is true even for OpenSubsonic transcode streams', async () => {
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                feishinNimiHost: {
                    allowMusicServerOrigin: vi.fn(async (u: string) => u),
                    syncMusicServerOrigins: vi.fn(async (urls: readonly string[]) => [...urls]),
                },
                localStorage: hoistedMocks.memoryStorage,
                location: { origin: 'https://feishin.invalid' },
            },
            writable: true,
        });

        const server: ServerListItemWithCredential = {
            ...makeSubsonicServer('ss-dlna', 'http://192.168.1.50:4533', 'u=alice&s=saltD&t=tokD'),
            features: {
                [ServerFeature.OS_TRANSCODE_DECISION]: [1],
            },
        };
        useAuthStore.getState().actions.addServer(server);
        useAuthStore.getState().actions.setCurrentServer(server);

        ssAxiosClient.defaults.adapter = async (config) => ({
            config,
            data: {
                'subsonic-response': {
                    status: 'ok',
                    transcodeDecision: {
                        canDirectPlay: false,
                        transcodeParams: 'fmt-mp3-320',
                        transcodeReason: ['codec not supported'],
                    },
                    version: '1.16.1',
                },
            },
            headers: {},
            status: 200,
            statusText: 'OK',
        });

        const dlnaUrl = await controller.getStreamUrl({
            apiClientProps: { serverId: server.id },
            query: {
                forRenderer: true,
                id: 'track-42',
                mediaType: 'song',
            },
        });
        expect(dlnaUrl).toContain('http://192.168.1.50:4533/rest/getTranscodeStream.view?');
        expect(dlnaUrl).not.toContain('feishin.invalid/_music_proxy');

        const localWebUrl = await controller.getStreamUrl({
            apiClientProps: { serverId: server.id },
            query: {
                forRenderer: false,
                id: 'track-42',
                mediaType: 'song',
            },
        });
        expect(localWebUrl).toContain(
            'https://feishin.invalid/_music_proxy/http/192.168.1.50:4533/rest/getTranscodeStream.view?',
        );
    });
});

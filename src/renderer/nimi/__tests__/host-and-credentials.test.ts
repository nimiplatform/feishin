import {
    NIMI_CONNECTION_REQUIRED_REASON_CODE,
    type NimiAppSessionSnapshot,
    type NimiRequireRuntimeResult,
    type NimiShellElement,
} from '@nimiplatform/app-shell';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { streamMusicCurator } from '../ai-client';
import {
    getServerPassword,
    resetCredentialVaultSessionForTests,
    saveServerPassword,
} from '../credential-vault';
import { attachNimiLifecycleListeners } from '../lifecycle-bridge';
import {
    assertRequestMatchesServerOrigin,
    type FeishinNimiHostBridge,
    getProxiedServerUrl,
} from '../music-proxy-client';
import { setNimiRuntimeBridgeOverrides } from '../runtime-bridge';
import { disconnectActiveMusicServer, switchActiveMusicServer } from '../server-session';
import { useNimiMusicStudioStore } from '../studio-store';

import isElectron from '/@/renderer/shims/is-electron';
import { resetAuthHydrationForTests, useAuthStore } from '/@/renderer/store/auth.store';
import {
    getDlnaPlayer,
    hasDlnaCasting,
    hasMpvPlayback,
    hasProtectedPasswordVault,
    isDesktopElectronRuntime,
    isNimiDesktopHost,
    supportsAudioOutputDeviceSelection,
} from '/@/renderer/utils/host-capabilities';
import { getClientType } from '/@/shared/api/utils';
import { ServerListItemWithCredential, ServerType } from '/@/shared/types/domain-types';

function createMemoryStorage(): Storage {
    const store = new Map<string, string>();
    return {
        clear() {
            store.clear();
        },
        getItem(key: string) {
            return store.get(key) ?? null;
        },
        key(index: number) {
            return [...store.keys()][index] ?? null;
        },
        get length() {
            return store.size;
        },
        removeItem(key: string) {
            store.delete(key);
        },
        setItem(key: string, value: string) {
            store.set(key, value);
        },
    };
}

function makeServer(
    overrides: Partial<ServerListItemWithCredential> = {},
): ServerListItemWithCredential {
    return {
        credential: 'u=alice&s=saltA&t=tokenA',
        id: 'srv-a',
        name: 'Home Navidrome',
        ndCredential: 'jwt-secret-a',
        type: ServerType.NAVIDROME,
        url: 'http://192.168.1.10:4533',
        userId: 'user-a',
        username: 'alice',
        ...overrides,
    };
}

describe('Host capability detection & is-electron shim parity', () => {
    const originalWindow = globalThis.window;
    const originalNavigator = globalThis.navigator;
    const originalAudioContext = globalThis.AudioContext;
    const originalHtmlMediaElement = globalThis.HTMLMediaElement;

    afterEach(() => {
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: originalWindow,
            writable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: originalNavigator,
            writable: true,
        });
        Object.defineProperty(globalThis, 'AudioContext', {
            configurable: true,
            value: originalAudioContext,
            writable: true,
        });
        Object.defineProperty(globalThis, 'HTMLMediaElement', {
            configurable: true,
            value: originalHtmlMediaElement,
            writable: true,
        });
    });

    it('detects Nimi Desktop Electron capabilities honestly without dereferencing missing window.api', () => {
        const dlnaStub = { discover: vi.fn() } as unknown as FeishinNimiHostBridge['dlnaPlayer'];
        const dlnaListenerStub = {
            rendererCurrentTime: vi.fn(),
        } as unknown as FeishinNimiHostBridge['dlnaPlayerListener'];

        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                feishinNimiHost: {
                    allowMusicServerOrigin: vi.fn(),
                    credentials: {
                        clearPassword: vi.fn(),
                        clearServer: vi.fn(),
                        getPassword: vi.fn(),
                        getStatus: vi.fn(),
                        loadAll: vi.fn(),
                        set: vi.fn(),
                    },
                    dlnaPlayer: dlnaStub,
                    dlnaPlayerListener: dlnaListenerStub,
                    syncMusicServerOrigins: vi.fn(),
                },
                location: { origin: 'https://feishin.invalid' },
            },
            writable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: {
                mediaDevices: { enumerateDevices: vi.fn(async () => []) },
                userAgent: 'Mozilla/5.0 Electron/45.8.2 Chrome/136.0.0.0',
            },
            writable: true,
        });
        class FakeAudioContext {
            setSinkId = vi.fn();
        }
        FakeAudioContext.prototype.setSinkId = vi.fn();
        Object.defineProperty(globalThis, 'AudioContext', {
            configurable: true,
            value: FakeAudioContext,
            writable: true,
        });

        expect(isElectron()).toBe(false);
        expect(isNimiDesktopHost()).toBe(true);
        expect(isDesktopElectronRuntime()).toBe(true);
        expect(supportsAudioOutputDeviceSelection()).toBe(true);
        expect(hasDlnaCasting()).toBe(true);
        expect(getDlnaPlayer()).toBe(dlnaStub);
        expect(hasMpvPlayback()).toBe(false);
        expect(hasProtectedPasswordVault()).toBe(true);
        expect(getClientType()).toBe('Desktop Client');
    });

    it('returns true for isElectron() when upstream Electron window.api preload IS present', () => {
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                api: {
                    dlnaPlayer: { discover: vi.fn() },
                    dlnaPlayerListener: { rendererCurrentTime: vi.fn() },
                    localSettings: { passwordSet: vi.fn() },
                    mpvPlayer: { play: vi.fn() },
                    mpvPlayerListener: { rendererPlayerFallback: vi.fn() },
                },
            },
            writable: true,
        });

        expect(isElectron()).toBe(true);
        expect(isDesktopElectronRuntime()).toBe(true);
        expect(hasMpvPlayback()).toBe(true);
        expect(hasDlnaCasting()).toBe(true);
        expect(hasProtectedPasswordVault()).toBe(true);
        expect(getClientType()).toBe('Desktop Client');
    });

    it('keeps Web browser and managed-web webview mode honest about browser-supported features', () => {
        // Managed-web webview with Electron UA but no Feishin desktop preload, and Safari/Firefox without setSinkId.
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                location: { origin: 'https://music.web.example' },
            },
            writable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: {
                mediaDevices: { enumerateDevices: vi.fn(async () => []) },
                userAgent: 'Mozilla/5.0 Electron/45.8.2 Safari/605.1.15',
            },
            writable: true,
        });
        class AudioContextWithoutSinkId {}
        class HtmlMediaWithoutSinkId {}
        Object.defineProperty(globalThis, 'AudioContext', {
            configurable: true,
            value: AudioContextWithoutSinkId,
            writable: true,
        });
        Object.defineProperty(globalThis, 'HTMLMediaElement', {
            configurable: true,
            value: HtmlMediaWithoutSinkId,
            writable: true,
        });

        expect(isElectron()).toBe(false);
        expect(isNimiDesktopHost()).toBe(false);
        expect(isDesktopElectronRuntime()).toBe(false);
        expect(supportsAudioOutputDeviceSelection()).toBe(false);
        expect(hasDlnaCasting()).toBe(false);
        expect(hasMpvPlayback()).toBe(false);
        expect(hasProtectedPasswordVault()).toBe(false);

        // Chromium Web browser WITH setSinkId supports audio output routing honestly, but NOT DLNA or MPV.
        class ChromiumAudioContext {
            setSinkId = vi.fn();
        }
        ChromiumAudioContext.prototype.setSinkId = vi.fn();
        Object.defineProperty(globalThis, 'AudioContext', {
            configurable: true,
            value: ChromiumAudioContext,
            writable: true,
        });
        expect(supportsAudioOutputDeviceSelection()).toBe(true);
        expect(hasDlnaCasting()).toBe(false);
    });
});

describe('Service companion credential protection, server switch, and Nimi independence', () => {
    const originalWindow = globalThis.window;
    const originalLocalStorage = globalThis.localStorage;

    beforeEach(() => {
        resetAuthHydrationForTests();
        resetCredentialVaultSessionForTests();
        const memStorage = createMemoryStorage();
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            value: memStorage,
            writable: true,
        });
        useAuthStore.setState({
            credentialsHydrated: false,
            credentialStorageMode: 'session-only',
            currentServer: null,
            serverList: {},
        });
    });

    afterEach(() => {
        setNimiRuntimeBridgeOverrides({ getShell: null, requireRuntime: null });
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: originalWindow,
            writable: true,
        });
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            value: originalLocalStorage,
            writable: true,
        });
    });

    it('never writes server credentials to localStorage, migrates legacy plaintext tokens to safeStorage, and clears them cleanly on switch/disconnect', async () => {
        const vault = new Map<
            string,
            { credential?: string; ndCredential?: string; password?: string }
        >();
        const syncOriginsSpy = vi.fn(async (urls: readonly string[]) => [...urls]);
        const dlnaDisconnectSpy = vi.fn(async () => true);

        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                feishinNimiHost: {
                    allowMusicServerOrigin: vi.fn(async (u: string) => u),
                    credentials: {
                        clearPassword: vi.fn(async (serverId: string) => {
                            const entry = vault.get(serverId);
                            if (entry) delete entry.password;
                            return { ok: true };
                        }),
                        clearServer: vi.fn(async (serverId: string) => {
                            vault.delete(serverId);
                            return { ok: true };
                        }),
                        getPassword: vi.fn(
                            async (serverId: string) => vault.get(serverId)?.password ?? null,
                        ),
                        getStatus: vi.fn(async () => ({
                            encryptionAvailable: true,
                            storageMode: 'os-encrypted' as const,
                        })),
                        loadAll: vi.fn(async () => ({
                            credentials: Object.fromEntries(
                                [...vault.entries()].map(([id, e]) => [
                                    id,
                                    {
                                        ...(e.credential ? { credential: e.credential } : {}),
                                        ...(e.ndCredential ? { ndCredential: e.ndCredential } : {}),
                                    },
                                ]),
                            ),
                            encryptionAvailable: true,
                            storageMode: 'os-encrypted' as const,
                        })),
                        set: vi.fn(
                            async (payload: {
                                credential?: null | string;
                                ndCredential?: null | string;
                                password?: null | string;
                                serverId: string;
                            }) => {
                                const prev = vault.get(payload.serverId) ?? {};
                                vault.set(payload.serverId, {
                                    ...prev,
                                    ...('credential' in payload
                                        ? { credential: payload.credential ?? undefined }
                                        : {}),
                                    ...('ndCredential' in payload
                                        ? { ndCredential: payload.ndCredential ?? undefined }
                                        : {}),
                                    ...('password' in payload
                                        ? { password: payload.password ?? undefined }
                                        : {}),
                                });
                                return {
                                    encryptionAvailable: true,
                                    persisted: true,
                                    storageMode: 'os-encrypted' as const,
                                };
                            },
                        ),
                    },
                    dlnaPlayer: {
                        disconnect: dlnaDisconnectSpy,
                    } as unknown as FeishinNimiHostBridge['dlnaPlayer'],
                    syncMusicServerOrigins: syncOriginsSpy,
                },
                location: { origin: 'https://feishin.invalid' },
            },
            writable: true,
        });

        const serverA = makeServer({
            credential: 'u=alice&s=saltA&t=secret-token-a',
            id: 'srv-a',
            ndCredential: 'nd-jwt-secret-a',
            url: 'http://192.168.1.10:4533',
        });
        const serverB = makeServer({
            credential: 'jf-secret-token-b',
            id: 'srv-b',
            name: 'Living Room Jellyfin',
            ndCredential: undefined,
            type: ServerType.JELLYFIN,
            url: 'http://192.168.1.20:8096',
        });

        useAuthStore.getState().actions.addServer(serverA);
        useAuthStore.getState().actions.addServer(serverB);
        await saveServerPassword(serverA.id, 'alice-secret-pass');
        expect(await getServerPassword(serverA.id)).toBe('alice-secret-pass');

        // Wait for async vault writes.
        await Promise.resolve();

        // Persisted localStorage MUST NOT contain any credentials, JWTs, or passwords.
        const persistedRaw = localStorage.getItem('store_authentication') ?? '';
        expect(persistedRaw).not.toContain('secret-token-a');
        expect(persistedRaw).not.toContain('nd-jwt-secret-a');
        expect(persistedRaw).not.toContain('jf-secret-token-b');
        expect(persistedRaw).not.toContain('alice-secret-pass');

        // Origin enforcement blocks sending Server A credentials to Server B URL.
        const serverAProxyUrl = getProxiedServerUrl(serverA)!;
        const serverBProxyUrl = getProxiedServerUrl(serverB)!;
        expect(() =>
            assertRequestMatchesServerOrigin(`${serverAProxyUrl}/api/album`, serverA),
        ).not.toThrow();
        expect(() =>
            assertRequestMatchesServerOrigin(`${serverBProxyUrl}/api/album`, serverA),
        ).toThrow(/proxied server origin/i);
        expect(() =>
            assertRequestMatchesServerOrigin('https://evil.example/api/album', serverA),
        ).toThrow(/does not match/i);

        // Switching servers clears previous cache, disconnects DLNA, and locks proxy allowlist to Server B only.
        const qc = new QueryClient();
        qc.setQueryData(['srv-a', 'albums'], [{ id: 'alb-1' }]);
        useAuthStore.getState().actions.setCurrentServer(serverA);

        await switchActiveMusicServer(serverB, { clearMusicFolder: true, queryClient: qc });
        expect(useAuthStore.getState().currentServer?.id).toBe('srv-b');
        expect(dlnaDisconnectSpy).toHaveBeenCalledTimes(1);
        expect(syncOriginsSpy).toHaveBeenLastCalledWith(['http://192.168.1.20:8096']);
        expect(qc.getQueryData(['srv-a', 'albums'])).toBeUndefined();

        // Disconnecting music server clears credentials + allowlist while preserving Nimi Music Studio curations.
        useNimiMusicStudioStore.setState({
            curations: [
                {
                    content: '# Synth Drive',
                    createdAt: '2026-12-21T00:00:00.000Z',
                    id: 'cur-keep',
                    mode: 'playlist',
                    prompt: 'synth',
                    title: 'Synth Drive',
                },
            ],
        });

        await disconnectActiveMusicServer({ queryClient: qc, serverId: 'srv-b' });
        expect(useAuthStore.getState().currentServer).toBeNull();
        expect(vault.has('srv-b')).toBe(false);
        expect(syncOriginsSpy).toHaveBeenLastCalledWith([]);
        expect(useNimiMusicStudioStore.getState().curations).toHaveLength(1);
    });

    it('migrates legacy plaintext tokens on hydration and warns when OS encryption is unavailable without writing plaintext to localStorage', async () => {
        const setSpy = vi.fn(async () => ({
            encryptionAvailable: false,
            persisted: false,
            storageMode: 'session-only' as const,
        }));
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: {
                feishinNimiHost: {
                    allowMusicServerOrigin: vi.fn(async (u: string) => u),
                    credentials: {
                        clearPassword: vi.fn(async () => ({ ok: true })),
                        clearServer: vi.fn(async () => ({ ok: true })),
                        getPassword: vi.fn(async () => null),
                        getStatus: vi.fn(async () => ({
                            encryptionAvailable: false,
                            storageMode: 'session-only' as const,
                        })),
                        loadAll: vi.fn(async () => ({
                            credentials: {},
                            encryptionAvailable: false,
                            storageMode: 'session-only' as const,
                        })),
                        set: setSpy,
                    },
                    syncMusicServerOrigins: vi.fn(async (urls: readonly string[]) => [...urls]),
                },
                location: { origin: 'https://feishin.invalid' },
            },
            writable: true,
        });

        const legacyServer = makeServer({
            credential: 'legacy-subsonic-token',
            id: 'srv-legacy',
            ndCredential: 'legacy-nd-jwt',
        });

        // Simulate legacy plaintext tokens loaded into store state before hydration.
        useAuthStore.setState({
            credentialsHydrated: false,
            currentServer: legacyServer,
            serverList: { 'srv-legacy': legacyServer },
        });

        const mode = await useAuthStore.getState().actions.hydrateServerCredentials();
        expect(mode).toBe('session-only');
        expect(useAuthStore.getState().credentialsHydrated).toBe(true);
        expect(useAuthStore.getState().credentialStorageMode).toBe('session-only');
        expect(setSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                credential: 'legacy-subsonic-token',
                ndCredential: 'legacy-nd-jwt',
                serverId: 'srv-legacy',
            }),
        );

        // Save Password must return false when OS encryption is unavailable (no plaintext fallback).
        expect(await saveServerPassword('srv-legacy', 'my-pass')).toBe(false);

        // Persisted localStorage MUST NOT retain any legacy plaintext tokens after hydration.
        const persistedRaw = localStorage.getItem('store_authentication') ?? '';
        expect(persistedRaw).not.toContain('legacy-subsonic-token');
        expect(persistedRaw).not.toContain('legacy-nd-jwt');
    });

    it('keeps music server auth and playback unaffected when Nimi disconnects or AI models are unconfigured', async () => {
        const requireRuntime = vi.fn(async (): Promise<NimiRequireRuntimeResult> => ({
            ok: false,
            prompted: true,
            reason: 'disconnected',
            reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
            slotId: 'curator',
        }));
        setNimiRuntimeBridgeOverrides({ requireRuntime });

        const serverA = makeServer();
        useAuthStore.getState().actions.addServer(serverA);
        useAuthStore.getState().actions.setCurrentServer(serverA);

        // Passive Nimi lifecycle events (disconnect & revocation) must NOT touch music server auth.
        let currentSnapshot: NimiAppSessionSnapshot = Object.freeze({
            busy: 'none' as const,
            identity: { status: 'signed-out' as const },
            issue: null,
            pendingRevocation: false,
            revoked: false,
            runtime: { status: 'disconnected' as const },
            view: null,
            webView: null,
        });
        const shellTarget = Object.assign(new EventTarget(), {});
        Object.defineProperty(shellTarget, 'snapshot', {
            configurable: true,
            get: () => currentSnapshot,
        });
        const detach = attachNimiLifecycleListeners(shellTarget as unknown as NimiShellElement, {
            onAbortAi: vi.fn(),
            onClearRuntimeCache: () => useNimiMusicStudioStore.getState().clearRuntimeSyncCache(),
        });

        currentSnapshot = Object.freeze({
            ...currentSnapshot,
            revoked: false,
            runtime: { reason: 'manual-disconnect' as const, status: 'disconnected' as const },
            view: null,
        });
        shellTarget.dispatchEvent(
            new CustomEvent('nimi:disconnected', { detail: { manual: true, retained: false } }),
        );
        currentSnapshot = Object.freeze({
            ...currentSnapshot,
            revoked: true,
            runtime: { status: 'unavailable' as const },
            view: null,
        });
        shellTarget.dispatchEvent(
            new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }),
        );

        expect(useAuthStore.getState().currentServer?.id).toBe('srv-a');
        expect(useAuthStore.getState().currentServer?.credential).toBe(serverA.credential);
        expect(useAuthStore.getState().currentServer?.ndCredential).toBe(serverA.ndCredential);

        // Unconfigured/disconnected Nimi AI only affects explicit AI studio calls, never music playback/server URLs.
        expect(requireRuntime).not.toHaveBeenCalled();
        const aiResult = await streamMusicCurator({ mode: 'playlist', prompt: 'Jazz focus' });
        expect(aiResult.status).toBe('connection-required');
        expect(useAuthStore.getState().currentServer?.id).toBe('srv-a');

        detach();
    });
});

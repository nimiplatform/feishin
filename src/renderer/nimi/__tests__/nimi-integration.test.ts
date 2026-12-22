import {
    NIMI_CONNECTION_REQUIRED_REASON_CODE,
    type NimiAppScope,
    type NimiAppSessionSnapshot,
    type NimiRequireRuntimeResult,
    type NimiShellElement,
} from '@nimiplatform/app-shell';
import type { NimiAIConfigSnapshot, NimiImageCapabilityProfile } from '@nimiplatform/sdk/ai';
import type {
    NimiLocalAppScenarioJobEvent,
    NimiLocalAppSubscription,
    NimiLocalAppTextTurnEvent,
    NimiLocalAppTextTurnInput,
} from '@nimiplatform/sdk/app';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    buildCuratorMessages,
    generatePlaylistArtwork,
    streamMusicCurator,
} from '../ai-client';
import { attachNimiLifecycleListeners } from '../lifecycle-bridge';
import {
    abortAllActiveAiRequests,
    registerActiveAiAbortController,
    setNimiRuntimeBridgeOverrides,
} from '../runtime-bridge';
import {
    extractTitleFromCuratorOutput,
    isNotFoundError,
    loadStudioFromRuntime,
    mergeStudioCurations,
    normalizeStudioPayloadForJson,
    sanitizeServerBookmarks,
    saveStudioToRuntime,
    STUDIO_STORAGE_PATH,
    type StudioCurationItem,
} from '../studio-storage';
import { useNimiMusicStudioStore } from '../studio-store';

function createMockSubscription<T>(
    events: readonly T[],
    options: { delayMs?: number; onCancel?: () => void } = {},
): NimiLocalAppSubscription<T> {
    let cancelled = false;
    return {
        cancel: vi.fn(async () => {
            cancelled = true;
            options.onCancel?.();
        }),
        async *[Symbol.asyncIterator]() {
            for (const event of events) {
                if (options.delayMs) {
                    await new Promise((resolve) => setTimeout(resolve, options.delayMs));
                }
                if (cancelled) return;
                yield event;
            }
        },
    };
}

function createMockScope(overrides: {
    aiConfigGet?: ReturnType<typeof vi.fn>;
    artifactsRead?: ReturnType<typeof vi.fn>;
    readJson?: ReturnType<typeof vi.fn>;
    scenarioCancel?: ReturnType<typeof vi.fn>;
    scenarioGet?: ReturnType<typeof vi.fn>;
    scenarioSubmit?: ReturnType<typeof vi.fn>;
    scenarioSubscribe?: ReturnType<typeof vi.fn>;
    signal?: AbortSignal;
    streamTurn?: ReturnType<typeof vi.fn>;
    writeJson?: ReturnType<typeof vi.fn>;
} = {}): NimiAppScope {
    const controller = new AbortController();
    return {
        client: {
            ai: {
                artifacts: {
                    read:
                        overrides.artifactsRead ??
                        vi.fn(async () => ({
                            bytes: new Uint8Array([137, 80, 78, 71]),
                            mimeType: 'image/png',
                            sizeBytes: 4,
                        })),
                },
                scenarioJobs: {
                    cancel: overrides.scenarioCancel ?? vi.fn(async () => ({ job: {} })),
                    get: overrides.scenarioGet ?? vi.fn(async () => ({ job: {} })),
                    submit: overrides.scenarioSubmit ?? vi.fn(async () => ({ job: {} })),
                    subscribe: overrides.scenarioSubscribe ?? vi.fn(),
                },
                text: {
                    streamTurn: overrides.streamTurn ?? vi.fn(),
                },
            },
            ...(overrides.aiConfigGet
                ? {
                      aiConfig: {
                          get: overrides.aiConfigGet,
                      },
                  }
                : {}),
            storage: {
                readJson: overrides.readJson ?? vi.fn(),
                removeJson: vi.fn(),
                writeJson:
                    overrides.writeJson ??
                    vi.fn(async (_path: string, value: unknown) => ({
                        sizeBytes: JSON.stringify(value).length,
                        value,
                    })),
            },
        },
        features: {
            agentManagement: false,
            localAgents: false,
            modelSettings: true,
        },
        signal: overrides.signal ?? controller.signal,
        viewKey: 'view-test-1',
    } as unknown as NimiAppScope;
}

afterEach(() => {
    setNimiRuntimeBridgeOverrides({ getShell: null, requireRuntime: null });
    abortAllActiveAiRequests('test cleanup');
    useNimiMusicStudioStore.setState({
        curations: [],
        lastRuntimeSyncAt: null,
        opened: false,
        runtimeServerBookmarks: [],
        runtimeSessionEpoch: 0,
    });
});

function createSnapshot(
    overrides: Partial<NimiAppSessionSnapshot> = {},
): NimiAppSessionSnapshot {
    return Object.freeze({
        busy: 'none' as const,
        identity: { status: 'signed-out' as const },
        issue: null,
        pendingRevocation: false,
        revoked: false,
        runtime: { status: 'disconnected' as const },
        view: null,
        webView: null,
        ...overrides,
    });
}

class MockNimiShell extends EventTarget {
    private currentSnapshot: NimiAppSessionSnapshot;

    constructor(initialSnapshot: NimiAppSessionSnapshot) {
        super();
        this.currentSnapshot = initialSnapshot;
    }

    get snapshot(): NimiAppSessionSnapshot {
        return this.currentSnapshot;
    }

    publish(
        next: NimiAppSessionSnapshot,
        events: ReadonlyArray<'nimi:disconnected' | 'nimi:revoked' | 'nimi:scope-change' | 'nimi:state-change'> = [
            'nimi:state-change',
        ],
    ): void {
        this.currentSnapshot = next;
        for (const name of events) {
            if (name === 'nimi:state-change') {
                this.dispatchEvent(new CustomEvent(name, { detail: { snapshot: next } }));
            } else if (name === 'nimi:revoked') {
                this.dispatchEvent(
                    new CustomEvent(name, { detail: { reasonCode: next.issue?.reasonCode } }),
                );
            } else if (name === 'nimi:disconnected') {
                this.dispatchEvent(
                    new CustomEvent(name, {
                        detail: {
                            manual:
                                next.runtime.status === 'disconnected' &&
                                next.runtime.reason === 'manual-disconnect',
                            retained: Boolean(next.view),
                        },
                    }),
                );
            } else {
                this.dispatchEvent(
                    new CustomEvent(name, {
                        detail: {
                            reason: next.revoked ? 'revoked' : 'connected',
                            retained: Boolean(next.view),
                            scope: next.view?.scope ?? null,
                            viewKey: next.view?.viewKey ?? null,
                        },
                    }),
                );
            }
        }
    }
}

describe('Nimi lifecycle passive startup, App Shell 0.28.0 contract & account isolation', () => {
    it('never triggers requireNimiRuntime on attach, never treats view===null as revocation, and preserves state across same-view transient disconnect and reconnect', () => {
        const requireSpy = vi.fn();
        setNimiRuntimeBridgeOverrides({ requireRuntime: requireSpy });

        const shell = new MockNimiShell(createSnapshot({ revoked: false, view: null }));
        const abortSpy = vi.fn();
        const clearCacheSpy = vi.fn();

        const detach = attachNimiLifecycleListeners(
            shell as unknown as NimiShellElement,
            {
                onAbortAi: abortSpy,
                onClearRuntimeCache: clearCacheSpy,
            },
        );

        expect(requireSpy).not.toHaveBeenCalled();
        expect(abortSpy).not.toHaveBeenCalled();
        expect(clearCacheSpy).not.toHaveBeenCalled();

        // Admit view-A with connection-1
        const scope1 = createMockScope();
        const identitySignal = new AbortController().signal;
        shell.publish(
            createSnapshot({
                identity: {
                    signal: identitySignal,
                    status: 'signed-in',
                    user: { accountId: 'acct-a', displayName: 'Alice' },
                    viewKey: 'identity-1',
                },
                revoked: false,
                runtime: { scope: scope1, status: 'connected' },
                view: { scope: scope1, viewKey: 'view-a' },
            }),
            ['nimi:scope-change', 'nimi:state-change'],
        );
        expect(abortSpy).not.toHaveBeenCalled();
        expect(clearCacheSpy).not.toHaveBeenCalled();

        // Transient same-view disconnect (view stays 'view-a', scope becomes null)
        shell.publish(
            createSnapshot({
                identity: {
                    signal: identitySignal,
                    status: 'signed-in',
                    user: { accountId: 'acct-a', displayName: 'Alice' },
                    viewKey: 'identity-1',
                },
                revoked: false,
                runtime: { status: 'recovering' },
                view: { scope: null, viewKey: 'view-a' },
            }),
            ['nimi:scope-change', 'nimi:disconnected', 'nimi:state-change'],
        );
        expect(abortSpy).not.toHaveBeenCalled();
        expect(clearCacheSpy).not.toHaveBeenCalled();

        // Transient desktop unavailable (view === null, identity.status === 'unavailable', revoked === false)
        shell.publish(
            createSnapshot({
                identity: { status: 'unavailable' },
                revoked: false,
                runtime: { status: 'unavailable' },
                view: null,
            }),
            ['nimi:scope-change', 'nimi:disconnected', 'nimi:state-change'],
        );
        expect(abortSpy).not.toHaveBeenCalled();
        expect(clearCacheSpy).not.toHaveBeenCalled();

        // Same-view reconnect with a new ephemeral connection scope.viewKey ('connection-2')
        const scope2 = { ...createMockScope(), viewKey: 'connection-2' } as NimiAppScope;
        shell.publish(
            createSnapshot({
                identity: {
                    signal: identitySignal,
                    status: 'signed-in',
                    user: { accountId: 'acct-a', displayName: 'Alice' },
                    viewKey: 'identity-1',
                },
                revoked: false,
                runtime: { scope: scope2, status: 'connected' },
                view: { scope: scope2, viewKey: 'view-a' },
            }),
            ['nimi:scope-change', 'nimi:state-change'],
        );
        expect(abortSpy).not.toHaveBeenCalled();
        expect(clearCacheSpy).not.toHaveBeenCalled();

        // Live revocation fires cleanup ONCE across back-to-back revoked + scope-change + state-change events,
        // preserving user's saved local curations while incrementing runtimeSessionEpoch.
        const activeController = new AbortController();
        registerActiveAiAbortController(activeController);
        useNimiMusicStudioStore.setState({
            curations: [
                {
                    content: '# Midnight Synth\n1. Kavinsky - Nightcall',
                    createdAt: '2026-12-18T00:00:00.000Z',
                    id: 'local-1',
                    mode: 'playlist',
                    prompt: 'synth drive',
                    title: 'Midnight Synth',
                },
            ],
            lastRuntimeSyncAt: '2026-12-18T01:00:00.000Z',
            runtimeServerBookmarks: [
                { id: 'srv-1', name: 'Home Navidrome', type: 'navidrome', url: 'https://music.local' },
            ],
            runtimeSessionEpoch: 0,
        });

        shell.publish(
            createSnapshot({
                identity: { status: 'signed-out' },
                revoked: true,
                runtime: { status: 'unavailable' },
                view: null,
            }),
            ['nimi:revoked', 'nimi:scope-change', 'nimi:state-change'],
        );
        expect(abortSpy).toHaveBeenCalledTimes(1);
        expect(clearCacheSpy).toHaveBeenCalledTimes(1);

        // Apply the real store cleanup & verify user curations stay untouched while epoch advances.
        useNimiMusicStudioStore.getState().clearRuntimeSyncCache();
        expect(useNimiMusicStudioStore.getState().curations).toHaveLength(1);
        expect(useNimiMusicStudioStore.getState().lastRuntimeSyncAt).toBeNull();
        expect(useNimiMusicStudioStore.getState().runtimeServerBookmarks).toEqual([]);
        expect(useNimiMusicStudioStore.getState().runtimeSessionEpoch).toBe(1);

        // Explicit manual disconnect also triggers cleanup.
        shell.publish(
            createSnapshot({
                identity: {
                    signal: identitySignal,
                    status: 'signed-in',
                    user: { accountId: 'acct-a', displayName: 'Alice' },
                    viewKey: 'identity-2',
                },
                revoked: false,
                runtime: { reason: 'manual-disconnect', status: 'disconnected' },
                view: null,
            }),
            ['nimi:scope-change', 'nimi:disconnected', 'nimi:state-change'],
        );
        expect(abortSpy).toHaveBeenCalledTimes(2);
        expect(clearCacheSpy).toHaveBeenCalledTimes(2);

        detach();
    });

    it('detects late-mount snapshot.revoked immediately on attach and isolates direct account or view switch', () => {
        // 1. Late-mount revocation: shell is ALREADY revoked before attachNimiLifecycleListeners runs.
        const revokedShell = new MockNimiShell(
            createSnapshot({
                identity: { status: 'signed-out' },
                revoked: true,
                runtime: { status: 'unavailable' },
                view: null,
            }),
        );
        const lateAbort = vi.fn();
        const lateClear = vi.fn();
        const detachRevoked = attachNimiLifecycleListeners(
            revokedShell as unknown as NimiShellElement,
            {
                onAbortAi: lateAbort,
                onClearRuntimeCache: lateClear,
            },
        );
        expect(lateAbort).toHaveBeenCalledTimes(1);
        expect(lateClear).toHaveBeenCalledTimes(1);
        detachRevoked();

        // 2. Account switch (acct-a -> acct-b) and view switch (view-b -> view-c) immediately abort & clear.
        const scopeA = createMockScope();
        const shell = new MockNimiShell(
            createSnapshot({
                identity: {
                    signal: new AbortController().signal,
                    status: 'signed-in',
                    user: { accountId: 'acct-a', displayName: 'Alice' },
                    viewKey: 'identity-1',
                },
                revoked: false,
                runtime: { scope: scopeA, status: 'connected' },
                view: { scope: scopeA, viewKey: 'view-a' },
            }),
        );
        const switchAbort = vi.fn();
        const switchClear = vi.fn();
        const detachSwitch = attachNimiLifecycleListeners(
            shell as unknown as NimiShellElement,
            {
                onAbortAi: switchAbort,
                onClearRuntimeCache: switchClear,
            },
        );
        expect(switchAbort).not.toHaveBeenCalled();

        const scopeB = createMockScope();
        shell.publish(
            createSnapshot({
                identity: {
                    signal: new AbortController().signal,
                    status: 'signed-in',
                    user: { accountId: 'acct-b', displayName: 'Bob' },
                    viewKey: 'identity-2',
                },
                revoked: false,
                runtime: { scope: scopeB, status: 'connected' },
                view: { scope: scopeB, viewKey: 'view-b' },
            }),
            ['nimi:scope-change', 'nimi:state-change'],
        );
        expect(switchAbort).toHaveBeenCalledTimes(1);
        expect(switchAbort).toHaveBeenLastCalledWith('Nimi account switched');
        expect(switchClear).toHaveBeenCalledTimes(1);

        // True sign-out clears active Nimi session cleanly.
        shell.publish(
            createSnapshot({
                identity: { status: 'signed-out' },
                revoked: false,
                runtime: { reason: 'signed-out', status: 'disconnected' },
                view: null,
            }),
            ['nimi:scope-change', 'nimi:state-change'],
        );
        expect(switchAbort).toHaveBeenCalledTimes(2);
        expect(switchClear).toHaveBeenCalledTimes(2);

        // Signing back in as a different account (acct-c) after sign-out still triggers account-switch isolation.
        const scopeC = createMockScope();
        shell.publish(
            createSnapshot({
                identity: {
                    signal: new AbortController().signal,
                    status: 'signed-in',
                    user: { accountId: 'acct-c', displayName: 'Carol' },
                    viewKey: 'identity-3',
                },
                revoked: false,
                runtime: { scope: scopeC, status: 'connected' },
                view: { scope: scopeC, viewKey: 'view-c' },
            }),
            ['nimi:scope-change', 'nimi:state-change'],
        );
        expect(switchAbort).toHaveBeenCalledTimes(3);
        expect(switchClear).toHaveBeenCalledTimes(3);

        detachSwitch();
    });

    it('drops in-flight runtime studio load result when session is revoked before completion', async () => {
        let resolveRead!: (value: unknown) => void;
        const readJson = vi.fn(
            () =>
                new Promise((resolve) => {
                    resolveRead = resolve;
                }),
        );
        const scope = createMockScope({ readJson });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const loadPromise = loadStudioFromRuntime();
        await vi.waitFor(() => expect(readJson).toHaveBeenCalledTimes(1));

        // Simulate revocation aborting all active requests before readJson resolves.
        abortAllActiveAiRequests('Nimi authorization revoked');
        resolveRead({
            value: {
                curations: [
                    {
                        content: '# Stale Account A Secret',
                        createdAt: '2026-12-18T00:00:00.000Z',
                        id: 'acct-a-1',
                        mode: 'playlist',
                        prompt: 'secret',
                        title: 'Stale Account A',
                    },
                ],
                schemaVersion: 1,
                serverBookmarks: [],
                updatedAt: '2026-12-18T00:00:00.000Z',
            },
        });

        const result = await loadPromise;
        expect(result.status).toBe('error');
    });
});

describe('AI Music Curator streaming, cancel, and error handling', () => {
    it('returns connection-required cleanly without throwing when runtime is disconnected', async () => {
        const blocked: NimiRequireRuntimeResult = {
            ok: false,
            prompted: true,
            reason: 'disconnected',
            reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
            slotId: 'curator',
        };
        const requireRuntime = vi.fn(async () => blocked);
        setNimiRuntimeBridgeOverrides({ requireRuntime });

        const result = await streamMusicCurator({
            mode: 'playlist',
            prompt: 'Late-night jazz-hop',
        });

        expect(requireRuntime).toHaveBeenCalledWith({
            action: 'ai',
            feature: 'AI Music Curator',
            slotId: 'curator',
        });
        expect(result).toEqual({
            reason: 'disconnected',
            status: 'connection-required',
        });
    });

    it('streams text deltas and completes using the declared curator slot', async () => {
        const events: NimiLocalAppTextTurnEvent[] = [
            { itemIndex: 0, sequence: '1', text: '# Neon Drive\n', traceId: 'trace-1', type: 'delta' },
            {
                itemIndex: 0,
                sequence: '2',
                text: '1. Timecop1983 - On the Run',
                traceId: 'trace-1',
                type: 'delta',
            },
            {
                finishReason: 'stop',
                sequence: '3',
                traceId: 'trace-1',
                type: 'completed',
            },
        ];
        const streamTurn = vi.fn(async (_input: NimiLocalAppTextTurnInput) =>
            createMockSubscription(events),
        );
        const scope = createMockScope({ streamTurn });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const chunks: string[] = [];
        const result = await streamMusicCurator(
            {
                mode: 'playlist',
                nowPlaying: {
                    album: 'Night Drive',
                    artist: 'Timecop1983',
                    title: 'On the Run',
                },
                prompt: 'Night highway synthwave',
            },
            {
                onDelta: (delta) => chunks.push(delta),
            },
        );

        expect(streamTurn).toHaveBeenCalledTimes(1);
        const sentInput = streamTurn.mock.calls[0]?.[0];
        expect(sentInput?.selection).toEqual({ slotId: 'curator' });
        expect(sentInput?.messages[1]?.text).toContain('Currently playing in Feishin: "On the Run"');
        expect(chunks).toEqual(['# Neon Drive\n', '1. Timecop1983 - On the Run']);
        expect(result).toEqual({
            finishReason: 'stop',
            status: 'completed',
            text: '# Neon Drive\n1. Timecop1983 - On the Run',
            traceId: 'trace-1',
        });
    });

    it('cancels stream and calls stream.cancel() when caller aborts mid-stream', async () => {
        const cancelSpy = vi.fn();
        const events: NimiLocalAppTextTurnEvent[] = [
            { itemIndex: 0, sequence: '1', text: 'First chunk ', traceId: 'trace-2', type: 'delta' },
            { itemIndex: 0, sequence: '2', text: 'Second chunk', traceId: 'trace-2', type: 'delta' },
            { finishReason: 'stop', sequence: '3', traceId: 'trace-2', type: 'completed' },
        ];
        const subscription = createMockSubscription(events, {
            delayMs: 25,
            onCancel: cancelSpy,
        });
        const scope = createMockScope({
            streamTurn: vi.fn(async () => subscription),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const controller = new AbortController();
        const result = await streamMusicCurator(
            {
                mode: 'liner-notes',
                prompt: 'Explore Kind of Blue',
                signal: controller.signal,
            },
            {
                onDelta: () => controller.abort('user_cancelled'),
            },
        );

        expect(result.status).toBe('cancelled');
        expect(cancelSpy).toHaveBeenCalled();
    });

    it('surfaces structured error when model emits a failed turn event', async () => {
        const events: NimiLocalAppTextTurnEvent[] = [
            {
                actionHint: 'Select a valid text model in Nimi Center.',
                reasonCode: 'MODEL_UNAVAILABLE',
                sequence: '1',
                traceId: 'trace-err',
                type: 'failed',
            },
        ];
        const scope = createMockScope({
            streamTurn: vi.fn(async () => createMockSubscription(events)),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const result = await streamMusicCurator({
            mode: 'playlist',
            prompt: 'Ambient piano',
        });

        expect(result).toEqual({
            message: 'MODEL_UNAVAILABLE: Select a valid text model in Nimi Center.',
            partialText: '',
            reasonCode: 'MODEL_UNAVAILABLE',
            status: 'failed',
        });
    });

    it('builds mode-specific system prompts for liner-notes vs playlist', () => {
        const playlistMessages = buildCuratorMessages({ mode: 'playlist', prompt: 'Lo-fi beats' });
        const linerMessages = buildCuratorMessages({ mode: 'liner-notes', prompt: 'In Rainbows' });
        expect(playlistMessages[0].text).toContain('Feishin Music Curator');
        expect(linerMessages[0].text).toContain('Feishin Music Historian');
    });
});

describe('Optional AI Playlist Cover Art (artwork slot)', () => {
    function createArtworkSnapshot(
        image: Partial<NimiImageCapabilityProfile>,
    ): NimiAIConfigSnapshot {
        return {
            config: null,
            effectiveSelections: [
                {
                    capabilityContract: 'image.generate',
                    capabilityProfile: {
                        detail: {
                            image: {
                                supportedAspectRatios: [],
                                supportedBackgrounds: [],
                                supportedControlTypes: [],
                                supportedOutputFormats: ['png'],
                                supportedScales: [],
                                supportedSizes: [],
                                supportsNegativePrompt: true,
                                supportsSeed: true,
                                supportsStrength: false,
                                ...image,
                            },
                            oneofKind: 'image',
                        },
                        inputRoles: [],
                        silentIgnoreFields: [],
                        wireDialect: '',
                    },
                    reasons: [],
                    resource: null,
                    state: 'ready',
                },
            ],
            revision: 'rev-1',
        };
    }

    function createCompletedArtworkMocks() {
        const jobEvents: NimiLocalAppScenarioJobEvent[] = [
            {
                eventType: 'completed',
                job: {
                    artifacts: [
                        {
                            artifactId: 'art-123',
                            artifactRole: 'primary',
                            bytes: new Uint8Array(),
                            channels: 0,
                            durationMs: 0,
                            height: 1024,
                            mimeType: 'image/png',
                            sampleRateHz: 0,
                            sha256: 'sha256:abc',
                            sizeBytes: 4,
                            width: 1024,
                        },
                    ],
                    createdAt: null,
                    jobId: 'job-1',
                    progressCurrentStep: 1,
                    progressPercent: 100,
                    progressTotalSteps: 1,
                    reasonCode: '',
                    reasonDetail: '',
                    scenarioType: 'image-generate',
                    status: 'completed',
                    traceId: 'trace-img',
                    updatedAt: null,
                },
                sequence: '1',
                timestamp: null,
                traceId: 'trace-img',
            },
        ];

        const scenarioSubmit = vi.fn(async () => ({
            job: {
                artifacts: [],
                createdAt: null,
                jobId: 'job-1',
                progressCurrentStep: 0,
                progressPercent: 0,
                progressTotalSteps: 1,
                reasonCode: '',
                reasonDetail: '',
                scenarioType: 'image-generate',
                status: 'queued',
                traceId: 'trace-img',
                updatedAt: null,
            },
        }));
        const scenarioSubscribe = vi.fn(async () => createMockSubscription(jobEvents));
        const artifactsRead = vi.fn(async () => ({
            bytes: new Uint8Array([137, 80, 78, 71]),
            mimeType: 'image/png',
            sizeBytes: 4,
        }));

        return { artifactsRead, scenarioSubmit, scenarioSubscribe };
    }

    it('preserves aspectRatio "1:1" when supported by capabilityProfile while omitting unsupported quality/style', async () => {
        const { artifactsRead, scenarioSubmit, scenarioSubscribe } = createCompletedArtworkMocks();
        const aiConfigGet = vi.fn(async () =>
            createArtworkSnapshot({
                supportedAspectRatios: ['1:1', '16:9'],
                supportedSizes: ['1024x1024'],
            }),
        );

        const scope = createMockScope({
            aiConfigGet,
            artifactsRead,
            scenarioSubmit,
            scenarioSubscribe,
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const result = await generatePlaylistArtwork({ prompt: 'Neon Tokyo rain' });
        expect(aiConfigGet).toHaveBeenCalledWith({ slotId: 'artwork' });
        expect(scenarioSubmit).toHaveBeenCalledWith(
            expect.objectContaining({
                aspectRatio: '1:1',
                quality: '',
                size: '1024x1024',
                style: '',
                type: 'image-generate',
            }),
            { selection: { slotId: 'artwork' } },
        );
        expect(artifactsRead).toHaveBeenCalledWith('art-123');
        expect(result).toEqual({
            dataUrl: 'data:image/png;base64,iVBORw==',
            mimeType: 'image/png',
            status: 'completed',
        });
    });

    it('omits aspectRatio/quality/style for local SD profiles with supportedSizes and empty supportedAspectRatios', async () => {
        const { artifactsRead, scenarioSubmit, scenarioSubscribe } = createCompletedArtworkMocks();
        const aiConfigGet = vi.fn(async () =>
            createArtworkSnapshot({
                supportedAspectRatios: [],
                supportedSizes: ['512x512', '1024x1024'],
            }),
        );

        const scope = createMockScope({
            aiConfigGet,
            artifactsRead,
            scenarioSubmit,
            scenarioSubscribe,
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const result = await generatePlaylistArtwork({ prompt: 'Analog tape loop' });
        expect(scenarioSubmit).toHaveBeenCalledWith(
            expect.objectContaining({
                aspectRatio: '',
                quality: '',
                size: '1024x1024',
                style: '',
                type: 'image-generate',
            }),
            { selection: { slotId: 'artwork' } },
        );
        expect(result.status).toBe('completed');
    });

    it('falls back to closest square supported size or empty fields when profile is restricted or unavailable', async () => {
        const { artifactsRead, scenarioSubmit, scenarioSubscribe } = createCompletedArtworkMocks();
        const aiConfigGet = vi.fn(async () =>
            createArtworkSnapshot({
                supportedAspectRatios: [],
                supportedSizes: ['512x512', '768x768', '1024x768'],
                supportsNegativePrompt: false,
            }),
        );

        const restrictedScope = createMockScope({
            aiConfigGet,
            artifactsRead,
            scenarioSubmit,
            scenarioSubscribe,
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope: restrictedScope })),
        });

        await generatePlaylistArtwork({ prompt: 'Velvet midnight jazz' });
        expect(scenarioSubmit).toHaveBeenLastCalledWith(
            expect.objectContaining({
                aspectRatio: '',
                negativePrompt: '',
                quality: '',
                size: '768x768',
                style: '',
                type: 'image-generate',
            }),
            { selection: { slotId: 'artwork' } },
        );

        const unavailableScope = createMockScope({
            artifactsRead,
            scenarioSubmit,
            scenarioSubscribe,
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope: unavailableScope })),
        });

        await generatePlaylistArtwork({ prompt: 'Minimal dub techno' });
        expect(scenarioSubmit).toHaveBeenLastCalledWith(
            expect.objectContaining({
                aspectRatio: '',
                quality: '',
                size: '',
                style: '',
                type: 'image-generate',
            }),
            { selection: { slotId: 'artwork' } },
        );
    });
});

describe('Runtime managed storage (feishin/v1/studio.json)', () => {
    it('recognizes real Runtime BridgeError hyphenated not-found without status property', async () => {
        const bridgeNotFoundError = {
            code: 'not-found',
            message: 'not-found',
            name: 'BridgeError',
        };
        expect(isNotFoundError(bridgeNotFoundError)).toBe(true);
        expect(isNotFoundError({ status: 404 })).toBe(true);
        expect(isNotFoundError({ code: 'PERMISSION_DENIED', message: 'denied' })).toBe(false);

        const scope = createMockScope({
            readJson: vi.fn(async () => {
                throw bridgeNotFoundError;
            }),
        });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const loaded = await loadStudioFromRuntime();
        expect(loaded).toEqual({
            document: null,
            status: 'not-found',
        });
    });

    it('normalizes JSON payload strictly, strips oversized cover art, and omits secrets from server bookmarks', async () => {
        const writeJson = vi.fn(async (_path: string, value: unknown) => ({
            sizeBytes: JSON.stringify(value).length,
            value,
        }));
        const scope = createMockScope({ writeJson });
        setNimiRuntimeBridgeOverrides({
            requireRuntime: vi.fn(async () => ({ ok: true as const, scope })),
        });

        const bookmarks = sanitizeServerBookmarks([
            {
                credential: 'SECRET_TOKEN',
                id: 'srv-1',
                name: 'Navidrome Home',
                ndCredential: 'ND_JWT_SECRET',
                password: 'raw-password',
                type: 'navidrome',
                url: 'https://music.example.com',
                username: 'alice',
            } as never,
        ]);

        expect(bookmarks).toEqual([
            {
                id: 'srv-1',
                name: 'Navidrome Home',
                type: 'navidrome',
                url: 'https://music.example.com',
            },
        ]);

        const oversizedCover = `data:image/png;base64,${'A'.repeat(20000)}`;
        const curations: StudioCurationItem[] = [
            {
                content: '# Rainy Focus\n1. Tycho - Awake',
                coverArtDataUrl: oversizedCover,
                createdAt: '2026-12-18T08:00:00.000Z',
                id: 'cur-1',
                mode: 'playlist',
                prompt: 'Rainy focus',
                title: 'Rainy Focus',
            },
        ];

        const saved = await saveStudioToRuntime(curations, bookmarks);
        expect(saved.status).toBe('saved');
        expect(writeJson).toHaveBeenCalledTimes(1);
        expect(writeJson.mock.calls[0][0]).toBe(STUDIO_STORAGE_PATH);

        const writtenPayload = writeJson.mock.calls[0][1] as Record<string, unknown>;
        const writtenCurations = writtenPayload.curations as Array<Record<string, unknown>>;
        expect('coverArtDataUrl' in writtenCurations[0]).toBe(false);
        expect(JSON.stringify(writtenPayload)).not.toContain('SECRET_TOKEN');
        expect(JSON.stringify(writtenPayload)).not.toContain('ND_JWT_SECRET');
    });

    it('merges remote curations without losing local drafts or local cover art', () => {
        const local: StudioCurationItem[] = [
            {
                content: '# Local Draft',
                coverArtDataUrl: 'data:image/png;base64,LOCAL',
                createdAt: '2026-12-18T09:00:00.000Z',
                id: 'c-1',
                mode: 'playlist',
                prompt: 'draft',
                title: 'Local Draft',
            },
            {
                content: '# Unsynced Local',
                createdAt: '2026-12-18T08:30:00.000Z',
                id: 'c-local-only',
                mode: 'liner-notes',
                prompt: 'notes',
                title: 'Unsynced Local',
            },
        ];
        const remote: StudioCurationItem[] = [
            {
                content: '# Local Draft',
                createdAt: '2026-12-18T09:00:00.000Z',
                id: 'c-1',
                mode: 'playlist',
                prompt: 'draft',
                title: 'Local Draft',
            },
            {
                content: '# Remote Only',
                createdAt: '2026-12-18T07:00:00.000Z',
                id: 'c-remote',
                mode: 'playlist',
                prompt: 'remote',
                title: 'Remote Only',
            },
        ];

        const merged = mergeStudioCurations(local, remote);
        expect(merged.map((m) => m.id)).toEqual(['c-1', 'c-local-only', 'c-remote']);
        expect(merged[0].coverArtDataUrl).toBe('data:image/png;base64,LOCAL');
        expect(extractTitleFromCuratorOutput('# Deep Sea Echoes\n1. Track', 'fallback')).toBe(
            'Deep Sea Echoes',
        );
        expect(
            normalizeStudioPayloadForJson({
                curations: local,
                schemaVersion: 1,
                serverBookmarks: [],
                updatedAt: '2026-12-18T09:00:00.000Z',
            }),
        ).toBeTruthy();
    });
});

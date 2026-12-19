import type { NimiRequireRuntimeReason } from '@nimiplatform/app-shell';
import type { NimiAIConfigSnapshot, NimiImageCapabilityProfile } from '@nimiplatform/sdk/ai';
import type {
    NimiLocalAppImageGenerateSpec,
    NimiLocalAppScenarioArtifact,
    NimiLocalAppScenarioJob,
    NimiLocalAppTextMessage,
    NimiLocalAppTextTurnEvent,
} from '@nimiplatform/sdk/app';

import {
    guardNimiRuntime,
    isConnectionRequired,
    registerActiveAiAbortController,
} from './runtime-bridge';

export type CuratorMode = 'liner-notes' | 'playlist';

export interface NowPlayingContext {
    readonly album?: string;
    readonly artist?: string;
    readonly genre?: string;
    readonly title: string;
    readonly year?: number | string;
}

export interface StreamCuratorRequest {
    readonly mode: CuratorMode;
    readonly nowPlaying?: NowPlayingContext | null;
    readonly prompt: string;
    readonly signal?: AbortSignal;
}

export interface StreamCuratorCallbacks {
    readonly onDelta?: (delta: string, fullText: string) => void;
}

export type StreamCuratorResult =
    | {
          readonly finishReason: 'content-filter' | 'length' | 'stop' | 'tool-calls';
          readonly status: 'completed';
          readonly text: string;
          readonly traceId?: string;
      }
    | {
          readonly message: string;
          readonly partialText: string;
          readonly reasonCode?: string;
          readonly status: 'failed';
      }
    | {
          readonly partialText: string;
          readonly status: 'cancelled';
      }
    | {
          readonly reason: NimiRequireRuntimeReason;
          readonly status: 'connection-required';
      };

export interface GenerateArtworkRequest {
    readonly prompt: string;
    readonly signal?: AbortSignal;
}

export type GenerateArtworkResult =
    | {
          readonly dataUrl: string;
          readonly mimeType: string;
          readonly status: 'completed';
      }
    | {
          readonly message: string;
          readonly reasonCode?: string;
          readonly status: 'failed';
      }
    | {
          readonly status: 'cancelled';
      }
    | {
          readonly reason: NimiRequireRuntimeReason;
          readonly status: 'connection-required';
      };

const PLAYLIST_SYSTEM_PROMPT = [
    'You are Feishin Music Curator, an expert music archivist and DJ for self-hosted Navidrome, Jellyfin, and OpenSubsonic libraries.',
    'Respond in the same language as the user prompt.',
    'Produce a cohesive, playable curation with:',
    '1. A memorable playlist title on the first line (prefixed with "# ").',
    '2. A concise 2-sentence vibe & sonic arc overview.',
    '3. 8-12 numbered tracks: "Artist - Track Title (Album / Year, ~BPM) - 1-sentence rationale".',
    '4. A short "Library Search Keywords" line with 4-6 genres/artists/moods the listener can search directly in Feishin.',
].join('\n');

const LINER_NOTES_SYSTEM_PROMPT = [
    'You are Feishin Music Historian, writing concise, insightful album liner notes and song stories for a discerning listener.',
    'Respond in the same language as the user prompt.',
    'Structure the notes with:',
    '1. A clear heading on the first line (prefixed with "# ").',
    '2. Context & sonic character (production, era, instrumentation).',
    '3. Lyrical themes & listening highlights.',
    '4. 3-5 "Listen Next" companion albums or tracks.',
].join('\n');

export function buildCuratorMessages(request: StreamCuratorRequest): NimiLocalAppTextMessage[] {
    const trimmedPrompt = request.prompt.trim();
    const systemPrompt =
        request.mode === 'liner-notes' ? LINER_NOTES_SYSTEM_PROMPT : PLAYLIST_SYSTEM_PROMPT;

    const contextParts: string[] = [];
    if (request.nowPlaying?.title) {
        const meta = [
            request.nowPlaying.artist ? `Artist: ${request.nowPlaying.artist}` : null,
            request.nowPlaying.album ? `Album: ${request.nowPlaying.album}` : null,
            request.nowPlaying.year ? `Year: ${request.nowPlaying.year}` : null,
            request.nowPlaying.genre ? `Genre: ${request.nowPlaying.genre}` : null,
        ]
            .filter(Boolean)
            .join(' | ');
        contextParts.push(
            `Currently playing in Feishin: "${request.nowPlaying.title}"${meta ? ` (${meta})` : ''}.`,
        );
    }
    contextParts.push(trimmedPrompt);

    return [
        { role: 'system', text: systemPrompt },
        { role: 'user', text: contextParts.join('\n\n') },
    ];
}

export async function streamMusicCurator(
    request: StreamCuratorRequest,
    callbacks: StreamCuratorCallbacks = {},
): Promise<StreamCuratorResult> {
    if (!request.prompt.trim()) {
        return {
            message: 'Enter a mood, activity, song, or album to curate.',
            partialText: '',
            reasonCode: 'INVALID_INPUT',
            status: 'failed',
        };
    }

    const guard = await guardNimiRuntime({
        action: 'ai',
        feature:
            request.mode === 'liner-notes'
                ? 'Album Liner Notes'
                : 'AI Music Curator',
        slotId: 'curator',
    });

    if (!guard.ok) {
        if (isConnectionRequired(guard)) {
            return {
                reason: guard.reason,
                status: 'connection-required',
            };
        }
        return {
            message: `Runtime unavailable (${guard.reason}).`,
            partialText: '',
            reasonCode: guard.reason,
            status: 'failed',
        };
    }

    const { scope } = guard;
    if (request.signal?.aborted || scope.signal.aborted) {
        return { partialText: '', status: 'cancelled' };
    }

    const internalController = new AbortController();
    const unregisterController = registerActiveAiAbortController(internalController);

    let cancelled = false;
    let cancelStream: (() => Promise<void>) | null = null;
    const triggerCancel = () => {
        if (cancelled) return;
        cancelled = true;
        if (!internalController.signal.aborted) {
            internalController.abort('cancelled');
        }
        void cancelStream?.().catch(() => undefined);
    };

    const onCallerAbort = () => triggerCancel();
    const onScopeAbort = () => triggerCancel();
    const onInternalAbort = () => triggerCancel();

    request.signal?.addEventListener('abort', onCallerAbort, { once: true });
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    internalController.signal.addEventListener('abort', onInternalAbort, { once: true });

    let fullText = '';

    try {
        const stream = await scope.client.ai.text.streamTurn({
            messages: buildCuratorMessages(request),
            selection: { slotId: 'curator' },
            temperature: request.mode === 'liner-notes' ? 0.65 : 0.8,
        });
        cancelStream = () => stream.cancel();

        if (cancelled) {
            await stream.cancel().catch(() => undefined);
            return { partialText: fullText, status: 'cancelled' };
        }

        let completedEvent: Extract<NimiLocalAppTextTurnEvent, { type: 'completed' }> | null = null;

        for await (const event of stream) {
            if (cancelled) {
                await stream.cancel().catch(() => undefined);
                return { partialText: fullText, status: 'cancelled' };
            }

            if (event.type === 'delta') {
                fullText += event.text;
                callbacks.onDelta?.(event.text, fullText);
            } else if (event.type === 'completed') {
                completedEvent = event;
                break;
            } else if (event.type === 'failed') {
                const detail = event.actionHint
                    ? `${event.reasonCode}: ${event.actionHint}`
                    : `Generation failed (${event.reasonCode})`;
                return {
                    message: detail,
                    partialText: fullText,
                    reasonCode: event.reasonCode,
                    status: 'failed',
                };
            }
        }

        if (cancelled) {
            return { partialText: fullText, status: 'cancelled' };
        }

        if (!completedEvent && !fullText) {
            return {
                message: 'The model stream ended before returning any output.',
                partialText: fullText,
                reasonCode: 'STREAM_INCOMPLETE',
                status: 'failed',
            };
        }

        return {
            finishReason: completedEvent?.finishReason ?? 'stop',
            status: 'completed',
            text: fullText,
            traceId: completedEvent?.traceId,
        };
    } catch (error) {
        if (cancelled) {
            return { partialText: fullText, status: 'cancelled' };
        }
        const message = error instanceof Error ? error.message : String(error);
        const reasonCode =
            error && typeof error === 'object' && 'reasonCode' in error && typeof error.reasonCode === 'string'
                ? error.reasonCode
                : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
                  ? error.code
                  : undefined;
        return {
            message,
            partialText: fullText,
            reasonCode,
            status: 'failed',
        };
    } finally {
        unregisterController();
        request.signal?.removeEventListener('abort', onCallerAbort);
        scope.signal.removeEventListener('abort', onScopeAbort);
        internalController.signal.removeEventListener('abort', onInternalAbort);
    }
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        const slice = bytes.subarray(offset, offset + chunkSize);
        binary += String.fromCharCode(...slice);
    }
    if (typeof btoa === 'function') {
        return btoa(binary);
    }
    return Buffer.from(bytes).toString('base64');
}

function buildArtworkGenerateSpec(
    trimmedPrompt: string,
    imageProfile: NimiImageCapabilityProfile | null,
): NimiLocalAppImageGenerateSpec {
    const aspectRatio = imageProfile?.supportedAspectRatios.includes('1:1') ? '1:1' : '';
    const size = selectSquareArtworkSize(imageProfile?.supportedSizes);
    const negativePrompt =
        imageProfile?.supportsNegativePrompt === false
            ? ''
            : 'watermark, signature, blurry, low resolution, distorted text';
    const outputFormat: NimiLocalAppImageGenerateSpec['outputFormat'] =
        imageProfile &&
        imageProfile.supportedOutputFormats.length > 0 &&
        !imageProfile.supportedOutputFormats.includes('png')
            ? ''
            : 'png';

    return {
        aspectRatio,
        n: 1,
        negativePrompt,
        outputFormat,
        prompt: `Square vinyl album cover artwork, clean editorial design, no typography, ${trimmedPrompt}`,
        quality: '',
        size,
        style: '',
        type: 'image-generate',
    };
}

function resolveArtworkImageProfile(
    snapshot: NimiAIConfigSnapshot | null | undefined,
): NimiImageCapabilityProfile | null {
    const selection =
        snapshot?.effectiveSelections?.find(
            (item) => item.capabilityContract === 'image.generate',
        ) ?? snapshot?.effectiveSelections?.[0];
    if (!selection) {
        return null;
    }
    const profile =
        selection.capabilityProfile ??
        (selection.resource?.oneofKind === 'local'
            ? selection.resource.local.capabilityProfile
            : selection.resource?.oneofKind === 'cloud'
              ? selection.resource.cloud.target.capabilityProfile
              : selection.resource?.oneofKind === 'external'
                ? selection.resource.external.target.capabilityProfile
                : undefined);
    return profile?.detail?.oneofKind === 'image' ? profile.detail.image : null;
}

function selectPrimaryArtifact(
    artifacts: readonly NimiLocalAppScenarioArtifact[],
): NimiLocalAppScenarioArtifact | null {
    if (artifacts.length === 0) return null;
    return artifacts.find((item) => item.artifactRole === 'primary') ?? artifacts[0] ?? null;
}

function selectSquareArtworkSize(supportedSizes: readonly string[] | undefined): string {
    if (!supportedSizes || supportedSizes.length === 0) {
        return '';
    }
    if (supportedSizes.includes('1024x1024')) {
        return '1024x1024';
    }
    let bestSquare: null | string = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const candidate of supportedSizes) {
        const match = /^(\d+)x(\d+)$/iu.exec(candidate.trim());
        if (!match) {
            continue;
        }
        const width = Number(match[1]);
        const height = Number(match[2]);
        if (width > 0 && width === height) {
            const diff = Math.abs(width - 1024);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestSquare = candidate;
            }
        }
    }
    return bestSquare ?? supportedSizes[0] ?? '';
}

export async function generatePlaylistArtwork(
    request: GenerateArtworkRequest,
): Promise<GenerateArtworkResult> {
    const trimmedPrompt = request.prompt.trim();
    if (!trimmedPrompt) {
        return {
            message: 'Enter a visual theme or playlist mood to generate cover art.',
            reasonCode: 'INVALID_INPUT',
            status: 'failed',
        };
    }

    const guard = await guardNimiRuntime({
        action: 'ai',
        feature: 'Playlist Cover Art',
        slotId: 'artwork',
    });

    if (!guard.ok) {
        if (isConnectionRequired(guard)) {
            return {
                reason: guard.reason,
                status: 'connection-required',
            };
        }
        return {
            message: `Runtime unavailable (${guard.reason}).`,
            reasonCode: guard.reason,
            status: 'failed',
        };
    }

    const { scope } = guard;
    if (request.signal?.aborted || scope.signal.aborted) {
        return { status: 'cancelled' };
    }

    const internalController = new AbortController();
    const unregisterController = registerActiveAiAbortController(internalController);

    let cancelled = false;
    let activeJobId: string | null = null;
    let cancelSub: (() => Promise<void>) | null = null;

    const triggerCancel = () => {
        if (cancelled) return;
        cancelled = true;
        if (!internalController.signal.aborted) {
            internalController.abort('cancelled');
        }
        void cancelSub?.().catch(() => undefined);
        if (activeJobId) {
            void scope.client.ai.scenarioJobs.cancel(activeJobId, 'user_cancelled').catch(() => undefined);
        }
    };

    const onCallerAbort = () => triggerCancel();
    const onScopeAbort = () => triggerCancel();
    const onInternalAbort = () => triggerCancel();

    request.signal?.addEventListener('abort', onCallerAbort, { once: true });
    scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    internalController.signal.addEventListener('abort', onInternalAbort, { once: true });

    try {
        let imageProfile: NimiImageCapabilityProfile | null = null;
        if (typeof scope.client.aiConfig?.get === 'function') {
            try {
                const snapshot = await scope.client.aiConfig.get({ slotId: 'artwork' });
                imageProfile = resolveArtworkImageProfile(snapshot);
            } catch {
                // Best-effort profile lookup; fall back to conservative empty optional fields.
            }
        }

        if (cancelled) {
            return { status: 'cancelled' };
        }

        const spec = buildArtworkGenerateSpec(trimmedPrompt, imageProfile);

        const submitResult = await scope.client.ai.scenarioJobs.submit(spec, {
            selection: { slotId: 'artwork' },
        });
        let job: NimiLocalAppScenarioJob = submitResult.job;
        activeJobId = job.jobId;

        if (cancelled) {
            await scope.client.ai.scenarioJobs.cancel(job.jobId, 'user_cancelled').catch(() => undefined);
            return { status: 'cancelled' };
        }

        if (job.status === 'submitted' || job.status === 'queued' || job.status === 'running') {
            const subscription = await scope.client.ai.scenarioJobs.subscribe(job.jobId);
            cancelSub = () => subscription.cancel();

            for await (const event of subscription) {
                if (cancelled) {
                    await subscription.cancel().catch(() => undefined);
                    return { status: 'cancelled' };
                }
                job = event.job;
                if (
                    job.status === 'completed' ||
                    job.status === 'failed' ||
                    job.status === 'canceled' ||
                    job.status === 'timeout'
                ) {
                    break;
                }
            }

            if (
                !cancelled &&
                (job.status === 'submitted' || job.status === 'queued' || job.status === 'running')
            ) {
                const polled = await scope.client.ai.scenarioJobs.get(job.jobId);
                job = polled.job;
            }
        }

        if (cancelled || job.status === 'canceled') {
            return { status: 'cancelled' };
        }

        if (job.status !== 'completed') {
            return {
                message:
                    job.reasonDetail ||
                    `Cover art generation ${job.status}${job.reasonCode ? ` (${job.reasonCode})` : ''}.`,
                reasonCode: job.reasonCode || job.status,
                status: 'failed',
            };
        }

        const primaryArtifact = selectPrimaryArtifact(job.artifacts);
        if (!primaryArtifact) {
            return {
                message: 'Image generation completed without returning an image artifact.',
                reasonCode: 'EMPTY_ARTIFACT',
                status: 'failed',
            };
        }

        let bytes = primaryArtifact.bytes;
        let mimeType = primaryArtifact.mimeType || 'image/png';
        if ((!bytes || bytes.byteLength === 0) && primaryArtifact.artifactId) {
            const readResult = await scope.client.ai.artifacts.read(primaryArtifact.artifactId);
            bytes = readResult.bytes;
            mimeType = readResult.mimeType || mimeType;
        }

        if (!bytes || bytes.byteLength === 0) {
            return {
                message: 'Generated cover art artifact contained no image data.',
                reasonCode: 'EMPTY_ARTIFACT',
                status: 'failed',
            };
        }

        const dataUrl = `data:${mimeType};base64,${bytesToBase64(bytes)}`;
        return {
            dataUrl,
            mimeType,
            status: 'completed',
        };
    } catch (error) {
        if (cancelled) {
            return { status: 'cancelled' };
        }
        const message = error instanceof Error ? error.message : String(error);
        const reasonCode =
            error && typeof error === 'object' && 'reasonCode' in error && typeof error.reasonCode === 'string'
                ? error.reasonCode
                : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
                  ? error.code
                  : undefined;
        return {
            message,
            reasonCode,
            status: 'failed',
        };
    } finally {
        unregisterController();
        request.signal?.removeEventListener('abort', onCallerAbort);
        scope.signal.removeEventListener('abort', onScopeAbort);
        internalController.signal.removeEventListener('abort', onInternalAbort);
    }
}

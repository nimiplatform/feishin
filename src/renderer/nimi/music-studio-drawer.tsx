import { nanoid } from 'nanoid/non-secure';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
    type CuratorMode,
    generatePlaylistArtwork,
    type NowPlayingContext,
    streamMusicCurator,
} from './ai-client';
import styles from './music-studio-drawer.module.css';
import {
    checkLocalNavidromeViaNimi,
    type NavidromeIntegrationServerInfo,
    type NavidromeIntegrationSongItem,
    savePlaylistToNavidromeViaNimi,
    searchLocalNavidromeViaNimi,
} from './navidrome-integration';
import {
    extractTitleFromCuratorOutput,
    loadStudioFromRuntime,
    sanitizeServerBookmarks,
    saveStudioToRuntime,
} from './studio-storage';
import { useNimiMusicStudioStore } from './studio-store';

import { usePlayerSong, useServerList } from '/@/renderer/store';
import { ActionIcon } from '/@/shared/components/action-icon/action-icon';
import { Button } from '/@/shared/components/button/button';
import { Divider } from '/@/shared/components/divider/divider';
import { Drawer } from '/@/shared/components/drawer/drawer';
import { Group } from '/@/shared/components/group/group';
import { Icon } from '/@/shared/components/icon/icon';
import { ScrollArea } from '/@/shared/components/scroll-area/scroll-area';
import { SegmentedControl } from '/@/shared/components/segmented-control/segmented-control';
import { Stack } from '/@/shared/components/stack/stack';
import { Tabs } from '/@/shared/components/tabs/tabs';
import { TextInput } from '/@/shared/components/text-input/text-input';
import { Text } from '/@/shared/components/text/text';
import { Textarea } from '/@/shared/components/textarea/textarea';
import { toast } from '/@/shared/components/toast/toast';

const PLAYLIST_PRESETS = [
    {
        label: 'Late-Night Synth Drive',
        prompt: 'Late-night neon highway drive: atmospheric synthwave, dream pop, and analog basslines (95-115 BPM).',
    },
    {
        label: 'Deep Focus Coding',
        prompt: 'Zero-distraction deep focus session: warm ambient electronics, neoclassical piano, and downtempo instrumentals.',
    },
    {
        label: 'Sunday Vinyl Coffee',
        prompt: 'Slow Sunday morning coffee: acoustic indie folk, soul-jazz, and mellow bossa nova records.',
    },
    {
        label: 'High-Energy Run',
        prompt: 'High-cadence evening run: driving post-punk, French house, and crisp breakbeats (128-145 BPM).',
    },
] as const;

const LINER_NOTES_PRESETS = [
    {
        label: 'Album Production Story',
        prompt: 'Write concise liner notes exploring the studio production, instrumentation, and enduring influence of Miles Davis - Kind of Blue.',
    },
    {
        label: 'Genre Deep Dive',
        prompt: 'Explain the musical lineage of 1990s Japanese Shibuya-kei and suggest essential records to build a library shelf.',
    },
] as const;

export const NimiMusicStudioDrawer = () => {
    const opened = useNimiMusicStudioStore((state) => state.opened);
    const close = useNimiMusicStudioStore((state) => state.close);
    const curations = useNimiMusicStudioStore((state) => state.curations);
    const saveCuration = useNimiMusicStudioStore((state) => state.saveCuration);
    const deleteCuration = useNimiMusicStudioStore((state) => state.deleteCuration);
    const mergeRemoteStudio = useNimiMusicStudioStore((state) => state.mergeRemoteStudio);
    const setLastRuntimeSyncAt = useNimiMusicStudioStore((state) => state.setLastRuntimeSyncAt);
    const runtimeServerBookmarks = useNimiMusicStudioStore((state) => state.runtimeServerBookmarks);
    const runtimeSessionEpoch = useNimiMusicStudioStore((state) => state.runtimeSessionEpoch);

    const currentSong = usePlayerSong();
    const serverList = useServerList();

    const [activeTab, setActiveTab] = useState<null | string>('curator');
    const [mode, setMode] = useState<CuratorMode>('playlist');
    const [prompt, setPrompt] = useState('');
    const [output, setOutput] = useState('');
    const [isStreaming, setIsStreaming] = useState(false);
    const [errorMessage, setErrorMessage] = useState<null | string>(null);

    const [artworkPrompt, setArtworkPrompt] = useState('');
    const [artworkUrl, setArtworkUrl] = useState<null | string>(null);
    const [isGeneratingArtwork, setIsGeneratingArtwork] = useState(false);
    const [artworkError, setArtworkError] = useState<null | string>(null);

    const [isCheckingNavidrome, setIsCheckingNavidrome] = useState(false);
    const [navidromeInfo, setNavidromeInfo] = useState<NavidromeIntegrationServerInfo | null>(null);
    const [navidromeTargetRef, setNavidromeTargetRef] = useState<null | string>(null);
    const [navidromeAuthNotice, setNavidromeAuthNotice] = useState(false);
    const [navidromeStatusError, setNavidromeStatusError] = useState<null | string>(null);
    const [navidromeSearchQuery, setNavidromeSearchQuery] = useState('');
    const [isSearchingNavidrome, setIsSearchingNavidrome] = useState(false);
    const [navidromeSearchTargetRef, setNavidromeSearchTargetRef] = useState<null | string>(null);
    const [navidromeSearchResults, setNavidromeSearchResults] = useState<
        readonly NavidromeIntegrationSongItem[]
    >([]);
    const [selectedNavidromeSongIds, setSelectedNavidromeSongIds] = useState<string[]>([]);
    const [integrationPlaylistName, setIntegrationPlaylistName] = useState('');
    const [isSavingIntegrationPlaylist, setIsSavingIntegrationPlaylist] = useState(false);
    const [lastCreatedIntegrationPlaylist, setLastCreatedIntegrationPlaylist] = useState<
        null | string
    >(null);

    const [isSyncingSave, setIsSyncingSave] = useState(false);
    const [isSyncingLoad, setIsSyncingLoad] = useState(false);

    const curatorAbortRef = useRef<AbortController | null>(null);
    const artworkAbortRef = useRef<AbortController | null>(null);
    const runtimeSessionEpochRef = useRef(runtimeSessionEpoch);
    const previousEpochRef = useRef(runtimeSessionEpoch);
    runtimeSessionEpochRef.current = runtimeSessionEpoch;

    useEffect(() => {
        if (previousEpochRef.current === runtimeSessionEpoch) {
            return;
        }
        previousEpochRef.current = runtimeSessionEpoch;

        // Clear Nimi AI & cross-app integration session state on revocation, true sign-out,
        // or account/view switch without touching Feishin's music server or saved local curations.
        curatorAbortRef.current?.abort('session_reset');
        curatorAbortRef.current = null;
        artworkAbortRef.current?.abort('session_reset');
        artworkAbortRef.current = null;

        setOutput('');
        setIsStreaming(false);
        setErrorMessage(null);
        setArtworkUrl(null);
        setIsGeneratingArtwork(false);
        setArtworkError(null);
        setIsCheckingNavidrome(false);
        setNavidromeInfo(null);
        setNavidromeTargetRef(null);
        setNavidromeAuthNotice(false);
        setNavidromeStatusError(null);
        setIsSearchingNavidrome(false);
        setNavidromeSearchTargetRef(null);
        setNavidromeSearchResults([]);
        setSelectedNavidromeSongIds([]);
        setIsSavingIntegrationPlaylist(false);
        setLastCreatedIntegrationPlaylist(null);
        setIsSyncingSave(false);
        setIsSyncingLoad(false);
    }, [runtimeSessionEpoch]);

    useEffect(() => {
        return () => {
            curatorAbortRef.current?.abort('unmounted');
            artworkAbortRef.current?.abort('unmounted');
        };
    }, []);

    const nowPlayingContext: NowPlayingContext | null = useMemo(() => {
        if (!currentSong?.name) {
            return null;
        }
        return {
            album: currentSong.album ?? undefined,
            artist: currentSong.artistName || undefined,
            genre: currentSong.genres?.[0]?.name || undefined,
            title: currentSong.name,
            year: currentSong.releaseYear ?? undefined,
        };
    }, [currentSong]);

    const handleUseNowPlaying = useCallback(() => {
        if (!nowPlayingContext) {
            return;
        }
        const artistPart = nowPlayingContext.artist ? ` by ${nowPlayingContext.artist}` : '';
        const albumPart = nowPlayingContext.album ? ` from "${nowPlayingContext.album}"` : '';
        if (mode === 'liner-notes') {
            setPrompt(
                `Write album liner notes and musical background for "${nowPlayingContext.title}"${artistPart}${albumPart}, plus companion listening picks.`,
            );
        } else {
            setPrompt(
                `Build a 10-track playlist inspired by "${nowPlayingContext.title}"${artistPart}${albumPart}, matching its mood and sonic texture.`,
            );
        }
    }, [mode, nowPlayingContext]);

    const handleGenerateCurator = useCallback(async () => {
        const trimmed = prompt.trim();
        if (!trimmed || isStreaming) {
            return;
        }

        const startEpoch = runtimeSessionEpochRef.current;
        curatorAbortRef.current?.abort('superseded');
        const controller = new AbortController();
        curatorAbortRef.current = controller;

        setIsStreaming(true);
        setErrorMessage(null);
        setOutput('');

        const result = await streamMusicCurator(
            {
                mode,
                nowPlaying: nowPlayingContext,
                prompt: trimmed,
                signal: controller.signal,
            },
            {
                onDelta: (_delta, fullText) => {
                    if (runtimeSessionEpochRef.current !== startEpoch) {
                        return;
                    }
                    setOutput(fullText);
                },
            },
        );

        if (curatorAbortRef.current === controller) {
            curatorAbortRef.current = null;
        }
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsStreaming(false);

        if (result.status === 'completed') {
            setOutput(result.text);
            if (mode === 'playlist') {
                setIntegrationPlaylistName(extractTitleFromCuratorOutput(result.text, trimmed));
            }
        } else if (result.status === 'failed') {
            setErrorMessage(result.message);
        }
        // On 'connection-required', <nimi-shell> opens contextual Nimi Center; no duplicate error toast.
    }, [isStreaming, mode, nowPlayingContext, prompt]);

    const handleCancelCurator = useCallback(() => {
        curatorAbortRef.current?.abort('user_cancelled');
    }, []);

    const handleGenerateArtwork = useCallback(async () => {
        if (isGeneratingArtwork) {
            return;
        }
        const derivedPrompt =
            artworkPrompt.trim() ||
            (output ? extractTitleFromCuratorOutput(output, prompt) : prompt.trim());
        if (!derivedPrompt) {
            setArtworkError('Describe a cover art theme or enter a playlist prompt first.');
            return;
        }

        const startEpoch = runtimeSessionEpochRef.current;
        artworkAbortRef.current?.abort('superseded');
        const controller = new AbortController();
        artworkAbortRef.current = controller;

        setIsGeneratingArtwork(true);
        setArtworkError(null);

        const result = await generatePlaylistArtwork({
            prompt: derivedPrompt,
            signal: controller.signal,
        });

        if (artworkAbortRef.current === controller) {
            artworkAbortRef.current = null;
        }
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsGeneratingArtwork(false);

        if (result.status === 'completed') {
            setArtworkUrl(result.dataUrl);
        } else if (result.status === 'failed') {
            setArtworkError(result.message);
        }
    }, [artworkPrompt, isGeneratingArtwork, output, prompt]);

    const handleSaveCuration = useCallback(() => {
        const trimmedOutput = output.trim();
        if (!trimmedOutput) {
            return;
        }

        const title = extractTitleFromCuratorOutput(trimmedOutput, prompt);
        saveCuration({
            content: trimmedOutput,
            ...(artworkUrl ? { coverArtDataUrl: artworkUrl } : {}),
            createdAt: new Date().toISOString(),
            id: nanoid(),
            mode,
            prompt: prompt.trim(),
            title,
        });
        toast.success({
            message: `"${title}" saved to Music Studio.`,
        });
    }, [artworkUrl, mode, output, prompt, saveCuration]);

    const handleCopyText = useCallback(
        async (text: string, successLabel = 'Copied to clipboard.') => {
            try {
                await navigator.clipboard.writeText(text);
                toast.success({ message: successLabel });
            } catch {
                toast.error({ message: 'Clipboard copy is unavailable.' });
            }
        },
        [],
    );

    const handleCheckLocalNavidrome = useCallback(async () => {
        if (isCheckingNavidrome) {
            return;
        }
        const startEpoch = runtimeSessionEpochRef.current;
        setIsCheckingNavidrome(true);
        setNavidromeStatusError(null);

        const result = await checkLocalNavidromeViaNimi();
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsCheckingNavidrome(false);

        if (result.status === 'ready') {
            if (navidromeSearchTargetRef && navidromeSearchTargetRef !== result.targetRef) {
                setNavidromeSearchResults([]);
                setSelectedNavidromeSongIds([]);
                setNavidromeSearchTargetRef(null);
            }
            setNavidromeInfo(result.serverInfo);
            setNavidromeTargetRef(result.targetRef);
            setNavidromeAuthNotice(result.playlistAuthRequired);
        } else if (result.status === 'unavailable' || result.status === 'error') {
            setNavidromeStatusError(result.message);
        }
    }, [isCheckingNavidrome, navidromeSearchTargetRef]);

    const handleSearchLocalNavidrome = useCallback(async () => {
        if (isSearchingNavidrome) {
            return;
        }
        const startEpoch = runtimeSessionEpochRef.current;
        setIsSearchingNavidrome(true);
        setNavidromeStatusError(null);

        const result = await searchLocalNavidromeViaNimi(navidromeSearchQuery, {
            preferredTargetRef: navidromeTargetRef,
        });
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsSearchingNavidrome(false);

        if (result.status === 'completed') {
            setNavidromeSearchTargetRef(result.targetRef);
            setNavidromeSearchResults(result.songs);
            setSelectedNavidromeSongIds(result.songs.slice(0, 10).map((song) => song.id));
        } else if (result.status === 'unavailable' || result.status === 'error') {
            setNavidromeStatusError(result.message);
        }
    }, [isSearchingNavidrome, navidromeSearchQuery, navidromeTargetRef]);

    const handleToggleNavidromeSong = useCallback((songId: string) => {
        setSelectedNavidromeSongIds((prev) =>
            prev.includes(songId) ? prev.filter((id) => id !== songId) : [...prev, songId],
        );
    }, []);

    const handleSavePlaylistViaNimiIntegration = useCallback(async () => {
        if (isSavingIntegrationPlaylist) {
            return;
        }
        const effectiveName =
            integrationPlaylistName.trim() ||
            (output.trim() ? extractTitleFromCuratorOutput(output, prompt) : 'AI Studio Mix');

        const startEpoch = runtimeSessionEpochRef.current;
        setIsSavingIntegrationPlaylist(true);
        setNavidromeStatusError(null);
        setLastCreatedIntegrationPlaylist(null);

        const boundTargetRef =
            selectedNavidromeSongIds.length > 0
                ? navidromeSearchTargetRef
                : (navidromeSearchTargetRef ?? navidromeTargetRef);

        const result = await savePlaylistToNavidromeViaNimi(
            {
                curatedOutput: mode === 'playlist' ? output : undefined,
                name: effectiveName,
                songIds: selectedNavidromeSongIds,
            },
            {
                preferredTargetRef: boundTargetRef,
            },
        );
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsSavingIntegrationPlaylist(false);

        if (result.status === 'created') {
            const trackCount = result.playlist.songCount || result.matchedSongCount;
            const summary = `Saved "${result.playlist.name}" (${trackCount} track${trackCount === 1 ? '' : 's'}) to Navidrome.`;
            setLastCreatedIntegrationPlaylist(summary);
            setNavidromeInfo((prev) =>
                prev && (!navidromeTargetRef || navidromeTargetRef === result.targetRef)
                    ? {
                          ...prev,
                          playlistCount: prev.playlistCount + 1,
                      }
                    : prev,
            );
            toast.success({ message: summary });
        } else if (result.status === 'unavailable' || result.status === 'error') {
            setNavidromeStatusError(result.message);
        }
    }, [
        integrationPlaylistName,
        isSavingIntegrationPlaylist,
        mode,
        navidromeSearchTargetRef,
        navidromeTargetRef,
        output,
        prompt,
        selectedNavidromeSongIds,
    ]);

    const handleSyncSave = useCallback(async () => {
        if (isSyncingSave) {
            return;
        }
        const startEpoch = runtimeSessionEpochRef.current;
        setIsSyncingSave(true);

        const bookmarks = sanitizeServerBookmarks(Object.values(serverList));
        const result = await saveStudioToRuntime(curations, bookmarks);
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsSyncingSave(false);

        if (result.status === 'saved') {
            setLastRuntimeSyncAt(result.savedAt);
            toast.success({
                message: `Saved ${curations.length} curation${curations.length === 1 ? '' : 's'} to storage.`,
            });
        } else if (result.status === 'error') {
            toast.error({ message: result.message });
        }
    }, [curations, isSyncingSave, serverList, setLastRuntimeSyncAt]);

    const handleSyncLoad = useCallback(async () => {
        if (isSyncingLoad) {
            return;
        }
        const startEpoch = runtimeSessionEpochRef.current;
        setIsSyncingLoad(true);

        const result = await loadStudioFromRuntime();
        if (runtimeSessionEpochRef.current !== startEpoch) {
            return;
        }
        setIsSyncingLoad(false);

        if (result.status === 'loaded') {
            mergeRemoteStudio(
                result.document.curations,
                result.document.serverBookmarks,
                result.document.updatedAt,
            );
            toast.success({
                message: `Loaded ${result.document.curations.length} curation${result.document.curations.length === 1 ? '' : 's'}.`,
            });
        } else if (result.status === 'not-found') {
            toast.info({ message: 'No saved studio data found yet.' });
        } else if (result.status === 'error') {
            toast.error({ message: result.message });
        }
    }, [isSyncingLoad, mergeRemoteStudio]);

    const presets = mode === 'liner-notes' ? LINER_NOTES_PRESETS : PLAYLIST_PRESETS;
    const canSavePlaylistViaIntegration =
        !isStreaming &&
        (Boolean(mode === 'playlist' && output.trim()) ||
            selectedNavidromeSongIds.length > 0 ||
            Boolean(integrationPlaylistName.trim()));

    return (
        <Drawer
            lockScroll={false}
            onClose={close}
            opened={opened}
            position="right"
            size="lg"
            title={
                <Group gap="xs">
                    <Icon icon="related" size="md" />
                    <Text fw={600} size="md">
                        AI Music Studio
                    </Text>
                </Group>
            }
            trapFocus={false}
            zIndex={1000}
        >
            <div className={styles.drawerBody}>
                <Tabs onChange={setActiveTab} value={activeTab}>
                    <Tabs.List>
                        <Tabs.Tab leftSection={<Icon icon="playlist" size="sm" />} value="curator">
                            Curator &amp; Liner Notes
                        </Tabs.Tab>
                        <Tabs.Tab leftSection={<Icon icon="save" size="sm" />} value="saved">
                            Saved ({curations.length})
                        </Tabs.Tab>
                    </Tabs.List>

                    <Tabs.Panel pt="md" value="curator">
                        <ScrollArea style={{ height: 'calc(100vh - 140px)' }}>
                            <Stack gap="md" pr="xs">
                                <SegmentedControl
                                    data={[
                                        { label: 'Playlist Curator', value: 'playlist' },
                                        { label: 'Liner Notes', value: 'liner-notes' },
                                    ]}
                                    fullWidth
                                    onChange={(value) => setMode(value as CuratorMode)}
                                    value={mode}
                                />

                                <div className={styles.presetRow}>
                                    {nowPlayingContext && (
                                        <button
                                            className={styles.presetChip}
                                            onClick={handleUseNowPlaying}
                                            type="button"
                                        >
                                            Now Playing: {nowPlayingContext.title}
                                        </button>
                                    )}
                                    {presets.map((preset) => (
                                        <button
                                            className={styles.presetChip}
                                            key={preset.label}
                                            onClick={() => setPrompt(preset.prompt)}
                                            type="button"
                                        >
                                            {preset.label}
                                        </button>
                                    ))}
                                </div>

                                <Textarea
                                    autosize
                                    data-testid="nimi-curator-prompt-input"
                                    label={
                                        mode === 'liner-notes'
                                            ? 'Song, album, or artist to explore'
                                            : 'Mood, activity, BPM, or genres'
                                    }
                                    minRows={3}
                                    onChange={(event) => setPrompt(event.currentTarget.value)}
                                    placeholder={
                                        mode === 'liner-notes'
                                            ? 'e.g. Background, lyrics themes, and companion albums for Radiohead - In Rainbows'
                                            : 'e.g. Rainy evening city walk: trip-hop, jazz-hop, and warm lo-fi grooves'
                                    }
                                    value={prompt}
                                />

                                <Group align="center" justify="space-between" wrap="wrap">
                                    <nimi-model-pill slot-id="curator" />
                                    <Group gap="xs">
                                        {isStreaming ? (
                                            <Button
                                                data-testid="nimi-curator-cancel-btn"
                                                leftSection={<Icon icon="mediaStop" size="sm" />}
                                                onClick={handleCancelCurator}
                                                variant="default"
                                            >
                                                Cancel
                                            </Button>
                                        ) : (
                                            <Button
                                                data-testid="nimi-curator-generate-btn"
                                                disabled={!prompt.trim()}
                                                leftSection={<Icon icon="related" size="sm" />}
                                                onClick={handleGenerateCurator}
                                                variant="filled"
                                            >
                                                {mode === 'liner-notes'
                                                    ? 'Write Liner Notes'
                                                    : 'Curate Playlist'}
                                            </Button>
                                        )}
                                    </Group>
                                </Group>

                                {errorMessage && (
                                    <Text color="error" size="sm">
                                        {errorMessage}
                                    </Text>
                                )}

                                <div className={styles.outputBox} data-testid="nimi-curator-output">
                                    {output ? (
                                        output
                                    ) : (
                                        <span className={styles.outputPlaceholder}>
                                            {isStreaming
                                                ? 'Curating...'
                                                : 'Generated tracklists, BPM rationales, and liner notes will stream here.'}
                                        </span>
                                    )}
                                </div>

                                <Group justify="flex-end">
                                    <Button
                                        disabled={!output.trim() || isStreaming}
                                        leftSection={<Icon icon="clipboardCopy" size="sm" />}
                                        onClick={() => handleCopyText(output)}
                                        size="xs"
                                        variant="default"
                                    >
                                        Copy
                                    </Button>
                                    <Button
                                        data-testid="nimi-save-playlist-btn"
                                        disabled={!output.trim() || isStreaming}
                                        leftSection={<Icon icon="save" size="sm" />}
                                        onClick={handleSaveCuration}
                                        size="xs"
                                        variant="filled"
                                    >
                                        Save Curation
                                    </Button>
                                </Group>

                                <Divider />

                                <Stack className={styles.artworkSection} gap="sm">
                                    <Group align="center" justify="space-between" wrap="wrap">
                                        <Group gap="xs">
                                            <Icon icon="image" size="sm" />
                                            <Text fw={500} size="sm">
                                                Playlist Cover Art
                                            </Text>
                                        </Group>
                                        <nimi-model-pill slot-id="artwork" />
                                    </Group>
                                    <Group align="flex-end" gap="xs" wrap="nowrap">
                                        <TextInput
                                            onChange={(event) =>
                                                setArtworkPrompt(event.currentTarget.value)
                                            }
                                            placeholder="Optional cover motif (defaults to playlist theme)"
                                            style={{ flex: 1 }}
                                            value={artworkPrompt}
                                        />
                                        <Button
                                            data-testid="nimi-artwork-generate-btn"
                                            leftSection={<Icon icon="image" size="sm" />}
                                            loading={isGeneratingArtwork}
                                            onClick={handleGenerateArtwork}
                                            size="sm"
                                            variant="default"
                                        >
                                            Generate Cover
                                        </Button>
                                    </Group>
                                    {artworkError && (
                                        <Text color="error" size="xs">
                                            {artworkError}
                                        </Text>
                                    )}
                                    {artworkUrl && (
                                        <Group align="center" gap="md">
                                            <img
                                                alt="Generated playlist cover art"
                                                className={styles.artworkPreview}
                                                src={artworkUrl}
                                            />
                                            <Button
                                                onClick={() => setArtworkUrl(null)}
                                                size="xs"
                                                variant="subtle"
                                            >
                                                Clear
                                            </Button>
                                        </Group>
                                    )}
                                </Stack>

                                <Divider />

                                <Stack
                                    className={styles.integrationSection}
                                    data-testid="nimi-navidrome-integration-section"
                                    gap="sm"
                                >
                                    <Group align="center" justify="space-between" wrap="wrap">
                                        <Group gap="xs">
                                            <Icon icon="server" size="sm" />
                                            <Text fw={500} size="sm">
                                                Local Navidrome (Nimi Integration)
                                            </Text>
                                        </Group>
                                        <Button
                                            data-testid="nimi-navidrome-check-btn"
                                            leftSection={<Icon icon="refresh" size="xs" />}
                                            loading={isCheckingNavidrome}
                                            onClick={handleCheckLocalNavidrome}
                                            size="xs"
                                            variant="default"
                                        >
                                            Check Local Navidrome via Nimi
                                        </Button>
                                    </Group>

                                    <Text isMuted size="xs">
                                        Permission-gated cross-app library discovery, catalog
                                        search, and playlist creation via Nimi Home Integrations (
                                        io.github.nimiplatform.navidrome.library.v1). For direct
                                        audio streaming, add the server URL in Feishin&apos;s server
                                        list.
                                    </Text>

                                    {navidromeInfo && (
                                        <div
                                            className={styles.integrationInfoCard}
                                            data-testid="nimi-navidrome-info-card"
                                        >
                                            <Stack gap={4}>
                                                <Group
                                                    align="center"
                                                    justify="space-between"
                                                    wrap="wrap"
                                                >
                                                    <Text fw={600} size="xs">
                                                        Endpoint: {navidromeInfo.openSubsonicUrl}
                                                    </Text>
                                                    <Button
                                                        data-testid="nimi-navidrome-copy-url-btn"
                                                        leftSection={
                                                            <Icon icon="clipboardCopy" size="xs" />
                                                        }
                                                        onClick={() =>
                                                            handleCopyText(
                                                                navidromeInfo.openSubsonicUrl,
                                                                'Copied Navidrome server URL for OpenSubsonic setup.',
                                                            )
                                                        }
                                                        size="xs"
                                                        variant="subtle"
                                                    >
                                                        Copy Server URL
                                                    </Button>
                                                </Group>
                                                <Text isMuted size="xs">
                                                    Version: {navidromeInfo.serverVersion} (
                                                    OpenSubsonic {navidromeInfo.openSubsonicVersion}
                                                    ) - Playlists: {navidromeInfo.playlistCount} -
                                                    Scanned: {navidromeInfo.scannedSongCount} songs
                                                    / {navidromeInfo.scannedAlbumCount} albums
                                                </Text>
                                                {navidromeAuthNotice && (
                                                    <Text isMuted size="xs">
                                                        Sign in to your local Navidrome window to
                                                        enable authenticated playlist listing,
                                                        search, and saving.
                                                    </Text>
                                                )}
                                            </Stack>
                                        </div>
                                    )}

                                    <Group align="flex-end" gap="xs" wrap="nowrap">
                                        <TextInput
                                            data-testid="nimi-navidrome-search-input"
                                            onChange={(event) =>
                                                setNavidromeSearchQuery(event.currentTarget.value)
                                            }
                                            placeholder="Search local Navidrome tracks via Nimi (optional)"
                                            style={{ flex: 1 }}
                                            value={navidromeSearchQuery}
                                        />
                                        <Button
                                            data-testid="nimi-navidrome-search-btn"
                                            leftSection={<Icon icon="search" size="xs" />}
                                            loading={isSearchingNavidrome}
                                            onClick={handleSearchLocalNavidrome}
                                            size="sm"
                                            variant="default"
                                        >
                                            Search
                                        </Button>
                                    </Group>

                                    {navidromeSearchResults.length > 0 && (
                                        <div
                                            className={styles.integrationTrackList}
                                            data-testid="nimi-navidrome-search-results"
                                        >
                                            {navidromeSearchResults.map((song) => {
                                                const checked = selectedNavidromeSongIds.includes(
                                                    song.id,
                                                );
                                                return (
                                                    <label
                                                        className={styles.integrationTrackRow}
                                                        key={song.id}
                                                    >
                                                        <input
                                                            checked={checked}
                                                            onChange={() =>
                                                                handleToggleNavidromeSong(song.id)
                                                            }
                                                            type="checkbox"
                                                        />
                                                        <span>
                                                            {song.title} - {song.artist} (
                                                            {song.album})
                                                        </span>
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    )}

                                    <Group align="flex-end" gap="xs" wrap="wrap">
                                        <TextInput
                                            data-testid="nimi-navidrome-playlist-name-input"
                                            onChange={(event) =>
                                                setIntegrationPlaylistName(
                                                    event.currentTarget.value,
                                                )
                                            }
                                            placeholder="Playlist name in Navidrome (defaults to curated title)"
                                            style={{ flex: 1, minWidth: 200 }}
                                            value={integrationPlaylistName}
                                        />
                                        <Button
                                            data-testid="nimi-navidrome-save-playlist-btn"
                                            disabled={!canSavePlaylistViaIntegration}
                                            leftSection={<Icon icon="playlistAdd" size="sm" />}
                                            loading={isSavingIntegrationPlaylist}
                                            onClick={handleSavePlaylistViaNimiIntegration}
                                            size="sm"
                                            variant="filled"
                                        >
                                            Save Playlist via Nimi Integration
                                        </Button>
                                    </Group>

                                    {lastCreatedIntegrationPlaylist && (
                                        <Text
                                            color="success"
                                            data-testid="nimi-navidrome-created-msg"
                                            size="xs"
                                        >
                                            {lastCreatedIntegrationPlaylist}
                                        </Text>
                                    )}

                                    {navidromeStatusError && (
                                        <Text
                                            color="error"
                                            data-testid="nimi-navidrome-error-msg"
                                            size="xs"
                                        >
                                            {navidromeStatusError}
                                        </Text>
                                    )}
                                </Stack>
                            </Stack>
                        </ScrollArea>
                    </Tabs.Panel>

                    <Tabs.Panel pt="md" value="saved">
                        <Stack gap="md">
                            <Group justify="space-between" wrap="wrap">
                                <Text isMuted size="xs">
                                    Saved playlists &amp; liner notes
                                </Text>
                                <Group gap="xs">
                                    <Button
                                        data-testid="nimi-pc-sync-save-btn"
                                        leftSection={<Icon icon="upload" size="xs" />}
                                        loading={isSyncingSave}
                                        onClick={handleSyncSave}
                                        size="xs"
                                        variant="default"
                                    >
                                        Save to Storage
                                    </Button>
                                    <Button
                                        data-testid="nimi-pc-sync-load-btn"
                                        leftSection={<Icon icon="download" size="xs" />}
                                        loading={isSyncingLoad}
                                        onClick={handleSyncLoad}
                                        size="xs"
                                        variant="default"
                                    >
                                        Load from Storage
                                    </Button>
                                </Group>
                            </Group>

                            <ScrollArea style={{ height: 'calc(100vh - 205px)' }}>
                                <Stack gap="sm" pr="xs">
                                    {curations.length === 0 ? (
                                        <Text isMuted size="sm">
                                            No saved curations yet. Generate a playlist or liner
                                            notes in the Curator tab and save it here.
                                        </Text>
                                    ) : (
                                        curations.map((item) => (
                                            <div className={styles.savedCard} key={item.id}>
                                                <Group
                                                    align="flex-start"
                                                    justify="space-between"
                                                    wrap="nowrap"
                                                >
                                                    <Group
                                                        align="flex-start"
                                                        gap="sm"
                                                        wrap="nowrap"
                                                    >
                                                        {item.coverArtDataUrl && (
                                                            <img
                                                                alt={item.title}
                                                                className={styles.savedCover}
                                                                src={item.coverArtDataUrl}
                                                            />
                                                        )}
                                                        <Stack gap={2}>
                                                            <Text fw={600} size="sm">
                                                                {item.title}
                                                            </Text>
                                                            <Text isMuted size="xs">
                                                                {item.mode === 'liner-notes'
                                                                    ? 'Liner Notes'
                                                                    : 'Playlist'}
                                                            </Text>
                                                        </Stack>
                                                    </Group>
                                                    <Group gap={4} wrap="nowrap">
                                                        <ActionIcon
                                                            icon="clipboardCopy"
                                                            onClick={() =>
                                                                handleCopyText(item.content)
                                                            }
                                                            size="sm"
                                                            tooltip={{ label: 'Copy' }}
                                                            variant="subtle"
                                                        />
                                                        <ActionIcon
                                                            icon="delete"
                                                            onClick={() => deleteCuration(item.id)}
                                                            size="sm"
                                                            tooltip={{ label: 'Delete' }}
                                                            variant="subtle"
                                                        />
                                                    </Group>
                                                </Group>
                                                <div className={styles.savedContent}>
                                                    {item.content}
                                                </div>
                                            </div>
                                        ))
                                    )}

                                    {runtimeServerBookmarks.length > 0 && (
                                        <>
                                            <Divider my="xs" />
                                            <Stack gap="xs">
                                                <Text fw={500} size="xs">
                                                    Synced Server Bookmarks
                                                </Text>
                                                <Group gap="xs" wrap="wrap">
                                                    {runtimeServerBookmarks.map((bookmark) => (
                                                        <span
                                                            className={styles.bookmarkPill}
                                                            key={bookmark.id}
                                                        >
                                                            {bookmark.name} ({bookmark.type}) -{' '}
                                                            {bookmark.url}
                                                        </span>
                                                    ))}
                                                </Group>
                                            </Stack>
                                        </>
                                    )}
                                </Stack>
                            </ScrollArea>
                        </Stack>
                    </Tabs.Panel>
                </Tabs>
            </div>
        </Drawer>
    );
};

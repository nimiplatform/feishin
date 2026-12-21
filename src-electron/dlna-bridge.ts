import {
    BrowserWindow,
    type IpcMain,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
    net,
} from 'electron';
import dgram from 'node:dgram';
import http from 'node:http';
import os from 'node:os';

import { validateMusicServerOrigin } from './music-proxy.js';

export interface DlnaDevice {
    controlUrl: string;
    groupCoordinatorId?: string;
    groupMembers?: DlnaDevice[];
    id: string;
    isPair?: boolean;
    location: string;
    name: string;
    renderingControlUrl: string;
}

export interface DlnaGroupMember {
    device: DlnaDevice;
    isCoordinator: boolean;
    volume: number;
}

export interface DlnaSpeakerProperties {
    bass: number;
    crossfade: boolean;
    ledState: boolean;
    loudness: boolean;
    touchControls: boolean;
    treble: number;
}

export interface DlnaTrackMetadata {
    albumArtUrl?: string;
    albumName?: string;
    artistName?: string;
    autoPlay?: boolean;
    duration?: number;
    mimeType?: string;
    title: string;
}

export interface RegisterDlnaBridgeOptions {
    readonly assertAllowedSender: (event: IpcMainEvent | IpcMainInvokeEvent) => void;
    readonly getTargetWindows?: () => readonly BrowserWindow[];
    readonly ipcMain: IpcMain;
}

const MEDIA_RENDERER_URN = 'urn:schemas-upnp-org:device:MediaRenderer:1';
const AV_TRANSPORT_URN = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL_URN = 'urn:schemas-upnp-org:service:RenderingControl:1';
const DEVICE_PROPERTIES_URN = 'urn:schemas-upnp-org:service:DeviceProperties:1';
const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const POSITION_POLL_INTERVAL_MS = 1000;

export function registerFeishinDlnaBridge(options: RegisterDlnaBridgeOptions): {
    readonly disconnect: () => Promise<void>;
    readonly dispose: () => void;
} {
    const { assertAllowedSender, ipcMain } = options;
    const getTargetWindows = options.getTargetWindows ?? (() => BrowserWindow.getAllWindows());

    const discoveredById = new Map<string, DlnaDevice>();
    let connectedDevice: DlnaDevice | null = null;
    let groupMembers: DlnaGroupMember[] = [];
    let pollTimer: NodeJS.Timeout | null = null;
    let lastKnownPosition = 0;
    let positionOffsetSeconds = 0;
    let lastKnownTransportState = 'STOPPED';
    let lastTrackUri = '';
    let hasStartedPlaying = false;
    let isRadioMode = false;

    const sendToRenderer = (channel: string, ...args: unknown[]) => {
        for (const win of getTargetWindows()) {
            if (!win.isDestroyed()) {
                win.webContents.send(channel, ...args);
            }
        }
    };

    const resolveTrustedDevice = (candidate: unknown): DlnaDevice | null => {
        if (!candidate || typeof candidate !== 'object') {
            return null;
        }
        const id = (candidate as { id?: unknown }).id;
        if (typeof id !== 'string' || !id.trim()) {
            return null;
        }
        return discoveredById.get(id) ?? null;
    };

    const stopPolling = () => {
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
    };

    const disconnectInternal = async (passive: boolean) => {
        stopPolling();
        const active = connectedDevice;
        connectedDevice = null;
        groupMembers = [];
        lastKnownPosition = 0;
        positionOffsetSeconds = 0;
        lastKnownTransportState = 'STOPPED';
        lastTrackUri = '';
        hasStartedPlaying = false;
        isRadioMode = false;

        if (active && !passive) {
            try {
                await soapRequest(
                    active.controlUrl,
                    AV_TRANSPORT_URN,
                    'Stop',
                    '<InstanceID>0</InstanceID>',
                );
            } catch {
                // Best-effort stop on disconnect.
            }
        }
    };

    const startPolling = () => {
        stopPolling();
        pollTimer = setInterval(async () => {
            const device = connectedDevice;
            if (!device) {
                stopPolling();
                return;
            }
            try {
                const [posXml, transportXml] = await Promise.all([
                    soapRequest(
                        device.controlUrl,
                        AV_TRANSPORT_URN,
                        'GetPositionInfo',
                        '<InstanceID>0</InstanceID>',
                    ),
                    soapRequest(
                        device.controlUrl,
                        AV_TRANSPORT_URN,
                        'GetTransportInfo',
                        '<InstanceID>0</InstanceID>',
                    ),
                ]);

                if (connectedDevice?.id !== device.id) {
                    return;
                }

                const relTime = parseTimeToSeconds(extractXmlTag(posXml, 'RelTime'));
                const trackUri = extractXmlTag(posXml, 'TrackURI');
                const transportState =
                    extractXmlTag(transportXml, 'CurrentTransportState') || 'STOPPED';

                lastKnownPosition = relTime + positionOffsetSeconds;
                sendToRenderer('renderer-dlna-current-time', lastKnownPosition);

                if (transportState === 'PLAYING') {
                    hasStartedPlaying = true;
                }

                if (transportState !== lastKnownTransportState) {
                    const prevState = lastKnownTransportState;
                    lastKnownTransportState = transportState;
                    sendToRenderer('renderer-dlna-transport-state', transportState);

                    if (
                        !isRadioMode &&
                        hasStartedPlaying &&
                        prevState === 'PLAYING' &&
                        transportState === 'STOPPED'
                    ) {
                        hasStartedPlaying = false;
                        sendToRenderer('renderer-dlna-track-ended', { gapless: false });
                    }
                } else if (
                    !isRadioMode &&
                    hasStartedPlaying &&
                    lastTrackUri &&
                    trackUri &&
                    trackUri !== lastTrackUri &&
                    transportState === 'PLAYING'
                ) {
                    lastTrackUri = trackUri;
                    sendToRenderer('renderer-dlna-track-ended', { gapless: true });
                }
            } catch {
                // Ignore transient poll timeouts on LAN devices.
            }
        }, POSITION_POLL_INTERVAL_MS);
    };

    ipcMain.handle('dlna-discover', async (event) => {
        assertAllowedSender(event);
        const devices = await discoverDlnaDevices();
        discoveredById.clear();
        for (const device of devices) {
            discoveredById.set(device.id, device);
        }
        return devices;
    });

    ipcMain.handle('dlna-connect', async (event, candidate: DlnaDevice) => {
        assertAllowedSender(event);
        const device = resolveTrustedDevice(candidate);
        if (!device) {
            return {
                currentDuration: 0,
                currentPosition: 0,
                currentTransportState: 'STOPPED',
                currentUri: '',
                nextUri: '',
                success: false,
                volume: 50,
            };
        }

        await disconnectInternal(true);
        connectedDevice = device;

        let deviceVolume = 50;
        try {
            const volXml = await soapRequest(
                device.renderingControlUrl,
                RENDERING_CONTROL_URN,
                'GetVolume',
                '<InstanceID>0</InstanceID><Channel>Master</Channel>',
            );
            const parsedVol = Number.parseInt(extractXmlTag(volXml, 'CurrentVolume'), 10);
            if (Number.isFinite(parsedVol)) {
                deviceVolume = Math.max(0, Math.min(100, parsedVol));
            }
        } catch {
            // Use default volume if device does not report CurrentVolume.
        }

        let currentDuration = 0;
        let currentPosition = 0;
        let currentTransportState = 'STOPPED';
        let currentUri = '';
        let nextUri = '';

        try {
            const [posXml, transportXml, mediaXml] = await Promise.all([
                soapRequest(
                    device.controlUrl,
                    AV_TRANSPORT_URN,
                    'GetPositionInfo',
                    '<InstanceID>0</InstanceID>',
                ),
                soapRequest(
                    device.controlUrl,
                    AV_TRANSPORT_URN,
                    'GetTransportInfo',
                    '<InstanceID>0</InstanceID>',
                ),
                soapRequest(
                    device.controlUrl,
                    AV_TRANSPORT_URN,
                    'GetMediaInfo',
                    '<InstanceID>0</InstanceID>',
                ).catch(() => ''),
            ]);
            currentPosition = parseTimeToSeconds(extractXmlTag(posXml, 'RelTime'));
            currentDuration = parseTimeToSeconds(extractXmlTag(posXml, 'TrackDuration'));
            currentUri = extractXmlTag(posXml, 'TrackURI');
            currentTransportState =
                extractXmlTag(transportXml, 'CurrentTransportState') || 'STOPPED';
            nextUri = extractXmlTag(mediaXml, 'NextURI');
            lastKnownPosition = currentPosition;
            lastKnownTransportState = currentTransportState;
            lastTrackUri = currentUri;
        } catch {
            // Keep default idle playback state.
        }

        groupMembers = [{ device, isCoordinator: true, volume: deviceVolume }];
        sendToRenderer('renderer-dlna-group-state', groupMembers);
        if (currentUri && currentTransportState !== 'STOPPED') {
            sendToRenderer('renderer-dlna-connect-playback', {
                duration: currentDuration,
                nextUri,
                position: currentPosition,
                transportState: currentTransportState,
                uri: currentUri,
            });
        }
        startPolling();

        return {
            currentDuration,
            currentPosition,
            currentTransportState,
            currentUri,
            nextUri,
            success: true,
            volume: deviceVolume,
        };
    });

    ipcMain.handle('dlna-disconnect', async (event) => {
        assertAllowedSender(event);
        await disconnectInternal(false);
        return true;
    });

    ipcMain.handle('dlna-disconnect-passive', async (event) => {
        assertAllowedSender(event);
        await disconnectInternal(true);
        return true;
    });

    ipcMain.handle('dlna-get-position', (event) => {
        assertAllowedSender(event);
        return lastKnownPosition;
    });

    ipcMain.handle('dlna-group-get-state', (event) => {
        assertAllowedSender(event);
        return groupMembers;
    });

    ipcMain.handle('dlna-group-add-member', async (event, candidate: DlnaDevice) => {
        assertAllowedSender(event);
        if (!connectedDevice) {
            return { success: false };
        }
        const member = resolveTrustedDevice(candidate);
        if (!member) {
            return { success: false };
        }
        if (groupMembers.some((entry) => entry.device.id === member.id)) {
            return { success: true };
        }
        try {
            const coordRincon = getRinconId(connectedDevice);
            await soapRequest(
                member.controlUrl,
                AV_TRANSPORT_URN,
                'SetAVTransportURI',
                `<InstanceID>0</InstanceID><CurrentURI>${escapeXml(`x-rincon:${coordRincon}`)}</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>`,
            );
            groupMembers = [...groupMembers, { device: member, isCoordinator: false, volume: 50 }];
            sendToRenderer('renderer-dlna-group-state', groupMembers);
            return { success: true };
        } catch {
            return { success: false };
        }
    });

    ipcMain.handle('dlna-group-remove-member', async (event, deviceId: string) => {
        assertAllowedSender(event);
        const member = groupMembers.find((entry) => entry.device.id === deviceId)?.device;
        if (!member) {
            return { success: false };
        }
        try {
            await soapRequest(
                member.controlUrl,
                AV_TRANSPORT_URN,
                'BecomeCoordinatorOfStandaloneGroup',
                '<InstanceID>0</InstanceID>',
            );
            groupMembers = groupMembers.filter((entry) => entry.device.id !== deviceId);
            sendToRenderer('renderer-dlna-group-state', groupMembers);
            return { success: true };
        } catch {
            return { success: false };
        }
    });

    ipcMain.on(
        'dlna-play-url',
        async (
            event,
            data: {
                isMuted?: boolean;
                metadata: DlnaTrackMetadata;
                positionOffset?: number;
                seekTo?: number;
                url: string;
            },
        ) => {
            assertAllowedSender(event);
            const device = connectedDevice;
            if (!device || typeof data?.url !== 'string' || !data.url.trim()) {
                return;
            }
            try {
                const targetUrl = rewriteLoopbackUrlForLan(data.url, device.controlUrl);
                const metadata = data.metadata ?? { title: 'Track' };
                const didl = buildDidlLiteMetadata(targetUrl, metadata);
                positionOffsetSeconds =
                    typeof data.positionOffset === 'number' ? data.positionOffset : 0;
                lastTrackUri = targetUrl;

                await soapRequest(
                    device.controlUrl,
                    AV_TRANSPORT_URN,
                    'SetAVTransportURI',
                    `<InstanceID>0</InstanceID><CurrentURI>${escapeXml(targetUrl)}</CurrentURI><CurrentURIMetaData>${escapeXml(didl)}</CurrentURIMetaData>`,
                );

                if (typeof data.isMuted === 'boolean') {
                    await soapRequest(
                        device.renderingControlUrl,
                        RENDERING_CONTROL_URN,
                        'SetMute',
                        `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${data.isMuted ? 1 : 0}</DesiredMute>`,
                    ).catch(() => undefined);
                }

                if (metadata.autoPlay !== false) {
                    await soapRequest(
                        device.controlUrl,
                        AV_TRANSPORT_URN,
                        'Play',
                        '<InstanceID>0</InstanceID><Speed>1</Speed>',
                    );
                    hasStartedPlaying = true;
                }

                if (typeof data.seekTo === 'number' && data.seekTo > 0) {
                    await soapRequest(
                        device.controlUrl,
                        AV_TRANSPORT_URN,
                        'Seek',
                        `<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${formatDuration(data.seekTo)}</Target>`,
                    ).catch(() => undefined);
                }
            } catch (error) {
                sendToRenderer('renderer-dlna-toast', {
                    message:
                        error instanceof Error
                            ? `DLNA playback failed: ${error.message}`
                            : 'DLNA playback failed.',
                    type: 'error',
                });
            }
        },
    );

    ipcMain.on(
        'dlna-set-next-url',
        async (event, data: { metadata: DlnaTrackMetadata; url: string }) => {
            assertAllowedSender(event);
            const device = connectedDevice;
            if (!device || typeof data?.url !== 'string' || !data.url.trim()) {
                return;
            }
            try {
                const targetUrl = rewriteLoopbackUrlForLan(data.url, device.controlUrl);
                const didl = buildDidlLiteMetadata(
                    targetUrl,
                    data.metadata ?? { title: 'Next Track' },
                );
                await soapRequest(
                    device.controlUrl,
                    AV_TRANSPORT_URN,
                    'SetNextAVTransportURI',
                    `<InstanceID>0</InstanceID><NextURI>${escapeXml(targetUrl)}</NextURI><NextURIMetaData>${escapeXml(didl)}</NextURIMetaData>`,
                );
            } catch {
                // Not all DLNA renderers implement SetNextAVTransportURI.
            }
        },
    );

    ipcMain.on('dlna-clear-next', async (event) => {
        assertAllowedSender(event);
        const device = connectedDevice;
        if (!device) {
            return;
        }
        await soapRequest(
            device.controlUrl,
            AV_TRANSPORT_URN,
            'SetNextAVTransportURI',
            '<InstanceID>0</InstanceID><NextURI></NextURI><NextURIMetaData></NextURIMetaData>',
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-play', async (event) => {
        assertAllowedSender(event);
        if (!connectedDevice) {
            return;
        }
        await soapRequest(
            connectedDevice.controlUrl,
            AV_TRANSPORT_URN,
            'Play',
            '<InstanceID>0</InstanceID><Speed>1</Speed>',
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-pause', async (event) => {
        assertAllowedSender(event);
        if (!connectedDevice) {
            return;
        }
        await soapRequest(
            connectedDevice.controlUrl,
            AV_TRANSPORT_URN,
            'Pause',
            '<InstanceID>0</InstanceID>',
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-stop', async (event) => {
        assertAllowedSender(event);
        if (!connectedDevice) {
            return;
        }
        hasStartedPlaying = false;
        await soapRequest(
            connectedDevice.controlUrl,
            AV_TRANSPORT_URN,
            'Stop',
            '<InstanceID>0</InstanceID>',
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-seek', async (event, seconds: number) => {
        assertAllowedSender(event);
        if (!connectedDevice || typeof seconds !== 'number' || !Number.isFinite(seconds)) {
            return;
        }
        await soapRequest(
            connectedDevice.controlUrl,
            AV_TRANSPORT_URN,
            'Seek',
            `<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${formatDuration(seconds)}</Target>`,
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-volume', async (event, value: number) => {
        assertAllowedSender(event);
        if (!connectedDevice || typeof value !== 'number' || !Number.isFinite(value)) {
            return;
        }
        const clamped = Math.max(0, Math.min(100, Math.round(value)));
        await soapRequest(
            connectedDevice.renderingControlUrl,
            RENDERING_CONTROL_URN,
            'SetVolume',
            `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>${clamped}</DesiredVolume>`,
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-mute', async (event, muted: boolean) => {
        assertAllowedSender(event);
        if (!connectedDevice) {
            return;
        }
        await soapRequest(
            connectedDevice.renderingControlUrl,
            RENDERING_CONTROL_URN,
            'SetMute',
            `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${muted ? 1 : 0}</DesiredMute>`,
        ).catch(() => undefined);
    });

    ipcMain.on('dlna-set-radio-mode', (event, enabled: boolean) => {
        assertAllowedSender(event);
        isRadioMode = Boolean(enabled);
    });

    ipcMain.on(
        'dlna-group-member-volume',
        async (event, data: { deviceId: string; volume: number }) => {
            assertAllowedSender(event);
            const member = groupMembers.find((entry) => entry.device.id === data?.deviceId)?.device;
            if (!member || typeof data?.volume !== 'number' || !Number.isFinite(data.volume)) {
                return;
            }
            const clamped = Math.max(0, Math.min(100, Math.round(data.volume)));
            await soapRequest(
                member.renderingControlUrl,
                RENDERING_CONTROL_URN,
                'SetVolume',
                `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>${clamped}</DesiredVolume>`,
            ).catch(() => undefined);
        },
    );

    ipcMain.on(
        'dlna-group-member-mute',
        async (event, data: { deviceId: string; muted: boolean }) => {
            assertAllowedSender(event);
            const member = groupMembers.find((entry) => entry.device.id === data?.deviceId)?.device;
            if (!member) {
                return;
            }
            await soapRequest(
                member.renderingControlUrl,
                RENDERING_CONTROL_URN,
                'SetMute',
                `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${data.muted ? 1 : 0}</DesiredMute>`,
            ).catch(() => undefined);
        },
    );

    ipcMain.handle('dlna-get-speaker-properties', async (event, deviceId: string) => {
        assertAllowedSender(event);
        const member =
            groupMembers.find((entry) => entry.device.id === deviceId)?.device ??
            discoveredById.get(deviceId);
        if (!member) {
            return null;
        }
        try {
            const dpUrl = getDevicePropertiesUrl(member);
            const [bassXml, trebleXml, loudnessXml, ledXml, lockXml, crossfadeXml] =
                await Promise.all([
                    soapRequest(
                        member.renderingControlUrl,
                        RENDERING_CONTROL_URN,
                        'GetBass',
                        '<InstanceID>0</InstanceID>',
                    ),
                    soapRequest(
                        member.renderingControlUrl,
                        RENDERING_CONTROL_URN,
                        'GetTreble',
                        '<InstanceID>0</InstanceID>',
                    ),
                    soapRequest(
                        member.renderingControlUrl,
                        RENDERING_CONTROL_URN,
                        'GetLoudness',
                        '<InstanceID>0</InstanceID><Channel>Master</Channel>',
                    ),
                    soapRequest(dpUrl, DEVICE_PROPERTIES_URN, 'GetLEDState', ''),
                    soapRequest(dpUrl, DEVICE_PROPERTIES_URN, 'GetButtonLockState', '').catch(
                        () => '',
                    ),
                    soapRequest(
                        member.controlUrl,
                        AV_TRANSPORT_URN,
                        'GetCrossfadeMode',
                        '<InstanceID>0</InstanceID>',
                    ).catch(() => ''),
                ]);
            return {
                bass: Number.parseInt(extractXmlTag(bassXml, 'CurrentBass'), 10) || 0,
                crossfade: extractXmlTag(crossfadeXml, 'CrossfadeMode') === '1',
                ledState: extractXmlTag(ledXml, 'CurrentLEDState').toLowerCase() === 'on',
                loudness: extractXmlTag(loudnessXml, 'CurrentLoudness') === '1',
                touchControls:
                    extractXmlTag(lockXml, 'CurrentButtonLockState').toLowerCase() !== 'on',
                treble: Number.parseInt(extractXmlTag(trebleXml, 'CurrentTreble'), 10) || 0,
            } satisfies DlnaSpeakerProperties;
        } catch {
            return null;
        }
    });

    ipcMain.on(
        'dlna-set-speaker-property',
        async (
            event,
            data: {
                deviceId: string;
                property: keyof DlnaSpeakerProperties;
                value: boolean | number;
            },
        ) => {
            assertAllowedSender(event);
            const member =
                groupMembers.find((entry) => entry.device.id === data?.deviceId)?.device ??
                discoveredById.get(data?.deviceId);
            if (!member) {
                return;
            }
            try {
                const dpUrl = getDevicePropertiesUrl(member);
                switch (data.property) {
                    case 'bass':
                        await soapRequest(
                            member.renderingControlUrl,
                            RENDERING_CONTROL_URN,
                            'SetBass',
                            `<InstanceID>0</InstanceID><DesiredBass>${Math.round(Number(data.value))}</DesiredBass>`,
                        );
                        break;
                    case 'crossfade':
                        await soapRequest(
                            member.controlUrl,
                            AV_TRANSPORT_URN,
                            'SetCrossfadeMode',
                            `<InstanceID>0</InstanceID><CrossfadeMode>${data.value ? 1 : 0}</CrossfadeMode>`,
                        );
                        break;
                    case 'ledState':
                        await soapRequest(
                            dpUrl,
                            DEVICE_PROPERTIES_URN,
                            'SetLEDState',
                            `<DesiredLEDState>${data.value ? 'On' : 'Off'}</DesiredLEDState>`,
                        );
                        break;
                    case 'loudness':
                        await soapRequest(
                            member.renderingControlUrl,
                            RENDERING_CONTROL_URN,
                            'SetLoudness',
                            `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredLoudness>${data.value ? 1 : 0}</DesiredLoudness>`,
                        );
                        break;
                    case 'touchControls':
                        await soapRequest(
                            dpUrl,
                            DEVICE_PROPERTIES_URN,
                            'SetButtonLockState',
                            `<DesiredButtonLockState>${data.value ? 'Off' : 'On'}</DesiredButtonLockState>`,
                        );
                        break;
                    case 'treble':
                        await soapRequest(
                            member.renderingControlUrl,
                            RENDERING_CONTROL_URN,
                            'SetTreble',
                            `<InstanceID>0</InstanceID><DesiredTreble>${Math.round(Number(data.value))}</DesiredTreble>`,
                        );
                        break;
                }
            } catch {
                // Best-effort speaker property update.
            }
        },
    );

    // Speed-transcode hooks remain honest no-ops because FFmpeg is not bundled.
    ipcMain.handle('dlna-prepare-speed-file', (event) => {
        assertAllowedSender(event);
        return null;
    });
    ipcMain.handle('dlna-check-speed-file', (event) => {
        assertAllowedSender(event);
        return null;
    });
    ipcMain.handle('dlna-create-speed-proxy', (event) => {
        assertAllowedSender(event);
        return null;
    });
    ipcMain.on('dlna-cancel-speed-file', (event) => {
        assertAllowedSender(event);
    });
    ipcMain.on('dlna-destroy-speed-proxy', (event) => {
        assertAllowedSender(event);
    });

    return {
        disconnect: () => disconnectInternal(false),
        dispose: () => {
            stopPolling();
            connectedDevice = null;
            groupMembers = [];
            discoveredById.clear();
        },
    };
}

function buildDidlLiteMetadata(url: string, metadata: DlnaTrackMetadata): string {
    const title = escapeXml(metadata.title || 'Unknown Track');
    const artist = metadata.artistName
        ? `<dc:creator>${escapeXml(metadata.artistName)}</dc:creator><upnp:artist>${escapeXml(metadata.artistName)}</upnp:artist>`
        : '';
    const album = metadata.albumName
        ? `<upnp:album>${escapeXml(metadata.albumName)}</upnp:album>`
        : '';
    const art = metadata.albumArtUrl
        ? `<upnp:albumArtURI>${escapeXml(metadata.albumArtUrl)}</upnp:albumArtURI>`
        : '';
    const mime = escapeXml(metadata.mimeType || 'audio/mpeg');
    const durationAttr =
        metadata.duration && metadata.duration > 0
            ? ` duration="${formatDuration(metadata.duration)}"`
            : '';
    return (
        `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">` +
        `<item id="0" parentID="-1" restricted="1">` +
        `<dc:title>${title}</dc:title>` +
        artist +
        album +
        art +
        `<upnp:class>object.item.audioItem.musicTrack</upnp:class>` +
        `<res protocolInfo="http-get:*:${mime}:*"${durationAttr}>${escapeXml(url)}</res>` +
        `</item></DIDL-Lite>`
    );
}

function decodeXml(value: string | undefined): string | undefined {
    if (!value) {
        return value;
    }
    return value
        .replace(/&apos;/gu, "'")
        .replace(/&quot;/gu, '"')
        .replace(/&amp;/gu, '&')
        .replace(/&lt;/gu, '<')
        .replace(/&gt;/gu, '>');
}

async function discoverDlnaDevices(timeoutMs = 3500): Promise<DlnaDevice[]> {
    const locations = new Set<string>();
    const localAddresses = getLocalIpv4Addresses();
    const bindAddresses = localAddresses.length > 0 ? localAddresses : ['0.0.0.0'];

    const sockets = await Promise.all(
        bindAddresses.map(
            (localAddress) =>
                new Promise<dgram.Socket | null>((resolve) => {
                    const socket = dgram.createSocket({ reuseAddr: true, type: 'udp4' });
                    const message = Buffer.from(
                        `M-SEARCH * HTTP/1.1\r\n` +
                            `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}\r\n` +
                            `MAN: "ssdp:discover"\r\n` +
                            `MX: 2\r\n` +
                            `ST: ${MEDIA_RENDERER_URN}\r\n` +
                            `\r\n`,
                    );

                    const send = () => {
                        try {
                            socket.send(message, 0, message.length, SSDP_PORT, SSDP_ADDRESS);
                        } catch {
                            // Ignore transient send errors on unroutable interfaces.
                        }
                    };

                    socket.once('error', () => {
                        try {
                            socket.close();
                        } catch {
                            // Ignore close errors.
                        }
                        resolve(null);
                    });

                    socket.on('message', (msg) => {
                        const locMatch = /LOCATION:\s*(.+)\r?\n/iu.exec(msg.toString('utf8'));
                        const loc = locMatch?.[1]?.trim();
                        if (!loc) {
                            return;
                        }
                        try {
                            validateMusicServerOrigin(loc);
                            locations.add(loc);
                        } catch {
                            // Reject non-HTTP or metadata locations.
                        }
                    });

                    socket.bind(0, localAddress, () => {
                        try {
                            if (localAddress !== '0.0.0.0') {
                                socket.setMulticastInterface(localAddress);
                            }
                            socket.setMulticastTTL(4);
                        } catch {
                            // Best-effort multicast configuration.
                        }
                        send();
                        setTimeout(send, 500);
                        setTimeout(send, 1400);
                        resolve(socket);
                    });
                }),
        ),
    );

    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(500, timeoutMs)));

    for (const socket of sockets) {
        if (!socket) {
            continue;
        }
        try {
            socket.close();
        } catch {
            // Ignore close errors.
        }
    }

    const devices: DlnaDevice[] = [];
    const seenIds = new Set<string>();
    for (const loc of locations) {
        try {
            const xml = await fetchXml(loc);
            const device = parseDlnaDeviceXml(xml, loc);
            if (device && !seenIds.has(device.id)) {
                seenIds.add(device.id);
                devices.push(device);
            }
        } catch {
            // Skip unreachable or non-MediaRenderer SSDP responders.
        }
    }
    return devices;
}

function escapeXml(value: string): string {
    return value
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&apos;');
}

function extractXmlTag(xml: string, tag: string): string {
    const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'iu').exec(xml);
    return decodeXml(match?.[1]?.trim()) ?? '';
}

function fetchXml(locationUrl: string): Promise<string> {
    validateMusicServerOrigin(locationUrl);
    return new Promise((resolve, reject) => {
        const req = http.get(locationUrl, (res) => {
            if (res.statusCode && res.statusCode >= 400) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
                if (data.length < 256 * 1024) {
                    data += chunk;
                }
            });
            res.on('end', () => resolve(data));
        });
        req.on('error', reject);
        req.setTimeout(3000, () => req.destroy(new Error('timeout')));
    });
}

function formatDuration(seconds: number): string {
    const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
    const h = Math.floor(safe / 3600);
    const m = Math.floor((safe % 3600) / 60);
    const s = safe % 60;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getDevicePropertiesUrl(device: DlnaDevice): string {
    const base = new URL(device.controlUrl);
    return `${base.protocol}//${base.host}/DeviceProperties/Control`;
}

function getLanIpForDevice(deviceControlUrl: string): null | string {
    const addresses = getLocalIpv4Addresses();
    if (addresses.length === 0) {
        return null;
    }
    try {
        const deviceOctets = new URL(deviceControlUrl).hostname.split('.');
        for (const addr of addresses) {
            const octets = addr.split('.');
            if (
                octets[0] === deviceOctets[0] &&
                octets[1] === deviceOctets[1] &&
                octets[2] === deviceOctets[2]
            ) {
                return addr;
            }
        }
    } catch {
        // Fall through to first non-internal IPv4 address.
    }
    return addresses[0] ?? null;
}

function getLocalIpv4Addresses(): string[] {
    const addresses: string[] = [];
    for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const iface of ifaces ?? []) {
            if (iface.family === 'IPv4' && !iface.internal) {
                addresses.push(iface.address);
            }
        }
    }
    return addresses;
}

function getRinconId(device: DlnaDevice): string {
    const match = /RINCON_[A-Za-z0-9]+/u.exec(device.id);
    return match ? match[0] : device.id.replace(/^uuid:/iu, '');
}

function parseDlnaDeviceXml(xml: string, location: string): DlnaDevice | null {
    let base: string;
    try {
        const baseUrl = new URL(location);
        base = `${baseUrl.protocol}//${baseUrl.host}`;
    } catch {
        return null;
    }

    const udn = extractXmlTag(xml, 'UDN') || location;
    const roomName = extractXmlTag(xml, 'roomName');
    const modelName = extractXmlTag(xml, 'modelName');
    const friendlyName = extractXmlTag(xml, 'friendlyName');

    let name: string;
    if (roomName && modelName) {
        name = `${roomName} (${modelName})`;
    } else if (roomName) {
        name = roomName;
    } else if (friendlyName && !friendlyName.startsWith('RINCON_')) {
        name = friendlyName;
    } else if (modelName) {
        name = modelName;
    } else {
        name = 'DLNA Renderer';
    }

    let controlUrl = '';
    let renderingControlUrl = '';
    const serviceRegex = /<service>([\s\S]*?)<\/service>/giu;
    let match: null | RegExpExecArray;
    while ((match = serviceRegex.exec(xml)) !== null) {
        const block = match[1] ?? '';
        const svcType = extractXmlTag(block, 'serviceType');
        const svcUrl = extractXmlTag(block, 'controlURL');
        if (!svcType || !svcUrl) {
            continue;
        }
        const fullUrl =
            svcUrl.startsWith('http://') || svcUrl.startsWith('https://')
                ? svcUrl
                : `${base}${svcUrl.startsWith('/') ? '' : '/'}${svcUrl}`;
        try {
            validateMusicServerOrigin(fullUrl);
        } catch {
            continue;
        }
        if (svcType === AV_TRANSPORT_URN) {
            controlUrl = fullUrl;
        } else if (svcType === RENDERING_CONTROL_URN) {
            renderingControlUrl = fullUrl;
        }
    }

    if (!controlUrl) {
        return null;
    }

    return {
        controlUrl,
        id: udn,
        location,
        name,
        renderingControlUrl: renderingControlUrl || controlUrl,
    };
}

function parseTimeToSeconds(raw: string | undefined): number {
    if (!raw) {
        return 0;
    }
    const match = raw.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.\d+)?$/u);
    if (!match) {
        return 0;
    }
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function rewriteLoopbackUrlForLan(rawUrl: string, deviceControlUrl: string): string {
    validateMusicServerOrigin(rawUrl);
    const parsed = new URL(rawUrl);
    const lowerHost = parsed.hostname.toLowerCase();
    if (
        lowerHost !== '127.0.0.1' &&
        lowerHost !== 'localhost' &&
        lowerHost !== '::1' &&
        lowerHost !== '[::1]'
    ) {
        return rawUrl;
    }
    const lanIp = getLanIpForDevice(deviceControlUrl);
    if (!lanIp) {
        return rawUrl;
    }
    parsed.hostname = lanIp;
    return parsed.href;
}

async function soapRequest(
    controlUrl: string,
    serviceType: string,
    action: string,
    bodyXml: string,
): Promise<string> {
    validateMusicServerOrigin(controlUrl);
    const envelope =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
        `<s:Body><u:${action} xmlns:u="${serviceType}">${bodyXml}</u:${action}></s:Body>` +
        `</s:Envelope>`;

    const response = await net.fetch(controlUrl, {
        body: envelope,
        headers: {
            'Content-Type': 'text/xml; charset="utf-8"',
            SOAPACTION: `"${serviceType}#${action}"`,
        },
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
    });
    const text = await response.text();
    if (!response.ok) {
        throw new Error(`UPnP ${action} failed with HTTP ${response.status}`);
    }
    return text;
}

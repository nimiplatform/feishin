import { installNimiElectronRuntimeBridge } from '@nimiplatform/kit/shell/electron/preload-cjs';
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

installNimiElectronRuntimeBridge({ contextBridge, ipcRenderer });

function subscribeIpc<T extends (...args: any[]) => void>(channel: string, cb: T): () => void {
    ipcRenderer.on(channel, cb);
    return () => {
        ipcRenderer.removeListener(channel, cb);
    };
}

const dlnaPlayer = {
    addGroupMember: (device: unknown) => ipcRenderer.invoke('dlna-group-add-member', device),
    cancelSpeedFile: (data: unknown) => ipcRenderer.send('dlna-cancel-speed-file', data),
    checkSpeedFile: (data: unknown) => ipcRenderer.invoke('dlna-check-speed-file', data),
    clearNextUrl: () => ipcRenderer.send('dlna-clear-next'),
    connect: (device: unknown) => ipcRenderer.invoke('dlna-connect', device),
    createSpeedProxy: (data: unknown) => ipcRenderer.invoke('dlna-create-speed-proxy', data),
    destroySpeedProxy: () => ipcRenderer.send('dlna-destroy-speed-proxy'),
    disconnect: () => ipcRenderer.invoke('dlna-disconnect'),
    disconnectPassive: () => ipcRenderer.invoke('dlna-disconnect-passive'),
    discover: () => ipcRenderer.invoke('dlna-discover'),
    getGroupState: () => ipcRenderer.invoke('dlna-group-get-state'),
    getPosition: () => ipcRenderer.invoke('dlna-get-position'),
    getSpeakerProperties: (deviceId: string) =>
        ipcRenderer.invoke('dlna-get-speaker-properties', deviceId),
    mute: (muted: boolean) => ipcRenderer.send('dlna-mute', muted),
    pause: () => ipcRenderer.send('dlna-pause'),
    play: () => ipcRenderer.send('dlna-play'),
    playUrl: (
        url: string,
        metadata: unknown,
        options?: { isMuted?: boolean; positionOffset?: number; seekTo?: number },
    ) => ipcRenderer.send('dlna-play-url', { metadata, url, ...options }),
    prepareSpeedFile: (data: unknown) => ipcRenderer.invoke('dlna-prepare-speed-file', data),
    removeGroupMember: (deviceId: string) =>
        ipcRenderer.invoke('dlna-group-remove-member', deviceId),
    seek: (seconds: number) => ipcRenderer.send('dlna-seek', seconds),
    setGroupMemberMute: (deviceId: string, muted: boolean) =>
        ipcRenderer.send('dlna-group-member-mute', { deviceId, muted }),
    setGroupMemberVolume: (deviceId: string, vol: number) =>
        ipcRenderer.send('dlna-group-member-volume', { deviceId, volume: vol }),
    setNextUrl: (url: string, metadata: unknown) =>
        ipcRenderer.send('dlna-set-next-url', { metadata, url }),
    setRadioMode: (enabled: boolean) => ipcRenderer.send('dlna-set-radio-mode', enabled),
    setSpeakerProperty: (deviceId: string, property: string, value: boolean | number) =>
        ipcRenderer.send('dlna-set-speaker-property', { deviceId, property, value }),
    stop: () => ipcRenderer.send('dlna-stop'),
    volume: (value: number) => ipcRenderer.send('dlna-volume', value),
};

const dlnaPlayerListener = {
    rendererCurrentTime: (cb: (event: IpcRendererEvent, time: number) => void) =>
        subscribeIpc('renderer-dlna-current-time', cb),
    rendererDlnaConnectPlayback: (cb: (event: IpcRendererEvent, info: unknown) => void) =>
        subscribeIpc('renderer-dlna-connect-playback', cb),
    rendererDlnaDiscoveryUpdate: (cb: (event: IpcRendererEvent, devices: unknown) => void) =>
        subscribeIpc('renderer-dlna-discovery-update', cb),
    rendererDlnaGroupMemberVolume: (cb: (event: IpcRendererEvent, payload: unknown) => void) =>
        subscribeIpc('renderer-dlna-group-member-volume', cb),
    rendererDlnaGroupState: (cb: (event: IpcRendererEvent, state: unknown) => void) =>
        subscribeIpc('renderer-dlna-group-state', cb),
    rendererDlnaPrevTrack: (cb: (event: IpcRendererEvent) => void) =>
        subscribeIpc('renderer-dlna-prev-track', cb),
    rendererDlnaToast: (cb: (event: IpcRendererEvent, payload: unknown) => void) =>
        subscribeIpc('renderer-dlna-toast', cb),
    rendererDlnaTrackEnded: (cb: (event: IpcRendererEvent, payload?: unknown) => void) =>
        subscribeIpc('renderer-dlna-track-ended', cb),
    rendererDlnaTransportState: (cb: (event: IpcRendererEvent, state: string) => void) =>
        subscribeIpc('renderer-dlna-transport-state', cb),
    rendererDlnaVolume: (cb: (event: IpcRendererEvent, volume: number) => void) =>
        subscribeIpc('renderer-dlna-volume', cb),
    rendererTrackEnded: (cb: (event: IpcRendererEvent, payload?: unknown) => void) =>
        subscribeIpc('renderer-dlna-track-ended', cb),
};

contextBridge.exposeInMainWorld('feishinNimiHost', {
    allowMusicServerOrigin: (serverUrl: string) =>
        ipcRenderer.invoke('feishin:allow-music-server-origin', { serverUrl }),
    credentials: {
        clearPassword: (serverId: string) =>
            ipcRenderer.invoke('feishin:credentials-clear-password', { serverId }),
        clearServer: (serverId: string) =>
            ipcRenderer.invoke('feishin:credentials-clear-server', { serverId }),
        getPassword: (serverId: string) =>
            ipcRenderer.invoke('feishin:credentials-get-password', { serverId }),
        getStatus: () => ipcRenderer.invoke('feishin:credentials-status'),
        loadAll: () => ipcRenderer.invoke('feishin:credentials-load-all'),
        set: (payload: {
            credential?: null | string;
            ndCredential?: null | string;
            password?: null | string;
            serverId: string;
        }) => ipcRenderer.invoke('feishin:credentials-set', payload),
    },
    dlnaPlayer,
    dlnaPlayerListener,
    onNimiSessionInvalidated: (cb: (payload: { reasonCode: string }) => void) =>
        subscribeIpc(
            'feishin:nimi-session-invalidated',
            (_event: IpcRendererEvent, payload: { reasonCode: string }) => cb(payload),
        ),
    syncMusicServerOrigins: (serverUrls: readonly string[]) =>
        ipcRenderer.invoke('feishin:sync-music-server-origins', { serverUrls }),
});

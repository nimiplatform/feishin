import { installNimiElectronRuntimeBridge } from '@nimiplatform/kit/shell/electron/preload-cjs';
import { contextBridge, ipcRenderer } from 'electron';

installNimiElectronRuntimeBridge({ contextBridge, ipcRenderer });

contextBridge.exposeInMainWorld('feishinNimiHost', {
    allowMusicServerOrigin: (serverUrl: string) =>
        ipcRenderer.invoke('feishin:allow-music-server-origin', { serverUrl }),
    syncMusicServerOrigins: (serverUrls: readonly string[]) =>
        ipcRenderer.invoke('feishin:sync-music-server-origins', { serverUrls }),
});

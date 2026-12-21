import { isFullElectronPreload } from '/@/renderer/utils/host-capabilities';

/**
 * Host-truthful `is-electron` shim.
 *
 * Upstream `is-electron` inspects `navigator.userAgent` for `"Electron"`, which falsely
 * returns `true` inside managed-web webviews where Feishin's upstream Electron preload
 * (`window.api`) is absent, while hardcoding `return false` breaks capability detection
 * whenever `window.api` IS exposed.
 *
 * Returning `isFullElectronPreload()` guarantees `window.api.*` is only accessed when
 * genuinely exposed, while Desktop Electron capabilities that work via Chromium Web APIs
 * (audio output device selection via `enumerateDevices`/`setSinkId`) or Nimi's native
 * desktop preload (`window.feishinNimiHost` for DLNA casting and OS-encrypted credentials)
 * are detected explicitly via `/@/renderer/utils/host-capabilities`.
 */
export default function isElectron(): boolean {
    return isFullElectronPreload();
}

/**
 * Nimi managed-web / web carrier shim for `is-electron`.
 *
 * Inside Nimi Home Desktop's managed-web webview, `navigator.userAgent` includes
 * `Electron`, which would cause upstream `is-electron` to return `true` even though
 * Feishin's native Electron preload (`window.api`) is not present. Returning `false`
 * ensures the web renderer never dereferences `window.api.*`.
 */
export default function isElectron(): boolean {
    return false;
}

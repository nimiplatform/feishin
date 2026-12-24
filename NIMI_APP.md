# Feishin

Feishin is a modern desktop music player for self-hosted **Navidrome**, **Jellyfin**, and **OpenSubsonic** libraries, enhanced with an **AI Music Studio** for curating mood playlists, writing album liner notes, generating custom square cover artwork, and collaborating with a local Navidrome app through Nimi Integrations.

## First steps

1. **Connect your local, LAN, or remote music server** - Add any `http://` or `https://` Navidrome, OpenSubsonic, or Jellyfin server URL (such as `http://127.0.0.1:4533` or `http://192.168.x.x:4533`) and sign in with your music server account to browse albums, artists, playlists, synced lyrics, and stream audio with Web Audio playback.
2. **Explore AI Music Studio on demand** - Open **AI Music Studio** from the welcome screen, sidebar, or app menu to curate themed tracklists, generate album liner notes, create playlist cover art, or discover and save playlists to your local Nimi **Navidrome** app.

## Two ways Feishin works with Navidrome

Feishin separates direct music streaming from Nimi cross-app library actions:

1. **Direct Music Server Streaming (Navidrome / OpenSubsonic / Jellyfin HTTP & HTTPS)**:
   - Configured in Feishin's **Add Server** dialog using your music server URL and server username/password.
   - Installed native desktop builds route traffic only to your explicitly configured `http://` and `https://` server origins with full byte-range (`206 Partial Content`) audio streaming, cover art loading, and Web Audio playback - no Nimi PC connection required.
2. **Nimi Integration (`io.github.nimiplatform.navidrome.library.v1`)**:
   - Available inside **AI Music Studio -> Local Navidrome (Nimi Integration)** and governed by permissions in **Nimi Home -> Integrations**.
   - Click **Check Local Navidrome via Nimi** to discover a running local Navidrome instance (`library.server_info` and `library.list_playlists`) and copy its loopback URL in one click, search scanned local tracks (`library.search`), or click **Save Playlist via Nimi Integration** to write an AI-curated playlist directly into Navidrome (`library.create_playlist`).

## AI models and permissions

- **Music server playback** requires only a reachable Navidrome, Jellyfin, or OpenSubsonic server.
- **AI Music Studio** requests your Nimi Runtime connection on demand when you trigger an AI or Integration action:
  - **Music Curator & Liner Notes (`curator`)**: required text model slot (`text.generate`) for playlist curation, track rationale, and liner notes.
  - **Playlist Cover Art (`artwork`)**: optional image model slot (`image.generate`) for custom square playlist covers.
  - **Navidrome Integration (`integration.consume`)**: mediated by Nimi Home Integrations when interacting with `io.github.nimiplatform.navidrome.library.v1`.

## Data handling, storage, and account isolation

- Under `app-owned-os-storage`, your configured music server metadata, playback preferences, cached lyrics (`localStorage` and IndexedDB), local AI Music Studio drafts, and the active music-server origin allowlist (`feishin-music-proxy-allowlist.json`) are stored inside Electron `userData` for **this PC's local OS user and Nimi host installation profile** - they are **not** isolated per Nimi account.
- Music server tokens and optional saved passwords are encrypted via OS-backed Electron `safeStorage` (`feishin-server-credentials.enc.json`) and are never written to `localStorage` or disk in plaintext. If OS credential encryption is unavailable on the device, server sessions remain in session-only memory and require signing in again after restart.
- When Nimi Runtime invalidates the session (such as signing out, switching a Nimi account, or a Runtime session reset), Feishin resets the renderer window to clear account-scoped Nimi state while preserving your machine-local music server settings and `safeStorage`-backed (or in-memory session-only) music server credentials in the main process. Disconnecting a music server clears that server's stored credentials, query cache, and proxy origin without disturbing your Nimi session.
- When you explicitly click **Save to Storage** or **Load from Storage** in AI Music Studio, only your saved curations, liner notes, and non-secret server bookmarks (server name, type, and URL - never passwords or session tokens) are synced to Nimi Runtime storage (`feishin/v1/studio.json`) under your connected Nimi account.
- Upstream analytics scripts and automatic GitHub update checks are disabled in this Nimi build.

## Limitations

- Audio playback uses the built-in Web / Web Audio engine (with OS audio output device selection), Jukebox mode, and native LAN DLNA casting; external local MPV binaries, FFmpeg DLNA speed transcoding, and Discord Rich Presence are not bundled.

## Help and source

- Report Nimi edition issues: [Nimi Issues](https://github.com/nimiplatform/nimi/issues)
- Upstream Feishin project (GPL-3.0): https://github.com/jeffvli/feishin

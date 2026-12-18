# Feishin

Feishin is a modern music player for self-hosted **Navidrome**, **Jellyfin**, and **OpenSubsonic** libraries, enhanced with an **AI Music Studio** for curating mood playlists, writing album liner notes, and designing custom playlist cover artwork.

## First steps

1. **Try AI Music Studio right away** - Open **AI Music Studio** from the welcome screen, sidebar, or app menu to curate a themed tracklist, explore album liner notes, or generate playlist cover artwork even before adding a music server.
2. **Connect your music server** - Add a Navidrome, Jellyfin, or OpenSubsonic server URL and account credentials to browse albums, artists, playlists, synced lyrics, and stream audio with Web Audio playback.

## Configuration and sign-in

- **Music server playback** requires your own reachable Navidrome, Jellyfin, or OpenSubsonic server. Server connections happen directly from the player to the server URL you configure.
- **AI Music Studio** uses your connected Nimi Runtime when you trigger a generation:
  - **Music Curator & Liner Notes (`curator`)**: required text model slot for playlist curation, track rationale, and liner notes.
  - **Playlist Cover Art (`artwork`)**: optional image model slot for generating custom square playlist covers.

## Data handling and storage

- Your music server list, playback preferences, and local AI Music Studio curations are stored locally in browser storage (`localStorage` and IndexedDB for cached lyrics).
- When you choose to save or load your AI Music Studio collection with Nimi Runtime storage, only your saved curations, liner notes, and optional non-secret server bookmarks (server name, type, and URL - never passwords or session tokens) are written to `feishin/v1/studio.json`.
- Upstream analytics scripts and automatic GitHub update checks are disabled in this Nimi build.

## Limitations

- Audio streaming uses the built-in Web / Web Audio and Jukebox players. Native desktop-only integrations such as local MPV binaries, OS media tray controls, and Discord Rich Presence are not included in the managed-web and web editions.
- Self-hosted servers accessed over HTTPS require valid CORS and TLS configuration when opened from a web browser.

## Help and source

- Report Nimi edition issues: https://github.com/nimiplatform/feishin/issues
- Upstream Feishin project (GPL-3.0): https://github.com/jeffvli/feishin

# Noterune Sync

Sync notes and attachments between Obsidian vaults through your own Noterune server.

Noterune Sync is an Obsidian plugin for self-hosted note synchronization. It compares files before syncing, keeps conflicting versions, and encrypts file names and contents on the device before anything is sent to the server.

Service website and account registration: https://noterune.nevop.site

## Requirements

- A running Noterune server account with HTTPS access. Register at https://noterune.nevop.site, or use your own deployment.
- A one-time device enrollment code from the server's web cabinet.
- The same 24-word master key (or legacy Base64 key) on all devices that share a vault.

The plugin is a companion client and does not work without a Noterune server.

## Installation

### Community plugins

Search for **Noterune Sync** in Obsidian: **Settings → Community plugins → Browse**.

### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Create the folder `.obsidian/plugins/bridge-sync/` inside your vault.
3. Copy the three files into that folder.
4. Restart Obsidian and enable **Noterune Sync** under Community plugins.

## Setup

1. Register or sign in at https://noterune.nevop.site, then open **Devices → Connect**, name the device, and create a one-time code.
2. In the plugin settings the default server address is `https://noterune.nevop.site` (change it if you use your own server), then choose **Enter code**.
3. Enter the code and compare the six-digit number shown in the plugin and on the website; approve the device in the cabinet.
4. On the first device create a master key of 24 words (**Create 24 words**) and store it offline. On other devices import the same words or the QR code.
5. Run **Bridge Sync: Compare files** and review the list before the first synchronization.
6. Enable **Auto-sync** after checking a test note on two devices.

The master key is stored in the plugin's local `data.json`. Do not copy `data.json` between devices; transfer only the master key. Account password recovery cannot restore the master key.

## Synchronization behavior

- Files up to 16 MiB and up to 10,000 paths are supported. Hidden folders, `.obsidian`, plugins, and trash are not synchronized.
- Text files (`.md`) are updated atomically. Existing binary attachments are never overwritten silently: the incoming version is saved as a separate conflict copy.
- Deletions are enabled by default. Local files are moved to the vault `.trash`; the server removes its record without an archive. Deletion synchronization can be turned off per device in settings.
- Deletions made while deletion sync is off are remembered locally and are not downloaded back after reconnecting.
- Concurrent edits are resolved deterministically on all devices: the version with the greater SHA-256 wins, and the losing version is preserved once as `name (conflict-hash).ext`.
- A concurrent edit and deletion pauses synchronization for that path instead of restoring or overwriting the file.
- Server identity changes and revision rollbacks stop synchronization.

## Security and privacy

- File paths and contents are encrypted with AES-256-GCM using a key derived from the 24-word master key.
- Devices authenticate with individual random 256-bit keys. The server stores only their SHA-256 hashes.
- The server can see account names, device names, object counts, sizes, and exchange times, but not note names or contents.
- The plugin sends no telemetry and makes no network requests except to the server address you configure.
- This implementation has not been independently audited. See the server's `SECURITY.md` for the threat model.

## Development

Requires Node.js 24.

```bash
npm ci
npm run build
npm test
```

`npm run build` creates `main.js` in the project root and copies the build into `../dist/bridge-sync` when used inside the full Noterune repository.

## License

MIT. See [LICENSE](LICENSE).

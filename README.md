# NyaAnime

NyaAnime is a Windows desktop app for finding anime releases, streaming torrents
while they download, and saving selected episodes for offline viewing.

## Download

Download the latest `Nyaanime-Setup-*.exe` from
[GitHub Releases](https://github.com/Sandicuss/Nyaanime/releases/latest) and run
the installer. The installed app does not require Node.js, npm, or a separate
development server.

The current Windows builds are unsigned, so Microsoft Defender SmartScreen may
show an “unrecognized app” warning. A code-signing certificate can remove that
warning in future releases.

## Features

- AniList search, recent releases, schedules, anime details, and episode lists
- AnimeTosho release lookup with AniZip mapping and Nyaa RSS fallbacks
- Torrent streaming with seeking, subtitles, download progress, speed, and peer
  statistics
- Episode and batch downloads with pause, resume, cancellation, and speed limits
- Automatic update checks with release notes and choices to download, skip, or
  install later
- A packaged Windows installer with desktop and Start Menu shortcuts

## Technologies

- [Electron](https://www.electronjs.org/) for the desktop application
- [React](https://react.dev/) and [Vite](https://vite.dev/) for the interface
- [WebTorrent](https://webtorrent.io/) for BitTorrent metadata, streaming, and
  downloads
- FFmpeg and FFprobe through `ffmpeg-static` and `ffprobe-static` for media and
  subtitle inspection
- `electron-builder` and `electron-updater` for Windows installers and GitHub
  Releases updates
- Node's built-in test runner and ESLint for automated checks

## External APIs and feeds

NyaAnime reads metadata and release information from:

- [AniList GraphQL API](https://anilist.gitbook.io/anilist-apiv2-docs/)
- Zenshin mapping API
- [AniZip API](https://github.com/MALSync/ani.zip)
- [AnimeTosho feed API](https://feed.animetosho.org/)
- [Nyaa](https://nyaa.si/) RSS feeds as a fallback

These are third-party services. Availability, results, and rate limits are
controlled by their respective operators.

## Development

Requirements:

- Node.js 22.12 or newer
- npm
- Windows for creating the NSIS installer

Install dependencies:

```powershell
npm install
```

In one terminal, run the Vite server:

```powershell
npm run dev
```

Then launch Electron in a second terminal:

```powershell
npm run electron
```

Useful commands:

```powershell
npm run check
npm run pack
npm run dist:win
```

`npm run dist:win` writes the installer, update metadata, and unpacked app to the
ignored `release/` directory.

## Releases and updates

The release workflow runs when a version tag such as `v0.1.0` is pushed. The tag
must match the version in `package.json`. GitHub Actions checks the project and
publishes the installer, blockmap, and `latest.yml` update metadata.

Installed builds check GitHub Releases shortly after launch and every four
hours. Updates never download or restart the app without the user's choice. The
updater needs anonymously accessible GitHub Releases, so it will begin working
for normal users after this repository is public. Never put a GitHub access
token in the application.

## Contributing

Issues, suggestions, and pull requests are welcome. If you find a bug or have an
idea, feel free to [open an issue](https://github.com/Sandicuss/Nyaanime/issues).
If you would like to improve the code, open a pull request and it will be
reviewed by the repository owner or a collaborator.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the suggested workflow.

## Legal

NyaAnime is a software tool and does not host or supply media. Use it
responsibly and follow any laws that apply to you.

The source code is released under the very permissive
[0BSD license](LICENSE). Anyone may use, copy, change, or distribute it for any
purpose, with or without payment. The software is provided without warranty.

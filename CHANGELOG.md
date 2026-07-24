# Changelog

All notable changes to NyaAnime are documented here.

## [0.1.1] - 2026-07-24

### Added

- Custom video controls with timeline hover timestamps
- Five-second backward and forward seeking with the arrow keys
- Automatic peer rediscovery for stalled playback and downloads

### Fixed

- Embedded subtitles now continue loading across the full video
- Fully downloaded files can prepare subtitles independently of the browser buffer
- Release availability now uses verified live tracker counts instead of stale reported values

### Improved

- Missing subtitle segments pause briefly for recovery instead of disappearing
- Release cards clearly distinguish verified live availability from unverified results

## [0.1.0] - 2026-07-23

### Added

- Windows installer with desktop and Start Menu shortcuts
- Optional GitHub Releases update checks with release notes
- Torrent playback and file downloads with progress and peer statistics
- AniZip and Nyaa fallback release searches
- Subtitle appearance controls and embedded subtitle extraction

### Improved

- Seeking and buffering behavior for slower torrents
- Cleanup when leaving playback or switching torrents
- Torrent fetch failures now appear in the interface
- Episode torrent results can be refreshed

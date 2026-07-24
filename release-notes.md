# NyaAnime 0.1.3

This release adds selective batch downloads and improves background streaming
and in-app updates.

- Open a centered file picker when selecting a batch torrent.
- Choose any combination of files with search, Select All, Select None, file
  sizes, and a selected-total summary.
- Download selected batch files through one torrent connection with combined
  progress, pause, resume, cancel, and recovery behavior.
- Keep the full active video downloading while the app is in the background,
  independently of the browser player's current read requests.
- Restore full-file torrent demand and peer discovery after returning to the
  app or after a transfer stalls.
- Center update prompts, keep long release notes scrollable, and prevent the
  same update from being announced repeatedly.
- Harden release publishing so parallel artifact uploads reuse one GitHub
  release.

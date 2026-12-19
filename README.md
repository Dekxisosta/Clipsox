<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Clipsox logo">

# Clipsox

**Save YouTube videos and music, play them, and edit sound, all in one Windows app.**

[![Version](https://img.shields.io/github/package-json/v/Dekxisosta/Clipsox?style=flat-square&label=version&color=232428)](package.json)
[![License](https://img.shields.io/github/license/Dekxisosta/Clipsox?style=flat-square&color=232428)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows-232428?style=flat-square)
[![Tauri](https://img.shields.io/badge/Tauri-2-232428?style=flat-square&logo=tauri&logoColor=white)](https://v2.tauri.app)
[![Rust](https://img.shields.io/badge/Rust-2021-232428?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org)
![JavaScript](https://img.shields.io/badge/JavaScript-no_framework-232428?style=flat-square&logo=javascript&logoColor=white)
[![yt-dlp](https://img.shields.io/badge/powered_by-yt--dlp-232428?style=flat-square)](https://github.com/yt-dlp/yt-dlp)
[![Last commit](https://img.shields.io/github/last-commit/Dekxisosta/Clipsox?style=flat-square&color=232428)](https://github.com/Dekxisosta/Clipsox/commits)
[![Issues](https://img.shields.io/github/issues/Dekxisosta/Clipsox?style=flat-square&color=232428)](https://github.com/Dekxisosta/Clipsox/issues)

[Features](#features) · [Build it](#build-it) · [Where things are](#where-things-are) · [Contributing](CONTRIBUTING.md)

</div>

> [!IMPORTANT]
> Only save videos you own or have permission to save. You're responsible for following YouTube's terms and the law where you live. Clipsox isn't connected to or endorsed by YouTube.

## Features

| | |
|---|---|
| **Download** | Search or paste links. Video as MP4, MKV, WebM or GIF; audio as MP3, M4A, Opus, FLAC or WAV. Playlists, trimming, subtitles, live recording, presets and a queue that can wait until later. |
| **Follow** | Keep up with channels and playlists, and optionally save new uploads by themselves. |
| **Library and player** | Playlists, favorites, history, shuffle, repeat and speed. Default, theater, mini, pop-out and full screen views. Synced lyrics and subtitles. Plays GIFs too. |
| **Editor** | Layer tracks, record a microphone or the computer's sound, add effects, and export the mix. |
| **Joiner** | Join songs into one MP3, with trimming, fades, pitch and silence removal. |
| **Tools** | Convert, cut, compress to a size, and make, trim and shrink GIFs. |

> [!NOTE]
> Following, schedules and automatic downloads only happen while Clipsox is running. "Keep running when I close the window" in Settings keeps it going by the clock.

## Build it

There's no ready-made download yet, so Clipsox has to be built. You need Windows, [Node.js](https://nodejs.org), [Rust](https://rustup.rs) and the [Visual C++ build tools](https://v2.tauri.app/start/prerequisites/#windows).

Install yt-dlp, which brings ffmpeg and deno with it:

```powershell
winget install yt-dlp.yt-dlp
```

Then, in a new terminal:

```powershell
git clone https://github.com/Dekxisosta/Clipsox.git
cd Clipsox
npm install
npm run dev
```

To make an installer, which ends up in `src-tauri/target/release/bundle`:

```powershell
npm run build
```

The first run copies `yt-dlp`, `ffmpeg`, `ffprobe` and `deno` from your PATH into `src-tauri/bin`. Delete that folder to pick up newer versions.

> [!TIP]
> If the build fails with `LNK1104`, the folder path is too long for Windows. Move the project somewhere shorter, such as `C:\dev\clipsox`.

> [!WARNING]
> The installer contains ffmpeg, which may be under the GPL. If you give an installer to other people, include ffmpeg's licence and say where its source can be found.

## Where things are

The backend is Rust, in `src-tauri/src`:

| File | What it does |
|---|---|
| `main.rs` | What the interface can call, the tray icon, updates |
| `ytdlp.rs` | yt-dlp's arguments and output |
| `jobs.rs` | Running, pausing and saving downloads, and recording live streams |
| `media.rs` | Converting, compressing, GIFs, joining, waveforms, lyrics tags |
| `files.rs` | Deleting (to the Recycle Bin), renaming, song details, subtitles |
| `studio.rs` | The editor's sounds, effects, mixing and projects |

The interface is plain HTML, CSS and JavaScript modules, in `ui`:

| Files | What they do |
|---|---|
| `app.js`, `nav.js`, `settings.js`, `util.js` | Startup, pages, settings, shared helpers |
| `find.js`, `preview.js`, `options.js`, `presets.js`, `downloads.js`, `saved.js` | The Download page |
| `follow.js`, `lyrics.js` | Followed channels, and finding lyrics |
| `library.js`, `files.js`, `shelf.js` | Saved files, what can be done to them, favorites, playlists and history |
| `player.js`, `words.js`, `sound.js` | The player, its lyrics and subtitles, its sound presets |
| `editor.js`, `recorder.js` | The multitrack editor |
| `joiner.js`, `tools.js`, `wave.js` | The joiner, the tools, and waveforms for both |
| `roll.js`, `dialogs.js`, `backup.js` | Scrolling titles, small questions, backups |

`extension` is a button for Chrome, Edge and Brave that sends videos to Clipsox. It ships with the app; Settings > Browser button shows how to add it.

## If downloads start failing

YouTube has probably changed something. Update yt-dlp from **Settings > Updates**.

## Privacy

Clipsox has no accounts and no tracking of its own. It connects to YouTube for searches, previews and downloads, and to [lrclib.net](https://lrclib.net) when you look for lyrics, which sends the song's title and artist.

## Turning on automatic updates

They're off until the app has somewhere online to get them from.

1. Run `npx tauri signer generate -w clipsox.key`.
2. In `src-tauri/tauri.conf.json`, set `bundle.createUpdaterArtifacts` to `true`.
3. Build with these set:

   ```powershell
   $env:CLIPSOX_UPDATE_URL = "https://github.com/Dekxisosta/Clipsox/releases/latest/download/latest.json"
   $env:CLIPSOX_UPDATE_KEY = "the contents of clipsox.key.pub"
   $env:TAURI_SIGNING_PRIVATE_KEY = "clipsox.key"
   npm run build
   ```

4. Upload the installer and a `latest.json` ([format](https://v2.tauri.app/plugin/updater/#static-json-file)) to a release. For each new version, raise `version` in `tauri.conf.json` first.

> [!CAUTION]
> Never share or commit `clipsox.key`. Anyone who has it can sign updates, and losing it means installed copies can't be updated.

## Built with

[Tauri](https://tauri.app), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [FFmpeg](https://ffmpeg.org), [Deno](https://deno.com), [Lofty](https://github.com/Serial-ATA/lofty-rs) and [LRCLIB](https://lrclib.net).

## License

[MIT](LICENSE). The tools an installer includes, such as yt-dlp and FFmpeg, keep their own licenses.

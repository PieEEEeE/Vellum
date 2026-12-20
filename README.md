# Vellum

**Vellum** is an offline-first Android ebook and audiobook reader powered by an embedded **Rust** core (`axum` + `tokio` + `lopdf` + `zip` + `quick-xml`) compiled to native JNI (`arm64-v8a` and `x86_64`) with a minimal editorial UI.

## Features
- **Formats Supported**: EPUB (with inline images, covers, `<svg>` covers, `<figcaption>`, and lightbox zoom), PDF (native Android `PdfRenderer` Original PDF view + text-reflow mode, pinch-to-zoom, margin auto-crop, single-page/scroll modes), DOCX, and Audiobooks (`.m4b`, `.m4a`, `.mp3`, `.ogg`, `.opus`, `.flac`, `.wav`, `.aac`, `.webm` with chapter parsing, multi-track support, sleep timer, playback speed, lock-screen `MediaSession` controls, and floating mini-player).
- **Offline-First Reading & Read-Aloud**: 100% offline library, exact progress & view-mode persistence, bookmarks with editable notes, custom shelves/groups, night brightness dimmer, and native offline Android Text-to-Speech (TTS) with live paragraph highlighting.
- **Public-Domain Discover Tab**: Browse and 1-tap import free public-domain ebooks and audiobooks from Project Gutenberg, Standard Ebooks, Open Library, LibriVox, and custom OPDS catalogs (with graceful offline detection).
- **Google Drive Cloud Sync**: Optional two-way OAuth 2.0 (PKCE) sync storing reading/listening progress, bookmarks & notes, groups, preferences, and optional book/audiobook files in your private `Vellum Sync` Drive folder.
- **In-App GitHub Release Updates**: Checks `PieEEEeE/Vellum` releases automatically when online and shows a discreet top update bar letting you view release notes, install the new APK directly in-app, or stay on your current version.

## Building on Windows

### Prerequisites
- Rust toolchain with Android targets:
  ```powershell
  rustup target add aarch64-linux-android x86_64-linux-android
  ```
- Android SDK (Platform, Build-Tools, NDK) and JDK 17+

### Build Signed APK
```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build-android.ps1
```
This compiles the Rust core for `arm64-v8a` and `x86_64`, compiles Android resources and Java sources, aligns, signs, and outputs `Vellum.apk`.

### Run Rust Tests
```powershell
cargo test --manifest-path .\rust\Cargo.toml
```

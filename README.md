<img src="assets/crab-mark.svg" alt="" width="72" align="left" hspace="12" vspace="4">

# Crab

A lightweight screen capture and annotation tool: as small as Greenshot, with
annotation closer to Snagit — numbered step badges, clean blur, QR and barcode
scanning — and a history that lets you reopen an old capture and keep editing it.

Written to take the tedium out of writing things up, and free for anyone to use
under the MIT licence.

Built with [Tauri 2](https://tauri.app) (Rust + system WebView, so the bundle
stays a few megabytes rather than a few hundred) and
[Konva](https://konvajs.org) for the canvas.

## Status

Working on macOS. Windows support is written but has never been compiled — the
CI workflow here is what will prove it, and the first few runs are expected to
fail.

## Features

- Region and full-screen capture, with a global hotkey you can rebind
- Arrow, box, highlighter, text that wraps in a box you drag and can sit on an opaque plate, auto-numbering step badges, blur / pixelate
- Crop and cut-out that work like Paint, but non-destructively
- Read text out of a capture with the OS's own OCR, shown for review before copying — no upload, nothing bundled (macOS; Windows to follow)
- Undo/redo, multi-select, copy/paste of objects between captures
- Auto-saving history you can reopen and keep editing
- Enhance a small capture (upscale + sharpen) to read it
- Export to PNG or copy straight to the clipboard

## Non-destructive by design

The original PNG is never modified. Annotations live beside it as JSON, so a
capture from last month reopens as editable objects rather than baked-in pixels.
Flattening happens only on export.

See [SPEC.md](SPEC.md) for the architecture and the parts most likely to break.

## Development

```sh
npm install
npm run tauri dev     # fast iteration, but see the note below
npm run dev:app       # build and run a real .app - needed for screen capture
```

macOS needs **Screen Recording** permission (System Settings → Privacy &
Security → Screen & System Audio Recording). Without it macOS returns the desktop
wallpaper with every window missing, rather than an error — the app detects this
and offers a link to the right settings pane.

**`tauri dev` cannot hold that permission.** It runs the bare binary from
`target/debug`, which has no `Info.plist` and is linker-signed with a hash of its
own contents, so macOS has nothing stable to attach the grant to: the app never
appears in the permission list, and whatever access it has is inherited from the
terminal that launched it.

Use `npm run dev:app`. It bundles the app and signs it with a code-signing
certificate, which is what makes the grant stick — an ad-hoc signature's
designated requirement is `cdhash H"..."`, a hash of the binary itself, so every
rebuild looks like a different application and the permission is silently lost.
Signing with a certificate (an Apple Development one is enough; it need not be a
Developer ID) gives a requirement based on the identifier instead, which survives
rebuilds. The script prints the requirement it produced, and falls back to ad-hoc
with a warning if no certificate is installed.

Grant the permission once after the first signed build. If an earlier unsigned
build already left an entry, clear it first:

```sh
tccutil reset ScreenCapture io.github.jakkapan.crab
```

Permission is granted per binary, so a debug build, a release build and the test
harness each need it separately.

```sh
npx tsc --noEmit                                       # frontend typecheck
cd src-tauri && cargo test                             # unit tests
cd src-tauri && cargo test -- --ignored --nocapture    # live capture + permission check
```

## Releasing

Tag a version and GitHub Actions builds the installers and opens a draft release:

```sh
# bump "version" in src-tauri/tauri.conf.json and package.json to match
git commit -am "Release v0.2.0"
git tag v0.2.0
git push --follow-tags
```

Each Windows release carries two things: the `.msi` installer, and
`Crab-<version>-x64.exe` for machines where installing is not an option — the
whole app in one file, run from wherever it is put, no admin rights. Both keep
captures in `%USERPROFILE%\Pictures\Screenshots\Crab` unless another folder is
chosen in Settings, so they share one library. The portable build is
why the licence notices are `include_str!`'d into the binary rather than shipped
beside it: a single file people copy on its own has to carry them.

Both need the Edge WebView2 runtime, which Windows 11 and any up-to-date Windows
10 already have.

Building the portable one by hand, on a Windows machine:

```sh
npm run build:portable                 # → src-tauri/target/portable/Crab-<version>-x64.exe
npm run build:portable -- --skip-build # take the exe from an existing tauri build
```

There is no cross-compiling it from macOS: `xcap` and WebView2 both need the
MSVC toolchain. Run the **Build installers** workflow from the Actions tab
instead — it uploads the portable `.exe` next to the `.msi`.

## Licence

Crab is MIT — see [LICENSE](LICENSE). Free to use, modify and redistribute,
commercially included; the only condition is that the copyright and permission
notice come with it.

Its dependencies keep their own licences, and several of those are conditional:
`xcap` and `tao` are Apache-2.0, whose section 4 requires a copy of the licence
to reach every recipient, and MIT itself requires its notice to travel with the
binary. So the full text of every licence is generated from the real dependency
graph into [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), bundled inside the
app, and readable from the About window.

Regenerate it whenever a dependency changes:

```sh
npm run notices
```

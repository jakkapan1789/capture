# Capture — lightweight screen capture & annotation

Greenshot-light, Snagit-good annotation, with a re-editable history gallery.

Developed on macOS (Apple Silicon), targeting Windows. Everything compiles and runs
on macOS today; Windows-specific concerns are marked `TODO(windows):` in the source
and get one focused validation pass later.

## Architecture

Responsibilities are split hard down the middle:

| Rust backend | Web frontend |
| --- | --- |
| Screen capture | All annotation |
| Saving files | Canvas editing (Konva) |
| History storage | Export/flatten |

The frontend never touches an OS API and the backend never knows what an arrow is.
Annotation is the bulk of the app, and this split means it develops entirely on a Mac.

```
src-tauri/src/
  capture/
    mod.rs         ScreenCapture trait, coordinate-space contract, factory
    xcap_impl.rs   current backend (macOS + Windows)
    windows.rs     placeholder for a native Windows.Graphics.Capture backend
  storage.rs       gallery: PNG + thumbnail + annotation JSON
  commands.rs      the entire IPC surface
src/
  lib/types.ts     annotation model
  lib/ipc.ts       typed wrappers over invoke()
  editor/          Konva stage, tools, shapes
  overlay/         fullscreen region-selection window
  gallery/         history strip
```

## The two things most likely to break

### 1. Coordinate spaces

Two spaces, and mixing them is the easiest way to break this app:

- **Logical** ("CSS") pixels — what the webview reports for mouse drags.
- **Physical** pixels — what a captured image actually contains.

Everything crossing IPC is *logical, in virtual-desktop coordinates*. Everything
inside a `Capture` is *physical*. Conversion happens once, in `xcap_impl`.

This is not just a Windows problem. The dev machine is a 2× Retina display, so it
surfaces immediately — `crops_a_region_at_physical_resolution` asserts that a
200×100 logical drag yields a 400×200 pixel image.

**`xcap` does not report geometry in a consistent unit across platforms:**

| | `monitor.width()` / `x()` | Source |
| --- | --- | --- |
| macOS | logical points | `CGDisplayBounds` |
| Windows | physical pixels | `DEVMODE.dmPelsWidth` |

`logical_geometry()` normalizes both to logical. For the same reason we do **not**
use `xcap::Monitor::capture_region` — its arguments are logical points on macOS and
physical pixels on Windows. Region capture is "grab the whole monitor, then crop
with the `image` crate", which keeps one code path and one set of units.

**Tauri's own geometry is not consistent either, and on macOS it does not even
agree with itself.** tao reports the cursor as points × the *primary* display's
scale, a monitor's position as points × *that* monitor's scale, looks monitors
up by point against bounds in plain points, and converts `set_position` through
the scale of whichever screen the window is on at that moment. On one display, or
several with the same scale, every one of those happens to line up; with a 2×
built-in display and a 1× external one they do not, and the picker cropped the
built-in screen for a region dragged on the external one.

So the region picker takes no geometry from Tauri on macOS. `cursor_logical`
undoes tao's conversion exactly (dividing by the primary display's scale),
`xcap` picks the monitor from that logical point and grabs it, and the picker
window is placed at birth from *that frame's* logical bounds - one source for
which screen, what it shows, and what gets cut. Windows keeps placing the window
in physical pixels, which is what its window manager speaks. `capture_region`
also refuses to crop a pending frame that does not contain the drag, and grabs
the right monitor instead: a crop from the wrong frame clamps rather than fails,
so without the check a wrong screen comes back with no error.

The crop scale is derived empirically (`image.width() / logical_width`) rather than
read from `scale_factor()`, so scaled display modes where the ratio isn't a clean
2.0 still crop correctly.

### 2. Non-destructive editing

The original PNG and the annotation JSON live side by side and the PNG is never
modified. Flattening happens only on export, in the frontend. Reopening a history
item rehydrates fully editable objects.

Blur is the clearest example: a blur region is not a grey box painted over the
screenshot, it is a *second copy of the screenshot*, cropped to the region, with a
Konva filter applied. Move it and it re-samples what is now underneath.

Annotation coordinates are in **image pixel space** — the physical pixels of the
PNG, not screen or CSS pixels. The stage is scaled to fit the viewport, so the same
numbers stay correct at any window size, and export at full resolution is just
`pixelRatio: 1 / viewScale`.

## Crop, cut-out and pasted images

**Crop is stored, never applied.** It lives in the annotation JSON as a single
`crop` object; the PNG on disk keeps every pixel. The content layer is offset by
`-viewport.x/-viewport.y`, so cropping changes what the stage shows without
touching one stored coordinate — and a crop can be widened again or removed
weeks later. While the crop tool is active the stage deliberately shows the
*whole* image, because you cannot re-grow a crop you are not allowed to see
outside of.

Two kinds of image object, one component (`ImageObject`):

| Source | Pixels | Survives reload |
| --- | --- | --- |
| `capture` (Cut tool) | a rectangle into a screenshot, by capture id | yes — it's just coordinates |
| `external` (clipboard paste, Cmd+V) | in memory for this session | no — flattened at export |

A `capture` source carries the **id of the capture it came from**, not just a
rectangle. Without it a cut-out means "this rectangle of whatever is open", so
copying one into a different capture silently re-cut the new picture at the same
coordinates. When a piece points at another capture, the editor loads that
image and hands it to `ImageObject`.

`persistableAnnotations()` drops `external` images before every write. Persisting
them would rehydrate as blank objects, since the JSON has no pixels to point at.

## Two sizing rules that look similar but are opposites

**Display zoom** never exceeds `1 / scaleFactor`. A capture is stored in physical
pixels, so showing a 2× capture at 1:1 renders everything at double its real
on-screen size. `naturalScale` shows it exactly as it looked on screen.

**Text size is stored in logical pixels** and multiplied by `unit` at render — the
only measurement in the model that is not in image pixels. Picking "16" therefore
means the same thing on every capture, instead of silently doubling on Retina.
Colour and size are user-controlled from the toolbar; the last choice becomes the
default for the next shape.

Everything else (arrow stroke, badge radius) still scales with DPI, because those
have no user-facing number to be surprised by.

## Undo/redo

Whole-list snapshots in a `useReducer`, not diffs — captures hold tens of
annotations, not thousands, so simplicity beats the bytes. The reducer is pure, so
StrictMode's double-invocation is harmless.

The interesting problem is **granularity**. A single user gesture calls `update()`
many times: dragging a multi-selection moves every follower, and picking a colour
recolours the whole selection. Snapshotting per call would make one drag cost five
undo presses.

Everything one event handler does runs in a single microtask, so a checkpoint flag
cleared via `queueMicrotask` collapses a gesture into exactly one undo step. A
transform that returns the same array (a rejected step reorder, a no-op edit) is
detected by identity and does not consume a step at all.

## The region is cut from a frame taken *before* the overlay appears

The selection overlay dims the screen. Grabbing the screen after hiding it and
waiting a fixed delay bakes that dimming into the screenshot whenever the
compositor has not caught up — which is exactly what happened on Windows, where
it is slower than on macOS.

So `show_region_overlay` grabs the monitor first and parks the frame in
`AppState::pending_frame`; `capture_region` crops that frame rather than
grabbing again. The race is removed instead of out-waited, and the selection now
shows the screen as it was when you started, which is also what every other
capture tool does.

### The picker paints that frame instead of showing the live screen through it

Cutting from a frame the picker could not show made the two disagree. On Windows
the overlay taking focus closes any open context or Start menu, so capturing one
meant dragging over a screen where the menu had already vanished and then
getting a result that contained it — right answer, unusable aim.

So the frame is PNG-encoded when the overlay opens (`AppState::pending_frame_png`),
read once by the picker over `read_pending_frame`, and drawn as its backdrop.
The scrims dim *that*, and the selection rectangle shows exactly the pixels the
crop will take. Both buffers are released together by `drop_pending_frame` when
the selection ends, in whichever way it ends.

The window is **not** held back until that image has been painted. Creating it
hidden and letting the frontend reveal it once the frame was decoded — the same
reveal the main window does — was tried, and the picker then never appeared at
all: the webview boots and runs (it asks for the frame) but the reveal never
completes in a window that has never been on screen, and even a Rust-side
`show()` a second and a half later left `is_visible()` false. The hotkey did
nothing, which is a far worse failure than the flicker it was avoiding.

So the window is shown at creation, as it always was, and the frame lands a
moment later *under* the scrim that already covers the whole screen — dimmed
grey first, then the frozen shot, never a clear view of the live desktop. What
the main window can do at startup, this window cannot; the difference is not
worth a second attempt.

## Plugin calls are gated, and the gate is checked

Tauri v2 requires a capability entry for every plugin command. A missing one is
invisible until the moment it is used: the import type-checks, and the headless
harness stubs `invoke` so no capability is consulted. `clipboard-manager:
allow-write-image` was granted and `allow-write-text` was not, which made the OCR
tool look broken when recognition had actually succeeded and only the copy at the
end of it was refused.

`scripts/check-capabilities.mjs` runs as part of `npm run build` and fails if the
frontend calls something ungranted. An unrecognised import is also an error, so a
new plugin call cannot slip past by not being in the map.

## Reading text out of a capture

The OCR tool drags a region and shows what it read, the same gesture as Cut. It reads the **rendered** region, not the stored PNG - via the same
`rasterizeRegion` - which matters for more than convenience: reading the
original pixels would let it see straight through a blur that was put there to
hide something.

The result is **shown, not copied**. Recognition is good but not perfect, and a
misread heading handed straight to the clipboard is only discovered after it has
been pasted somewhere. The dialog is editable and Copy sends whatever is in the
box, so a stray character is fixed where it is noticed rather than in the
document it lands in. The text is focused and selected on open, so Cmd+C still
takes the whole thing without touching the mouse.

Recognition is whatever the OS provides, behind a `TextRecognizer` trait for the
same reason capture is. macOS uses **Vision**; Windows will use
**`Windows.Media.Ocr`**, the engine PowerToys Text Extractor uses. Both ship with
the operating system, so there is nothing to bundle and nothing leaves the
machine - which matters more here than usual, since screenshots are exactly the
kind of thing that should not be uploaded to be read. A bundled engine like
Tesseract would have added 15-25MB and a model file to an app whose size is the
reason it is Tauri at all.

Three settings are measured rather than assumed, on real captures and on the
`ocr-sample.png` fixture:

**`accurate`, never `fast`.** `fast` is roughly 4x quicker (13-28ms against
80-96ms) but never reports a confidence above 0.50, so there is no way to tell
its real text from its noise.

**English only.** Not merely simpler - *more accurate*. The same fixture reads at
confidence 1.00 with `["en-US"]` and 0.50 with `["th-TH", "en-US"]`, because the
engine has to decide between the languages. It also removes the Windows risk
entirely: en-US is present on effectively every install, so no language pack is
needed.

**Lines below 0.5 confidence are dropped.** At `accurate` with one language,
genuine text comes back at 0.90-1.00 while icons and window chrome misread as
text land near 0.30 ("WURe CK"). The threshold sits in the gap between them.

Recognition runs on a blocking thread: ~100ms would otherwise stall the event
loop that is drawing the selection the user just made.

## Scanning a barcode is the mirror image of that decision

The Scan tool drags a region exactly like OCR, rasterises it through the same
`rasterizeRegion` for the same privacy reason, and shows the payload in the same
review dialog. Everything below the surface is the opposite.

**It lives in the frontend, not in Rust.** The OCR argument - "call what the OS
already ships, bundle nothing" - has no Windows counterpart for barcodes.
`Windows.Media.Ocr` has no equivalent that decodes a symbol out of a bitmap;
`Windows.Devices.PointOfService` drives scanner hardware and camera profiles, not
images in hand. macOS does offer `VNDetectBarcodesRequest`, but taking it would
buy a platform split whose Windows half still has to bundle a decoder - two
implementations to maintain and verify for one feature.

Since a decoder must be bundled either way, it is bundled where the pixels
already are. `zxing-wasm` decodes straight from the canvas's `ImageData`: no IPC
hop, no PNG encode, no capability, and - the point - **no platform-specific code
at all**, so there is nothing here that behaves differently on Windows.

**The wasm must be located locally.** `zxing-wasm` defaults to resolving its own
`.wasm` to a jsDelivr URL at runtime. Left alone, scanning would fail on any
machine that is offline, and an app whose premise is that screenshots never leave
the machine would be calling out to a CDN to open one. `src/lib/barcode.ts`
imports the file with Vite's `?url` and overrides `locateFile`; verified in a
headless-Chrome harness that throws on any request containing `jsdelivr` and
still decodes, having fetched only `/assets/zxing_reader-*.wasm`.

The module is loaded with a dynamic `import()`, so the ~37KB of glue and the
~1MB of wasm stay off the editor's startup path - most sessions never scan
anything. `tryHarder` is on: a capture is one sharp, square-on frame rather than
a camera feed, so the slow path costs one decode and buys codes that are small
on screen or sitting on a tinted background.

## A cut is not committed until it is moved

A cut-out carries no drop shadow at all. It is a piece of the capture that has
been moved, not something laid on top of it, and a shadow around it made a
rectangle look stuck on rather than cut out - on a fresh cut, sitting exactly
over its own hole, it read as a smudge. Pasted images keep theirs, because those
genuinely did come from somewhere else.

A piece starting exactly over the hole it left also decides what happens when you
click away from one. A piece still
sitting on its own hole is showing the picture back to itself: nothing has been
achieved, but the capture now carries two objects that cancel out, and a stray
drag later would tear a white rectangle into it. Clicking away, pressing Escape
or switching tools withdraws that pair - the piece *and* its hole, which is why
the source records `origin` and `holeId`. A piece moved by even one pixel is
deliberate work and is left alone.

Both are one mutation, so undo brings the pair back together.

## Eight shape tools, four annotation types

The shape menu offers line, box, rounded box, ellipse, speech bubble, highlight,
star and hexagon. Those are eight *tools* but only four new-or-changed
*annotation types*, and the difference is deliberate. Every annotation type is a
case in the render switch, a case in `finishDraft`, a preview, an entry in
`colorField`, something the transformer has to know about, and — permanently —
something old saved files do not contain. Two tools that differ only in a number
should not each cost all of that.

So:

- **Line is an arrow with `heads: "none"`.** Same object, same two endpoint
  handles, same hit area along the shaft. A line wants every one of those.
- **Rounded box is a box with `cornerRadius`.** Absent means the slight
  softening every box has always had, which is what makes old files reopen
  unchanged.
- **Star and hexagon are one `polygon` type** carrying which silhouette it is.
  They are the same object — an outline inscribed in a box — differing only in
  where the vertices fall. Adding a pentagon is a line in `PolygonShape`.
- **Speech bubble is its own type**, because it is genuinely a different
  outline, and its tail is derived from the box rather than stored so it stays a
  plain box to drag, marquee and the transformer.

Both new types are boxed like the ellipse — top-left `x`/`y` plus `width`/
`height` — so selection, dragging, the marquee and the transformer need no cases
of their own. That is the rule to keep: **a new shape earns its keep by being a
box with different vertices, not by being a new coordinate model.**

`PolygonShape` computes vertices against the box's own half-width and half-height
rather than using Konva's `Star`/`RegularPolygon` with a scale. Those take a
single radius, so a non-square box means a non-uniform `scaleX`/`scaleY` on the
node — and the transformer folds scale back into the annotation on every resize,
so a baked-in scale is one the next resize would silently multiply in.

The toolbar button is a **menu button, not a split button**: pressing anywhere on
it opens the menu. The icon still shows which shape is armed, so the control says
what the tool is even though pressing it always asks which one.

### The shape menu has to be a portal

The popover is rendered into `document.body` and positioned from the button's
measured rect, not nested under the button. `.toolbar` is `overflow-x: auto;
overflow-y: hidden` on purpose — it scrolls sideways so that adding controls can
never wrap it onto a second row and shunt the canvas down — and anything
absolutely positioned inside it is clipped at its bottom edge. The first attempt
nested it and the menu was sliced off two pixels below the toolbar. Because the
toolbar scrolls, the position is re-measured on scroll and resize, and clamped so
it cannot hang off either edge of the window.

## The highlighter tints, it does not cover

The highlight tool is a filled box like the shapes, but drawn with a **multiply**
blend rather than an opaque or straight-alpha fill. Multiply tints what is under
the box - white paper becomes yellow, black text stays black - so the highlighted
text remains legible, exactly like a real highlighter pen. A straight translucent
fill would grey the text out instead. A test confirms it: a highlight over black
text leaves that text at rgb(0,0,0).

Its colour is kept separate from the shape colour (`highlightColor`, default a
warm yellow), because the shared shape colour defaults to red and a red
highlighter is not one anybody wants. The colour picker edits whichever is in
context - the highlighter's when the highlight tool or a highlight is active, the
shape's otherwise.

## Typing text is the same text

Konva has no text input, so editing happens in a real `<textarea>` overlaid on
the canvas. That only works if the two agree about what the text looks like, and
they did not: Konva's `Text` defaults to **Arial** while the textarea inherited
the UI font, so a word visibly changed shape and width the moment it was
committed. `ANNOTATION_FONT` and `ANNOTATION_LINE_HEIGHT` are named once and used
by both. A test pins it - the committed node's client rect has to match the box
that was typed into, within a few pixels.

The box is sized to its contents on every keystroke. A textarea has no intrinsic
sizing, so left alone it draws a fixed rectangle whatever is in it; collapsing it
to zero first is what makes `scrollWidth`/`scrollHeight` report the content, so
it shrinks as well as grows.

Text follows Paint: **drag a box and the words wrap inside it**, marked while
editing by a thin dashed rectangle. The width is stored as `boxWidth` and given
to both the textarea and Konva's `Text`, so the wrap points do not move when the
text is committed - the test drags a 180px box and checks the committed node is
180x60, the same as the box that was typed into.

Clicking without dragging places a label that grows with what is typed instead.
Paint makes you size a box either way; for a two-word caption on a screenshot
that is work for nothing, and the two modes cost one optional field.

Text can sit on an **opaque plate** - Paint's Opaque/Transparent - switched from
the right-click menu on the text. It was a toolbar button twice: first as an icon
of a "T", which sat a few buttons from the Text tool's own "T" and drew a "what
is this?"; then as a preview of its own effect, which was clear but cost width
the row did not have. It is a property of one object and is not reached often, so
the menu is where it belongs. On a busy
screenshot it is the difference between a caption you can read and one lost in
the picture.

The plate is Konva's `Label`/`Tag`, whose tag sizes itself to the text it
contains. That matters with a wrapping box, where the height is only known once
the text has been laid out; a plain rectangle would mean measuring the text
ourselves and keeping the two in step. Turning it on grows the plate *outwards* -
the label is offset by the padding it adds - so the words do not jump. A test
checks that from the rendered pixels rather than from node positions, because the
text node legitimately moves by the padding while the glyphs inside move back.

It also draws **on** the picture rather than over it. The old version painted a
55%-black slab behind the text, which hid the very thing the text is being
positioned against, and put a red placeholder on grey. Now the annotation appears
exactly as it will look, and the edit region is marked by a ring set slightly off
the glyphs - with a dark halo, because a thin red line alone vanishes on a light
screenshot.

Two smaller things follow from watching it be used: the placeholder is selected
on open, so the first keystroke replaces "Text" instead of appending to it, and
emptying the box cancels rather than restoring the placeholder - deleting the
word and clicking away used to leave "Text" on the picture.

A selected text shows an outline. Text is not resizable, so it used to get no
transformer attached and therefore no sign of being selected at all - you could
not tell which one you had picked. It now attaches the transformer for the border
alone, with resize disabled so no anchors appear: an outline set slightly off the
glyphs by the transformer's padding, and nothing more.

## Selection follows the tool

Switching tools clears the selection. Picking up the arrow tool while a box was
still selected left its transform handles on screen over a tool that could not
use them. Only *user-initiated* switches do this - `selectTool` - because the
internal `setTool("select")` calls are the opposite case: finishing a cut
deliberately selects what it just made.

Arrow keys nudge the selection by one image pixel, ten with Shift, scaled by
`unit` so it feels the same on a Retina capture. Each press is a single mutation
covering every selected object, so one press is one undo step no matter how much
is selected.

## Cut flattens, on purpose

Every other annotation stays an object until export. A cut-out cannot: cutting a
marked-up screenshot and getting bare pixels back is not what the tool appears
to do, so a cut rasterises the region *as it looks* - screenshot plus whatever
was drawn over it.

That makes a piece the only thing in the app whose pixels cannot be re-derived
from the capture PNG, which decides where it lives. Not in the annotation JSON:
that file is rewritten on every autosave and read for every gallery listing, so
a few hundred KB of base64 would be paid for on both paths. It goes in a sibling
`<id>.piece-<pid>.png` instead.

Two consequences have to be handled explicitly:

**Orphaned files.** Undo, delete and overwrite all leave a piece file with
nothing pointing at it, and Rust cannot tell - it knows nothing about the
annotation model. So every save states which piece ids are still live and
`prune_pieces` removes the rest. Deleting a capture takes its pieces with it.

**Pieces pasted into another capture.** The file belongs to the capture it was
cut from, which is free to prune it. So pasting a piece elsewhere re-homes it:
the pixels travel on the clipboard and are written as a new file under the
receiving capture. Sharing the original would break the copy as soon as the
source capture dropped its own.

**Pasting outside the app.** The in-app clipboard holds live objects, which no
other application can read. So Copy also flattens the selected objects - only
those, over transparency, at native resolution - onto the system clipboard as a
PNG (`rasterizeObjects`). Pasting back in here still takes the live objects,
which win over the system clipboard.

Rasterising uses the same two precautions as `exportBlob`: hide the overlay
layer, and clear the selection through `flushSync` first - an arrow's endpoint
handles are drawn on the *content* layer and would otherwise be cut into the
piece.

## Konva is not on the startup path

Konva is 324KB of a 573KB bundle, and nothing needs it until a capture is
opened: the app starts with nothing open, and the region-selection overlay -
which loads the *same bundle* in its own window - never imports it at all. So
every cold start and every press of the capture hotkey parsed it first.

`App.tsx` loads the editor through `lazy()`, which splits it and Konva into
their own chunk: 573KB down to 248KB before anything is opened. The `Suspense`
fallback renders the same toolbar shell the editor does, so opening a capture
does not flash an empty window while the chunk arrives.

Widening or narrowing the history strip changes none of this. The gallery's cost
is the number of thumbnails read and their size, not the width they are drawn at.

## Enhancing a small capture

Capturing a tiny image - an email thumbnail, a cramped table - gives too few
pixels to read comfortably. "Enhance for reading" upscales it with Lanczos3 and
then applies an unsharp mask, so the pixels are bigger and the edges crisper.
It does **not** invent detail that was never captured; nothing can. The honesty
is in the bounds: an image already past `TARGET_LONGEST_EDGE` is left untouched
(enlarging it would only soften it), and a tiny one is capped at `MAX_SCALE`
because past that it is all interpolation.

The result is a **new** gallery capture, not a change to the original - the app
is non-destructive, so the small original stays and the readable copy is its own
re-editable item. Its stored scale factor is the original's times the upscale, so
annotations drawn on the bigger image stay proportional.

Local, like everything: `image` was already a dependency, there is no model to
bundle and nothing leaves the machine. A test proves it sharpens rather than only
enlarging - an unsharp mask overshoots a hard edge, which a plain resize never
would.

## Where capture time actually goes

Saving a capture is one PNG encode of a full-resolution frame. A first pass at
this measured `CompressionType::Default` and concluded encoding cost ~1.1s -
wrong, because `PngEncoder::new()` defaults to **`Fast`**, not `Default`. The
real cost in a release build is ~50ms, and encoding was never the bottleneck it
looked like. Measured on real captures here (2022x1476 to 2426x1624):

| | encode | file size |
|---|---|---|
| debug, unoptimised deps | ~1.4s | - |
| debug, optimised deps | ~0.27s | - |
| release, `opt-level = "s"` throughout | 50.0ms | baseline |
| release, codecs at `opt-level = 3` | 45.1ms | baseline |
| release, codecs at 3, alpha dropped | 41.6ms | -14 to -18% |

Three things follow:

**Dependencies are optimised in the dev profile.** `tauri dev` builds everything
unoptimised, and PNG work lives entirely in `image`/`png`/`flate2`. Unoptimised,
saving a capture takes ~1.4s against ~0.27s - the difference between the app
feeling sluggish and feeling instant while it is being worked on.
`[profile.dev.package."*"] opt-level = 2` buys that back without slowing down
rebuilds of our own crate.

**The codecs are `opt-level = 3` in release.** The binary stays `"s"`, because a
small bundle is why we picked Tauri, but `"s"` measured ~17% slower on this one
hot path and these three crates are small.

**Alpha is dropped when the frame is opaque** - see `encode_png`. Smaller *and*
slightly faster, with an opacity check so a frame carrying real transparency is
still stored intact. The conversion writes one preallocated buffer; building it
per-pixel cost more than the encode saved.

`CompressionType::Best` and `Default` are both rejected: they shrink a flat UI
screenshot usefully but cost 3-10x the encode time, and the capture is written
while the user is waiting to annotate it.

## A synchronous command runs on the main thread

`recognize_text` is an async command wrapped around `spawn_blocking` and
`open_region_overlay` has to be async at all, both for the same underlying
reason: a **synchronous** `#[tauri::command]` executes on the main thread, so
whatever it does stalls the event loop that is drawing the UI. The gallery
commands had the same problem in smaller pieces, paid constantly rather than
once - listing walks every capture's JSON on every refresh, which now follows
every delete and every new capture; opening a capture reads a multi-megabyte
PNG; a batch delete hands a few hundred paths to the Shell and waits for it.

Reads, listing and deletes therefore go through `off_thread` in `commands.rs`.
**Writes deliberately do not.** Two `save_annotations` calls landing on
different pool threads could interleave their `fs::write`s and tear the file,
where on the main thread they are strictly ordered - and the annotations are the
one thing in this app that cannot be re-derived from anything else.

Measured on galleries of 300 and 3000 captures, each capture carrying 30 text
annotations, release build
(`cargo test --release -- --ignored gallery_cost --nocapture`):

| | 300 captures | 3000 captures |
|---|---|---|
| `list_items`, newest 60 | **1.5ms** | **4.8ms** |
| `list_items`, all of them | 4.7ms | 48.7ms |
| `count_before` | 0.39ms | 3.9ms |
| `prune_pieces`, per autosave | 0.37ms | 3.6ms |

An earlier round got the full listing from 11.2ms to 4.8ms at 300 captures, and
that win was not the file I/O but the parse: `GalleryItem` holds `annotations`
as a `serde_json::Value`, so listing built a whole Value tree for every capture
and dropped it one line later. `StoredMeta` names only the field the listing
wants and serde walks past the rest without allocating.

That is still linear in the gallery, though, and the strip only ever shows the
newest screenful of it. Hence the window: reading 60 out of 3000 costs about
what reading all 300 did. **The window is not free and not flat** - the
directory scan and sort remain, so ten times the captures measured a little over
three times the cost - but it drops the per-capture open and parse, which is the
part that grows.

`prune_pieces` runs on every autosave, i.e. every 600ms while anything is being
drawn, and it scans the gallery directory to do it. At 300 captures that is
0.37ms and was deliberately left alone: a 0.06% duty cycle is not worth the
cached live-piece set it would take to avoid. At 3000 it is 3.6ms, still only
0.6%, but it now costs more than the write it accompanies and it climbs with the
gallery like everything else that scans the directory. It is the next thing to
look at if the gallery keeps growing - and worth re-measuring on Windows, where
a directory scan passes through the antivirus filter driver that shaped the
delete design.

## The gallery's order lives in the file name

`unused_id` builds every capture id as `cap-<millis>`, adding `-<n>` only for a
second capture inside the same millisecond. `list_items` sorts on that, parsed
out of the name by `id_sort_key`, and only then opens the captures it is going
to return. That is the whole reason a windowed listing does not cost what a full
one does.

**This makes the file name load-bearing.** `save_capture` writes the id and
`meta.created_at` from one value so the two agree, and
`an_id_agrees_with_the_timestamp_it_stores` pins it; if they ever drifted, the
strip would list captures in the wrong order and nothing would report it. A
capture named outside the scheme still appears - its timestamp is read from the
file instead - because dropping it would hide a capture from its own gallery.

The same fact is what lets a cleanup be chosen without reading the gallery, and
that had to move into Rust for a reason that is not performance. The dialog used
to filter the list it had already been handed. Once that list became a window
onto the newest few, "delete everything" would have meant "delete the sixty on
screen" - reporting success while most of the history stayed. `count_before` and
`delete_before` take a cutoff and do their own selecting, so the answer does not
depend on what the strip happens to be showing.

## A shape with fill, stroke and a shadow costs a whole buffer canvas

Resizing the window redraws the content layer on every frame, so anything that
is expensive *per shape per draw* turns a drag into a slideshow. One thing is,
and it is not obvious from the shape files: `Shape._useBufferCanvas` in Konva
returns true when a node has **fill and stroke and a shadow**, and such a node is
then drawn into a stage-sized offscreen canvas which is cleared and composited
on every draw.

A Konva `Arrow` is all three at once - the shaft is a stroke, the head is a fill,
and both carry the drop shadow - and so is the step badge's circle. Measured in
the headless harness by dragging the window through 30 sizes over ~2 seconds
with 24 annotations of one kind on screen:

| on screen | blocked (long tasks) | worst frame |
|---|---|---|
| 24 arrows, before | 9,401ms | 483ms |
| 24 step badges, before | 9,537ms | 517ms |
| 24 rects or 24 text labels | 0ms | 18ms |
| the mixed 27-annotation capture, before | 3,283ms | 267ms |
| every one of those, after | **0ms** | **18ms** |

Rects and text labels cost nothing because they have no fill *and* stroke *and*
shadow between them - which is what identified the condition rather than
"annotations are slow".

The fix differs per shape because the obvious escapes both cost something
visible, checked against magnified before/after screenshots:

- `perfectDrawEnabled={false}` renders the **arrowhead hollow**.
- `shadowForStrokeEnabled={false}` drops the **shaft's** shadow, since the shaft
  is the stroke.

So the arrow is drawn as two nodes - a stroke-only `Line` for the shaft and a
fill-only `Arrow` for the head - and neither meets the condition while both keep
their shadow. Within the stage area the result differs from the old rendering by
a mean of 1/255 and a worst of 38/255, at the edge of the head. The step badge's
circle takes `shadowForStrokeEnabled={false}` instead: its stroke is a thin white
ring inside the shadow the fill already casts, and the before/after crops are
indistinguishable.

Two things measured on the same harness are **not** worth optimising, recorded
so they are not chased again:

- **Switching captures costs ~55ms** end to end, of which ~15ms is decoding the
  PNG. Opening the editor from empty is ~41ms.
- **The first capture opened in a session costs ~385ms**, and it is a
  once-per-session warm-up rather than the lazy chunk: preloading the editor
  module during idle - verified as evaluated by `window.Konva` existing before
  the click - moved the number by nothing, so that preload was removed again.

## Thumbnails must not be square

`imageops::thumbnail` resizes to *exactly* the dimensions given - it does not
preserve aspect ratio, whatever the obvious reading of the name suggests.
Passing `THUMB_MAX_EDGE` for both edges therefore squashed every capture into a
320x320 thumbnail, which the gallery then stretched back out through
`object-fit: cover`. This went unnoticed for a long time because the result is
distorted rather than obviously broken; it was found by measuring the stored
files, not by reading the code. `thumb_size()` computes both edges from one
ratio, and a test pins it.

They are **JPEG**, not PNG. Downscaling a screenshot destroys the flat runs PNG
depends on, so thumbnails came out at 54-125KB each - comparable to the full
capture they came from. As JPEG the same images are 13-19KB: measured across the
gallery on this machine, 539KB became 75KB. A thumbnail is decoration for a
154x82 row and is never edited, so lossless was the wrong trade. Older captures
keep their `.thumb.png` and are still read - `read_thumb` tries the JPEG, then
that, then the full image.

## The window's minimum size is measured, not guessed

`minWidth` is derived from the widest the toolbar ever gets, measured in a
headless browser rather than reasoned about, and the measurement is redone
whenever anything is added to the row. It has drifted twice: once when the OCR
tool and a text-background button were added without re-measuring - at the stale
980px the capture buttons were drawn over the size picker - and again when code
scanning, the crop confirm buttons, the step number field and the blur slider all
arrived in one session. That is what this rule is for.

Measured on the real toolbar, forced to `max-content` so the reading is what the
row *needs* rather than what the window happens to give it:

| toolbar state | width |
|---|---|
| nothing selected | 636px |
| crop tool, no box drawn yet | 636px |
| text selected | 836px |
| crop drawn, Apply/Cancel showing | 844px |
| blur region selected | 861px |
| **step badge selected** | **866px** |

866px plus the 143px history strip is 1009px before anything is clipped. The
floor is nonetheless set **below** that, at `minWidth = 870`, which is a
deliberate trade rather than a stale number: the window has to sit beside other
things on a laptop screen, and the state that needs 1009px is not the state it
spends its time in.

What that costs, in the row's own terms - 870px leaves the toolbar 727px:

| state | needs | at the 870px floor |
|---|---|---|
| nothing selected, or the crop tool with no box | 636px | fits |
| text selected | 836px | scrolls |
| crop drawn, Apply/Cancel showing | 844px | scrolls |
| blur region selected | 861px | scrolls |
| step badge selected | 866px | scrolls, by 139px |

The row scrolls sideways by design, so this is degradation rather than breakage -
but the pinned capture group is overlapped rather than staying pinned once the
overflow is that large. Widen the window and it comes back. Raise the floor to
1009px if that ever stops being an acceptable trade; the measurements above are
what to raise it against.

Zoom is deliberately **not** in this row. It is the one control that changes how
the picture is looked at rather than what the picture is, and every image viewer
floats it for that reason - see the floating control in Editor. Keeping it out
also keeps 140px out of a budget that had already been overspent twice.

**Height** is set by the tallest dialog, for the same reason and with the same
hazard. It was never measured at first, and the 520px it sat at clipped both
Settings and About; the measurement that fixed it was then written here but not
into `tauri.conf.json`, which stayed at 570 while this section said 670. A
number recorded in one place and applied in another goes stale silently, which
is what happened - and the Settings dialog then grew again, unmeasured, when
retention was added.

Measured in a headless browser:

| dialog | height |
|---|---|
| **Settings** | **626px** |
| About, licence list open | 505px |
| About, collapsed | 334px |

Settings breaks down as Shortcut 179px, Capture 87px, Storage 175px, plus
header, footer and padding. **Settings has since become a full-window page**
(see *Preferences*) with its own scrolling body, so it no longer sets a height
requirement at all; the row is kept as the record of why the floor is where it
is.

**The floor is no longer what keeps those usable, and should not be raised to
try.** `.modal` is bounded at `calc(100vh - 48px)` and scrolls, so a dialog
taller than its window degrades into scrolling rather than cutting off its own
footer. Raising the floor to clear the tallest dialog was tried - 670 - and it
bought nothing the scrolling had not already bought, while stopping the window
from sitting small beside other things. `minHeight` is back at **570**, the same
trade the 870 width floor makes.

What that rests on, measured with Settings open and scrolled to the bottom:

| window | viewport | Done reachable |
|---|---|---|
| 570px | 540px | yes |
| 520px | 490px | yes |
| 450px | 420px | yes |
| 400px | 370px | yes |

The toolbar is 59px and pinned to the top, so it never clips regardless. The
scrolling matters beyond small screens: Windows display scaling shrinks the
logical viewport, so a 150% display can be shorter than the floor even on a
large monitor.

**Re-measure whenever the toolbar gains a control, or a dialog gains a row** —
adding the ellipse tool alone moved the width from 883 to 919, and adding one
retention row moved Settings from 538 to 626.

## Deleting a capture moves it to the Deleted folder

Nothing in this app unlinks a capture. `storage::delete_items` renames every file
of a capture - PNG, thumbnail, JSON, cut-out pieces - into `<gallery>/Deleted/`,
and `prune_pieces` does the same with a piece no annotation refers to any more.
Settings has a **Show** button that reveals the folder; emptying it is the user's
job, in their own file manager.

The reason is antivirus. An unsigned app that captures the screen and then
deletes a burst of files looks exactly like ransomware or a wiper to Windows
antivirus, which quarantined a bulk delete here. Unlinking did that first; moving
to the Recycle Bin through the `trash` crate (the Shell's `IFileOperation`) was
the next attempt, and is still a delete as far as those heuristics go. A rename
inside one folder removes nothing and changes no file's contents. It is a
mitigation, not a cure: the real fix is a code-signing certificate.

Two properties keep it cheap and safe:

- **It is inside the gallery directory**, so it is always on the same volume and
  a move is always a plain rename. And `scan` only reads `*.json` entries directly
  in the gallery, so the listing walks past the whole folder - deleted captures
  cost it nothing, which is the point of moving them out at all.
- **Nothing is overwritten.** A name already taken in the folder gets a ` (n)`
  suffix, because `fs::rename` replaces silently on both platforms.

The JSON moves first, since it is what makes a capture a gallery item. If it
will not move - a file locked on Windows - the capture stays whole and listed,
and the call reports it once the rest of the batch is done.

Retention (`keep_days`) goes through the same path, so the age sweep frees no
disk space by itself either.

## The library lives in the pictures directory, named after the product

`storage_root()` is `<pictures>/Screenshots/<product name>`. Captures are the
user's own pictures and belong where they keep pictures — a screenshot in
`<data dir>` is one they have to be told the path of. Windows already saves
Win+PrintScreen shots in `Pictures\Screenshots`, so the app's folder sits beside
them rather than inventing a location.

Named after the product, not the identifier: Tauri's `app_data_dir()` is
`<data dir>/<bundle identifier>`, which put the author's name into a path users
see in their own file manager. The settings file stays inside the same root, so
there is one path to migrate and one path for About to show.

An existing library is moved across the first time it runs, and only ever when
the destination is absent, so it can never overwrite anything. The candidates are
tried newest first: `<data dir>/<product name>` (where it lived until this),
`app_data_dir()`, then the previous product names and identifiers.

`move_library` renames when it can and stages a copy when it cannot. A rename is
enough only while both ends share a volume, which every earlier location did; the
Pictures known folder can be redirected to another drive on Windows, and a
failed rename there would leave the whole history where the app no longer looks.
The copy lands in a `.incoming` sibling and is swapped in only once complete, so
a copy that dies halfway leaves the original untouched and the destination
absent — retried next launch rather than half-adopted.

### The captures folder can be changed, and nothing moves

That default is `default_storage_root()`. Settings can point captures somewhere
else (`Settings::capture_folder`), and `storage_root()` is whichever is in effect.
Changing it moves nothing: captures already taken stay in their folder, and
choosing that folder again brings them back into the history. Picking the
default folder by hand stores `None`, the same as "Use default".

`settings.json` always stays in the **default** folder. It is the file that says
which folder was chosen, so it cannot live in that folder, and keeping it put
means switching to an empty folder keeps the hotkey and every other preference.
It also cannot go back to the application-data directory: that is one of the old
locations the migration moves wholesale, so a settings file there would bring the
directory along on any launch where the default folder is missing.

Switching while a capture is open has an ordering problem. The editor's last
save goes out as it unmounts, and it must reach the folder the capture lives in.
So the app closes the editor through `flushSync`, yields a tick for the unmount
to send that save, and only then calls `set_capture_folder`. Synchronous commands
run in the order they arrive, so the save lands first. As a backstop, thumbnail
and cut-out writes refuse a capture that is not in the current folder
(`storage::has_item`), so a late write cannot leave stray files in the new one.
`save_annotations` already refuses, because it loads the capture first.

## Window creation must not happen on the main thread

`WebviewWindowBuilder::build()` deadlocks on Windows when called from a
synchronous command or an event handler: creating a WebView2 window waits for
the event loop that the caller is itself blocking. Tauri documents this on
`WebviewWindowBuilder::new`.

macOS does not care, which is exactly why it is easy to introduce and hard to
notice — the region overlay froze the whole app on Windows with no error.

So: `open_region_overlay` is `async` (Tauri runs async commands off the main
thread), and the global-hotkey handler dispatches through
`async_runtime::spawn_blocking` rather than `run_on_main_thread`.

## Drag tracking lives on `window`

`mousemove`/`mouseup` are bound to `window`, registered once for the editor's
lifetime — not to the Konva stage, and not inside a `draft !== null` effect.

Both alternatives are broken in ways that present as "the tool doesn't work":

- On the stage only, releasing the button past the edge of the picture never
  finishes the shape. Cropping almost always ends outside the image.
- Inside a `draft !== null` effect, the listeners are attached only after React
  re-renders from the mousedown, so a fast click can deliver its `mouseup` first.
  A click *is* the whole interaction for the step and text tools.

## Multi-select

Selection is a list of ids, not one id. Marquee-drag on empty canvas selects by
intersection, using each node's `getClientRect()` so stroke width, arrow heads and
text metrics are accounted for by Konva rather than reimplemented.

Konva drags one node at a time, so moving a multi-selection mirrors the dragged
node's delta onto the others — imperatively during the drag, committed to state on
drop, which keeps a large selection smooth.

Selection is resolved centrally in the Stage's `mousedown` handler via
`annotationIdAt()` (which walks up from the clicked node), not by per-shape
handlers. That is what makes shift-click, marquee and right-click behave the same
for every shape type without repeating logic six times.

## Step numbers

Badges carry no `number` field. The displayed digit is derived from the badge's
position among the other step annotations (`stepNumbers()`), so deleting badge 2 of
5 renumbers the rest on the next render with no bookkeeping. Reordering swaps two
badges' slots in the annotation array and the digits follow.

## Dependency notes

- **`xcap` is pinned to `=0.9.7`.** Its API has shifted across minor versions —
  most `Monitor` getters now return `Result`. Verify against the source, not old
  snippets, before bumping.
- **`image` must stay on 0.25**, the version `xcap` depends on, or the `RgbaImage`
  it returns is a different type than the one we crop and encode with.
- `tauri` needs `image-png` (clipboard) and `macos-private-api` (transparent
  overlay window).
- **`zxing-wasm` is imported as `zxing-wasm/reader`, never the `full` build.**
  `full` bundles the writer as well, doubling the wasm for an encoder nothing
  here calls. Its `locateFile` must stay overridden — see the scanning section.

## Status

**Phase 1 (done)** — capture trait + `xcap` backend, region-selection overlay,
editor with select/arrow/box/text/step/blur, PNG export, clipboard copy,
auto-saving gallery with re-editable history.

**Phase 2 (in progress)** — configurable global hotkey for region capture ✅.
Remaining: window-specific capture, delay timer, multi-monitor picker, SQLite
history index + auto-cleanup, pin-on-top, JPG/WebP export.

## Preferences

Settings is a **page**, not a dialog - the Windows Snipping Tool layout. It
covers the whole window, groups are cards down a centred column, and a back
arrow (or Escape) returns to where the user was. `SettingsPage` is
`position: fixed` *over* the app rather than rendered in the editor's place: the
editor stays mounted underneath, so an open capture keeps its undo history and
any edit still waiting on autosave. It sits below `.modal-backdrop` so About,
opened from it, lands on top; while About is up the page ignores Escape
(`covered`), or one key press would close both.

Settings are a list of named groups, so a new preference has an obvious home
rather than being appended to whatever row happened to be last. The buttons that
act on the hotkey sit with the hotkey; in the footer they read as applying to
every preference on the page.

Preferences that cannot fail go through one `update_preferences` command taking
a **partial** patch, so changing one can never clobber another - and adding the
next one is a field in three places rather than a new command. The hotkey keeps
its own command because setting it can fail and has to be rolled back, which is
a different shape of operation.

Where captures are stored lives in Settings, not About. It used to sit among the
credits, but it is not part of the app's identity - it is the only way to find
your own files from inside the app, and it is where a configurable location
would have to go anyway. About answers "what is this and who made it"; nothing
on it is actionable except the support address.

About is reachable two ways - from Settings and from the application menu - and
offers **Close** in both. Opened from Settings it sits over the Settings page,
which stays open underneath, so closing it already lands the user back there; a
Back button would only be a second name for the same action.

`auto_copy_to_clipboard` defaults to **off**. The clipboard is shared with
everything else the user is doing, and silently replacing its contents is not
something to opt someone into.

The app keeps its own copy of the settings, because the capture path needs to
know about auto-copy without waiting for a dialog. Two rules keep that copy
honest:

- The listener reads it through a **ref**. Registered once, it would otherwise
  close over the value that was current at mount, and toggling the preference
  would do nothing until a reload.
- The dialog reports the settings it **loads**, not only the ones it saves. If
  the two copies ever disagreed, the app would act on a value the user could not
  see; opening the dialog reconciles them. A test covers exactly this.

### Global hotkey

Settings live in `<app-data>/settings.json`, separate from the gallery so clearing
history never touches preferences.

The accelerator format is the one `global-hotkey` parses, and it accepts
`KeyboardEvent.code` values verbatim — `KeyA`, `Digit2`, `BracketLeft`, `ArrowUp`.
The recorder in `src/lib/hotkey.ts` therefore passes `event.code` straight through
instead of inventing a mapping that could drift.

`hotkey::tests` pins that contract from the Rust side: every accelerator shape the
recorder can emit must parse. It has already caught one wrong assumption — the
frontend whitelist capped function keys at F12, but the parser supports F1–F24,
and F13+ are the *best* hotkeys precisely because nothing else claims them.

**Recording commits on key release, not on key press.** Committing when the first
non-modifier key arrives locks in whatever is held at that instant, which breaks
the common case of reaching for a three-key combination without pressing the
modifiers first — pressing A before Shift would save `Cmd+A` and stop listening.
Holding builds the combination up; letting go saves it. Releasing a lone modifier
is not an error and keeps the recorder listening.

Failure handling, in order of how confusing they'd otherwise be:
- A combination the OS refuses (another app owns it) → the previous hotkey is
  re-registered, so you are never left with no working shortcut.
- A hotkey that fails to register at startup → the app still starts, and the
  setting is reported as `hotkeyRegistered: false` so the UI can say so.
- `CommandOrControl+Shift+2` is the default because Cmd+Shift+3/4/5 belong to
  macOS's own screenshot tools.

**Phase 3** — scrolling capture, OCR, cloud upload, GIF/video.

## Development

```sh
npm install
npm run tauri dev
```

macOS needs **Screen Recording** permission (System Settings → Privacy & Security).
Without it, `CGWindowListCreateImage` returns a uniformly blank image rather than an
error — the ignored integration test asserts against exactly that failure mode.

```sh
cd src-tauri && cargo test                      # unit tests
cd src-tauri && cargo test -- --ignored --nocapture   # live capture against the real display
npx tsc --noEmit                                # frontend typecheck
```

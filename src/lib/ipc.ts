/** Typed wrappers around the Rust commands. The only place `invoke` is called. */

import { invoke } from "@tauri-apps/api/core";
import { livePieceIds, type Annotation } from "./types";

export interface CaptureMeta {
  id: string;
  createdAt: number;
  /** Physical pixel size of the stored PNG. */
  width: number;
  height: number;
  scaleFactor: number;
  originX: number;
  originY: number;
}

/** A window onto the gallery, and how many captures exist in all. */
export interface GalleryPage {
  items: CaptureMeta[];
  total: number;
}

export interface GalleryItem {
  meta: CaptureMeta;
  annotations: Annotation[];
}

export interface MonitorInfo {
  id: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SettingsView {
  captureRegionHotkey: string | null;
  /** False when a hotkey is set but the OS refused it (another app owns it). */
  hotkeyRegistered: boolean;
  defaultHotkey: string;
  /** Copy every new capture to the clipboard the moment it is taken. */
  autoCopyToClipboard: boolean;
  /** Days of history kept, or null when captures are kept forever. */
  keepDays: number | null;
  /** The folder captures are kept in right now. */
  captureFolder: string;
  /** Whether that is the default library folder rather than one the user chose. */
  captureFolderIsDefault: boolean;
  /** Colours kept to hand in the editor, as `#rrggbb`, in display order. */
  favoriteColors: string[];
}

/**
 * A partial settings update. Omitted fields are left alone, so changing one
 * preference cannot clobber another.
 *
 * `keepDays` therefore means three different things: absent leaves retention
 * as it is, `null` turns the sweep off, and a number sets the window. The
 * backend goes to some trouble to keep the first two apart - see
 * `PreferencesPatch` in settings.rs.
 */
export interface PreferencesPatch {
  autoCopyToClipboard?: boolean;
  keepDays?: number | null;
  /** The whole list, replacing the stored one. Cleaned and capped in Rust. */
  favoriteColors?: string[];
}

export const CAPTURE_CREATED = "capture://created";
/** Raised when macOS refuses screen capture. */
export const PERMISSION_DENIED = "capture://permission-denied";
/** Raised once at startup when the retention sweep removed captures. */
export const CAPTURES_SWEPT = "capture://swept";
/** Error string the capture commands return in that case. */
export const PERMISSION_DENIED_ERROR = "screen-recording-permission-denied";

/** Raised by the macOS menu's "About <product>" item. */
export const MENU_ABOUT = "menu://about";

export interface AppInfo {
  name: string;
  version: string;
  tauriVersion: string;
  os: string;
  arch: string;
  storageDir: string;
}

export const appInfo = () => invoke<AppInfo>("app_info");

/**
 * The bundled THIRD-PARTY-NOTICES.md, in full.
 *
 * Half a megabyte of licence text, so it is fetched when About asks for it
 * rather than shipped in the frontend bundle.
 */
export const thirdPartyNotices = () => invoke<string>("third_party_notices");

/**
 * Absolute path of the folder deleted captures are moved into. Created if
 * missing, so it can always be revealed.
 */
export const deletedFolderPath = () => invoke<string>("deleted_folder_path");

/** Absolute path of a capture's PNG, for revealing it in the file manager. */
export const captureFilePath = (id: string) =>
  invoke<string>("capture_file_path", { id });

export const getSettings = () => invoke<SettingsView>("get_settings");

/** Pass `null` to switch the hotkey off entirely. */
export const setCaptureHotkey = (hotkeyAccelerator: string | null) =>
  invoke<SettingsView>("set_capture_hotkey", { hotkeyAccelerator });

/** Change preferences that cannot fail. The hotkey has its own command. */
export const updatePreferences = (patch: PreferencesPatch) =>
  invoke<SettingsView>("update_preferences", { patch });

/**
 * Keep new captures in `folder`, or in the default folder for null.
 *
 * Nothing is moved: captures already taken stay in the folder they were taken
 * in, and choosing that folder again brings them back.
 */
export const setCaptureFolder = (folder: string | null) =>
  invoke<SettingsView>("set_capture_folder", { folder });

export interface RecognizedLine {
  text: string;
  /** 0-1, as reported by the OS engine. Low-confidence lines are already gone. */
  confidence: number;
}

export const textRecognitionAvailable = () =>
  invoke<boolean>("text_recognition_available");

/** Read text from a PNG. Lines arrive in reading order, already filtered. */
export const recognizeText = async (png: Blob) =>
  invoke<RecognizedLine[]>("recognize_text", {
    png: Array.from(new Uint8Array(await png.arrayBuffer())),
  });

export const listMonitors = () => invoke<MonitorInfo[]>("list_monitors");
export const screenPermissionGranted = () =>
  invoke<boolean>("screen_permission_granted");
export const openRegionOverlay = () => invoke<void>("open_region_overlay");
export const closeRegionOverlay = () => invoke<void>("close_region_overlay");

/**
 * The screen as it was when the picker opened, for the picker to paint.
 *
 * The region is cut from this frame, not from the live screen, so painting it is
 * what makes the selection show what the capture will contain. On Windows they
 * genuinely differ: the overlay taking focus closes any open menu, so a picker
 * you can see through shows a menu that has already vanished from the screen but
 * is still in the frame.
 */
export async function readPendingFrame(): Promise<Blob> {
  const data = await invoke<ArrayBuffer | number[]>("read_pending_frame");
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
  return new Blob([bytes], { type: imageMime(bytes) });
}

/** `region` is in logical pixels relative to the calling window. */
export const captureRegion = (region: Region) =>
  invoke<CaptureMeta>("capture_region", { region });

export const captureMonitor = (monitorId: number) =>
  invoke<CaptureMeta>("capture_monitor", { monitorId });

/* ---------- scrolling capture ---------- */

/** What one frame added to a scrolling capture. */
export interface ScrollProgress {
  /** Rows added by this frame; 0 means the picture had not moved. */
  added: number;
  /** Height of the stitched image so far, in physical pixels. */
  height: number;
  /** The frames no longer overlapped, so something was missed. */
  lost: boolean;
  /** How this frame was joined on, or why it was not. */
  reason: ScrollReason;
}

/**
 * Why a frame joined on where it did, or why it did not.
 *
 * The three failures want completely different things done about them, and the
 * only place the difference can be established is the machine and application
 * it fails on - so it is reported rather than guessed at from here.
 */
export type ScrollReason =
  /** Frames matched byte for byte, as a screen normally allows. */
  | "exact"
  /** Rows all present but no single offset fits: a page of identical rows. */
  | "repeats"
  /** Content recognisable but redrawn rather than moved, so nothing matches
   * exactly. Joined on approximately when it can be; reported only when not. */
  | "redrawn"
  /** The region is changing on its own rather than scrolling. */
  | "changed";

/** Open the region picker in scrolling mode. */
export const openScrollOverlay = () => invoke<void>("open_scroll_overlay");

/**
 * Begin a scrolling capture of `region`, in logical pixels relative to the
 * picker window - the same coordinates `captureRegion` takes.
 *
 * The frames never come back over IPC. They are stitched in the backend, and
 * the UI's only job afterwards is to ask for the next one.
 */
export const beginScrollCapture = (region: Region) =>
  invoke<void>("begin_scroll_capture", { region });

export const addScrollFrame = () => invoke<ScrollProgress>("add_scroll_frame");
export const finishScrollCapture = () => invoke<CaptureMeta>("finish_scroll_capture");
export const cancelScrollCapture = () => invoke<void>("cancel_scroll_capture");

/**
 * The newest `limit` captures, plus how many there are in all.
 *
 * Without a limit this reads every capture, which is what the strip still does.
 * Passing one is what stops a gallery of thousands being opened and parsed in
 * full to show the first screenful of it.
 */
export const listGallery = (limit?: number) =>
  invoke<GalleryPage>("list_gallery", { limit });

/** How many captures a cleanup with this cutoff would remove. */
export const countCapturesBefore = (cutoff: number | null) =>
  invoke<number>("count_captures_before", { cutoff });

/**
 * Delete every capture taken before `cutoff`; `null` clears the gallery. Like
 * every delete, this moves the files into the Deleted folder.
 *
 * The selection happens in Rust because the frontend only holds the captures it
 * was sent - filtering those would make "everything" mean "the ones on screen".
 */
export const deleteCapturesBefore = (cutoff: number | null) =>
  invoke<number>("delete_captures_before", { cutoff });
export const loadGalleryItem = (id: string) =>
  invoke<GalleryItem>("load_gallery_item", { id });
export const deleteGalleryItem = (id: string) =>
  invoke<void>("delete_gallery_item", { id });

/** Bulk delete; returns how many were removed. */
export const deleteGalleryItems = (ids: string[]) =>
  invoke<number>("delete_gallery_items", { ids });

export const saveAnnotations = (id: string, annotations: Annotation[]) =>
  invoke<void>("save_annotations", {
    id,
    annotations,
    // Anything not named here is deleted, so this must be derived from the same
    // list being written - never from a stale copy.
    pieces: livePieceIds(annotations),
  });

/** Store a cut-out's flattened pixels beside its capture. */
export const saveCapturePiece = async (id: string, pieceId: string, png: Blob) =>
  invoke<void>("save_capture_piece", {
    id,
    pieceId,
    png: Array.from(new Uint8Array(await png.arrayBuffer())),
  });

/**
 * Replace a capture's thumbnail with one rasterised from the live stage.
 *
 * The thumbnail written by `save_capture` comes from the raw frame, so it goes
 * stale the moment the capture is annotated - Rust cannot regenerate it itself,
 * since it has no idea what an annotation is. `useCaptureThumbnail` is what
 * calls this, on a long debounce, with a JPEG it already rasterised and encoded
 * to match the backend's own thumbnail format.
 */
export const saveCaptureThumbnail = async (id: string, jpeg: Blob) =>
  invoke<void>("save_capture_thumbnail", {
    id,
    jpeg: Array.from(new Uint8Array(await jpeg.arrayBuffer())),
  });

/**
 * These commands return raw bytes via `tauri::ipc::Response`, which arrives as an
 * ArrayBuffer rather than a JSON array of numbers - a meaningful difference for a
 * multi-megabyte screenshot.
 */
async function readBytes(command: string, id: string): Promise<Blob> {
  const data = await invoke<ArrayBuffer | number[]>(command, { id });
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
  return new Blob([bytes], { type: imageMime(bytes) });
}

/**
 * Label a blob by what it actually contains.
 *
 * Thumbnails are JPEG now but captures saved earlier still have PNG ones, and
 * both arrive through the same command - so the type has to come from the bytes
 * rather than from which call was made.
 */
function imageMime(bytes: Uint8Array): string {
  return bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";
}

/** Make a small capture readable: creates a new, upscaled + sharpened capture. */
export const enhanceCapture = (id: string) =>
  invoke<CaptureMeta>("enhance_capture", { id });

export const readCaptureImage = (id: string) =>
  readBytes("read_capture_image", id);
export const readCaptureThumbnail = (id: string) =>
  readBytes("read_capture_thumbnail", id);

export async function readCapturePiece(id: string, pieceId: string): Promise<Blob> {
  const data = await invoke<ArrayBuffer | number[]>("read_capture_piece", { id, pieceId });
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
  return new Blob([bytes], { type: imageMime(bytes) });
}

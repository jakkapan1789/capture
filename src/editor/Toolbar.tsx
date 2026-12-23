import { Fragment, type ComponentType, type ReactNode } from "react";

import Select from "../components/Select";
import ShapeMenu from "./ShapeMenu";
import FavoriteColors from "./FavoriteColors";

import {
  ArrowIcon,
  BlurIcon,
  CheckIcon,
  CropToolIcon,
  CrossIcon,
  CutIcon,
  DropletIcon,
  ExpandIcon,
  MinusIcon,
  OcrIcon,
  MosaicIcon,
  PlusIcon,
  RedoIcon,
  ScanIcon,
  SelectIcon,
  StepIcon,
  TextIcon,
  UndoIcon,
} from "../lib/icons";
import { BLUR_LEVEL_MAX, BLUR_LEVEL_MIN, FONT_SIZES, type Annotation, type Tool } from "../lib/types";

/**
 * The tools that get a slot of their own, in row order.
 *
 * The shape tools are not here - they share one slot, rendered by `ShapeMenu`
 * between Arrow and Text. See `SHAPE_TOOLS` in types.ts for why arrow stayed
 * out here on its own.
 */
const TOOLS: {
  tool: Tool;
  label: string;
  hint: string;
  Icon: ComponentType<{ size?: number }>;
}[] = [
  { tool: "select", label: "Select", hint: "V", Icon: SelectIcon },
  { tool: "arrow", label: "Arrow", hint: "A", Icon: ArrowIcon },
  { tool: "text", label: "Text", hint: "T", Icon: TextIcon },
  { tool: "step", label: "Step", hint: "S", Icon: StepIcon },
  { tool: "blur", label: "Blur", hint: "B", Icon: BlurIcon },
  { tool: "crop", label: "Crop", hint: "C", Icon: CropToolIcon },
  { tool: "cut", label: "Cut", hint: "X", Icon: CutIcon },
  { tool: "ocr", label: "Copy text", hint: "G", Icon: OcrIcon },
  { tool: "scan", label: "Scan code", hint: "Q", Icon: ScanIcon },
];

/** Where the shape menu sits in the row: straight after Arrow. */
const SHAPE_MENU_AFTER: Tool = "arrow";

interface Props {
  /** Tools this platform cannot run, shown but not selectable. */
  disabledTools?: Tool[];
  tool: Tool;
  onToolChange: (tool: Tool) => void;
  /** The selected annotation when exactly one is selected, else null. */
  selected: Annotation | null;
  hasCrop: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  showColor: boolean;
  color: string;
  onColorChange: (color: string) => void;
  favoriteColors: string[];
  onFavoriteColorsChange: (colors: string[]) => void;
  showFontSize: boolean;
  fontSize: number;
  onFontSizeChange: (size: number) => void;
  onResetCrop: () => void;
  onApplyCrop: () => void;
  onCancelCrop: () => void;
  onReorderStep: (delta: -1 | 1) => void;
  /** The digit the selected badge currently shows, override or not. */
  stepNumber?: number;
  onStepNumberChange: (value: number | null) => void;
  onToggleBlurMode: () => void;
  /** The selected blur/pixelate region's strength, as a plain 1-100 level. */
  blurLevel: number;
  onBlurLevelChange: (level: number) => void;
  status: string | null;
  /** Pinned to the far right, after the status text. */
  actions: ReactNode;
}

export default function Toolbar({
  tool,
  disabledTools,
  onToolChange,
  selected,
  hasCrop,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  showColor,
  color,
  onColorChange,
  favoriteColors,
  onFavoriteColorsChange,
  showFontSize,
  fontSize,
  onFontSizeChange,
  onResetCrop,
  onApplyCrop,
  onCancelCrop,
  onReorderStep,
  stepNumber,
  onStepNumberChange,
  onToggleBlurMode,
  blurLevel,
  onBlurLevelChange,
  status,
  actions,
}: Props) {
  return (
    <div className="toolbar">
      <div className="btn-group leading">
        <button
          type="button"
          className="btn icon-only"
          onClick={onUndo}
          disabled={!canUndo}
          title="Undo (Cmd/Ctrl+Z)"
          aria-label="Undo"
        >
          <UndoIcon />
        </button>
        <button
          type="button"
          className="btn icon-only"
          onClick={onRedo}
          disabled={!canRedo}
          title="Redo (Cmd/Ctrl+Shift+Z)"
          aria-label="Redo"
        >
          <RedoIcon />
        </button>
      </div>

      {/* Tools are a segmented control: one choice is always active, which is
          exactly what a mode switch should look like. */}
      <div className="segmented" role="radiogroup" aria-label="Annotation tool">
        {TOOLS.map(({ tool: value, label, hint, Icon }) => {
          const active = value === tool;
          const disabled = disabledTools?.includes(value) ?? false;
          return (
            <Fragment key={value}>
              <button
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? "seg-btn active" : "seg-btn"}
                disabled={disabled}
                onClick={() => onToolChange(value)}
                title={
                  disabled
                    ? `${label} is not available on this platform yet`
                    : `${label} (${hint})`
                }
                aria-label={label}
              >
                <Icon size={18} />
              </button>
              {value === SHAPE_MENU_AFTER && (
                <ShapeMenu tool={tool} onToolChange={onToolChange} />
              )}
            </Fragment>
          );
        })}
      </div>

      {/* Contextual controls, shown only for what is actually selected.

          Hidden while cropping, where it would sit next to Cancel meaning
          something confusingly close to it: Reset discards the crop entirely
          and shows the whole image, Cancel puts back the crop that was there
          before crop mode opened. Two buttons a step apart that both look like
          "undo this" is worse than making Reset wait until the mode is done. */}
      {hasCrop && tool !== "crop" && (
        <div className="btn-group">
          <button
            type="button"
            className="btn icon-only"
            onClick={onResetCrop}
            title="Reset crop - show the whole image"
            aria-label="Reset crop"
          >
            <ExpandIcon />
          </button>
        </div>
      )}

      {/* Crop is drawn, then confirmed - like Photos, not applied the instant
          the mouse comes up. These live here rather than floating over the
          picture because crop is a judgement about where the edges fall, and a
          bar hovering over the bottom of the image covers the very thing being
          judged. The toolbar is also at its emptiest in this mode: no colour,
          font, step or blur group applies to a crop box. */}
      {tool === "crop" && hasCrop && (
        <div className="btn-group">
          <button type="button" className="btn" onClick={onCancelCrop} title="Cancel crop (Esc)">
            <CrossIcon />
            <span>Cancel</span>
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={onApplyCrop}
            title="Apply crop (Enter)"
          >
            <CheckIcon />
            <span>Apply</span>
          </button>
        </div>
      )}

      {showColor && (
        <div className="btn-group">
          {/* Two controls, not a row of presets: what the colour is now, and a
              way to change it. The OS picker already offers a palette, recent
              colours and an eyedropper, so duplicating a handful of swatches in
              the toolbar only spent space. */}
          <span
            className="color-current"
            style={{ background: color }}
            title={`Current colour ${color}`}
            aria-hidden="true"
          />

          <FavoriteColors
            color={color}
            favorites={favoriteColors}
            onPick={onColorChange}
            onChange={onFavoriteColorsChange}
          />

          <label className="color-pick" title="Choose a colour">
            <input
              type="color"
              value={color}
              onChange={(event) => onColorChange(event.target.value)}
              aria-label="Choose a colour"
            />
          </label>
        </div>
      )}

      {showFontSize && (
        <div className="btn-group">
          <span className="btn-group-label">Size</span>
          <Select
            className="size-select"
            value={fontSize}
            options={FONT_SIZES.map((size) => ({ value: size, label: String(size) }))}
            onChange={onFontSizeChange}
            label="Text size"
          />
        </div>
      )}

      {selected?.type === "step" && (
        <div className="btn-group">
          <button
            type="button"
            className="btn icon-only"
            onClick={() => onReorderStep(-1)}
            title="Give this badge a lower number"
          >
            <MinusIcon />
          </button>
          {/* An anchor, not a label: typing a value restarts the count from
              here, and the badges after it keep counting on from it. Clearing
              the field - or typing the number already showing - removes the
              override, going back to plain array order.

              Three deliberate choices, all about being able to *type* in it:

              `text` with `inputMode="numeric"` rather than `type="number"`,
              because a number input draws native spinner arrows that ate half
              the width of the box and left a target too narrow to click into.

              Uncontrolled, and committed on Enter or blur rather than on every
              keystroke. Committing per keystroke meant typing "12" first
              applied 1 - renumbering every badge after it and pushing an undo
              entry - and then applied 12. The `key` carries the current value,
              so anything that changes the number from outside (the -/+ buttons,
              picking a different badge) remounts the field with it.

              Selecting on focus so the first digit typed replaces what is
              there, instead of landing beside it. */}
          <input
            key={`${selected.id}-${stepNumber ?? ""}`}
            type="text"
            inputMode="numeric"
            className="step-number-input"
            defaultValue={stepNumber ?? ""}
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
              if (event.key === "Escape") {
                event.currentTarget.value = String(stepNumber ?? "");
                event.currentTarget.blur();
              }
            }}
            onBlur={(event) => {
              const raw = event.currentTarget.value.trim();
              if (raw === "") {
                onStepNumberChange(null);
                return;
              }
              const value = Number(raw);
              // Anything that is not a badge number puts the field back rather
              // than guessing at what was meant.
              if (Number.isInteger(value) && value > 0) onStepNumberChange(value);
              else event.currentTarget.value = String(stepNumber ?? "");
            }}
            title="Set this badge's number - later badges keep counting on from it"
            aria-label="Badge number"
          />
          <button
            type="button"
            className="btn icon-only"
            onClick={() => onReorderStep(1)}
            title="Give this badge a higher number"
          >
            <PlusIcon />
          </button>
        </div>
      )}

      {selected?.type === "blur" && (
        <div className="btn-group">
          <button
            type="button"
            className="btn"
            onClick={onToggleBlurMode}
            title="Switch between blur and pixelate"
          >
            {selected.mode === "blur" ? <DropletIcon /> : <MosaicIcon />}
            <span>{selected.mode === "blur" ? "Blur" : "Pixelate"}</span>
          </button>
          <input
            type="range"
            className="blur-level-slider"
            min={BLUR_LEVEL_MIN}
            max={BLUR_LEVEL_MAX}
            value={blurLevel}
            onChange={(event) => onBlurLevelChange(Number(event.target.value))}
            title="Blur/pixelate strength"
            aria-label="Blur strength"
          />
          <span className="btn-group-label blur-level-value">{blurLevel}</span>
        </div>
      )}

      <div className="toolbar-spacer" />

      {status && <span className="status">{status}</span>}

      {actions}
    </div>
  );
}


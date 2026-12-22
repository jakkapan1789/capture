/**
 * An on/off switch.
 *
 * A `button` with `role="switch"` rather than a styled checkbox: it carries its
 * own state to assistive technology, and Space/Enter already activate it, so
 * there is no keyboard handling to get wrong. The visible track and knob are
 * drawn with CSS from `aria-checked`, which keeps what is on screen and what is
 * announced from ever disagreeing.
 *
 * The slide only plays once the user has clicked it. Settings render before
 * their values load, so a switch that is really on first draws as off and then
 * flips - animated, that read as the switch toggling itself as the page opened.
 */
import { useState } from "react";

interface Props {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** Labels the switch for screen readers; the visible text sits beside it. */
  label: string;
}

export default function Toggle({ checked, onChange, disabled = false, label }: Props) {
  const [touched, setTouched] = useState(false);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={touched ? "toggle animated" : "toggle"}
      disabled={disabled}
      onClick={() => {
        setTouched(true);
        onChange(!checked);
      }}
    >
      <span className="toggle-knob" />
    </button>
  );
}

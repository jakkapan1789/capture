/**
 * The frame around the area a scrolling capture is watching.
 *
 * Its own window, and the window *is* the frame - Rust places it at the captured
 * rectangle, grown by a few pixels on each side, so there is no rectangle to
 * position inside it and no coordinates to convert. An earlier version covered
 * the whole monitor and drew the rectangle at translated coordinates within it;
 * the translation was wrong and the frame did not sit where the drag had been.
 *
 * Click-through, so the scrolling this exists to show still reaches the app
 * underneath - which is also why the Stop button is not here. Click-through is
 * all or nothing per window, so the controls stay in the picker's window.
 */
export default function ScrollOutline() {
  return <div className="scroll-outline" />;
}

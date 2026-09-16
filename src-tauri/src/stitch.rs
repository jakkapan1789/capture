//! Joining a scrolling capture back into one tall image.
//!
//! Frames arrive one at a time, each one the same rectangle of the screen taken
//! a moment apart while the user scrolls. Consecutive frames overlap; the job is
//! to work out by how much and keep only what is new.
//!
//! # Why this is not photo stitching
//!
//! Aligning photographs needs correlation, feature matching and sub-pixel
//! sampling, because no two exposures produce identical pixels. A screen is the
//! opposite: the same content rendered twice is the *same bytes*. So the offset
//! between two frames can be found by exact row matching, which is both simpler
//! and exact - there is no "close enough" result to tune a threshold against.
//!
//! # What a real page does to this
//!
//! Four things break a naive version, and none is the one you would guess.
//!
//! **Rows that repeat carry no position.** A solid header, or the white space
//! either side of a paragraph, is a run of identical rows - and a run of
//! identical rows matches itself at *every* offset. Measuring from the top of
//! the frame therefore finds an offset of one, and the capture crawls forward a
//! row at a time appending a header to itself. The band the offset is measured
//! from has to be chosen for being *unlike* its neighbours.
//!
//! **"Identical between frames" is not "pinned".** The first version measured
//! the unscrolling bands by counting rows that matched at the same position,
//! which also counts every blank row that happened to look the same - on a
//! plain document it swallowed a third of the frame, leaving too little room to
//! find any realistic scroll step, and every frame came back as a break. So
//! nothing is measured up front. The extent of the scrolling area is read off
//! the match itself: it is exactly as far down as the correspondence holds.
//!
//! **The foot of the scrolling area moves about.** Where the scrolling content
//! stops is read off the match, and that reading is only as steady as the page
//! is: a picture finishing loading low in the view shortens it for one frame.
//! Cutting each frame at its own reading duplicates a band of rows and loses the
//! same number further down. The boundary has to be reconciled against the one
//! the previous frame was cut at - see `take_new_rows`.
//!
//! **A page of rows all one height matches at every multiple of that height.**
//! A mail list, a table, a file listing: the offset is genuinely ambiguous from
//! the pixels alone, and the guard against picking one of them is only as good
//! as the distance searched. Searching a different distance per band silently
//! defeats it - see `pass`.

use anyhow::{anyhow, Result};
use image::RgbaImage;

/// How many consecutive rows must line up before an offset is believed.
///
/// A single row matching means little - a page of body text has many identical
/// blank rows, and any of them would do. A run of two dozen is specific enough
/// to land on one offset and no other, while staying far smaller than any
/// realistic scroll step.
const MATCH_BAND: u32 = 24;

/// Distinct rows that make a band specific enough to measure an offset from.
const ENOUGH_VARIETY: usize = 4;

/// Segments a row is averaged down to when asking whether two rows are merely
/// alike. Used only to explain a failure, never to decide where a frame goes.
const SEGMENTS: usize = 24;

/// How far a segment average may move and still count as the same row redrawn.
const SEGMENT_TOLERANCE: u8 = 12;

/// Rows sampled when explaining a failure, rather than all of them.
///
/// The explanation compares every sampled row against every row of the previous
/// frame, so the cost is quadratic and it runs on the frame that just failed -
/// which on an application this does not work with is every frame. Every fourth
/// row says the same thing for a quarter of the price.
const EXPLAIN_STRIDE: usize = 4;

/// A row reduced to segment averages.
type Mark = [u8; SEGMENTS];

/// Why a frame joined on where it did, or why it did not.
///
/// This exists because "scrolling capture does not work in this application"
/// was, for a long time, all anyone could say - and the three failures below
/// want completely different things done about them. Reported out to the UI so
/// the answer comes from the machine it fails on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Diagnosis {
    /// Frames matched byte for byte, as a screen normally allows.
    Exact,
    /// No single offset fits, but the rows are all still there byte for byte.
    /// A page of identical rows - a mail list, a table - genuinely cannot say
    /// how far it moved.
    Repeats,
    /// The rows are recognisable but not identical: the application is drawing
    /// its content afresh rather than moving it, so nothing matches exactly
    /// anywhere. Fractional display scaling is the usual reason.
    Redrawn,
    /// The two frames have little in common. Whatever is in the region is
    /// changing on its own rather than scrolling.
    Changed,
}

/// What one frame added.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Advance {
    /// The picture had not moved since the last frame, so nothing was added.
    Unchanged,
    /// The picture moved this far. That is what the frame added too, except on
    /// a frame where the foot of the scrolling area moved as well - see
    /// `take_new_rows`.
    Added(u32),
    /// No overlap could be found: the view jumped by more than a frame, and
    /// whatever lies between the two is content nobody captured.
    Lost,
}

/// Accumulates overlapping frames into one tall image.
pub struct Stitcher {
    width: u32,
    frame_height: u32,
    /// Rows collected so far, RGBA, `width * 4` bytes each.
    rows: Vec<Vec<u8>>,
    /// The frame the next one will be compared against, and its row hashes.
    previous: RgbaImage,
    previous_hashes: Vec<u64>,
    /// What the last frame did, and why.
    diagnosis: Diagnosis,
    /// Where the scrolling area ends in a frame - the boundary every frame is
    /// cut at, and the one thing the collected rows are contiguous *because* of.
    ///
    /// Anything below it is pinned to the foot of the view, held back rather
    /// than appended so a status bar is written once at the end of the finished
    /// image instead of every time the page moves. It starts at the full frame
    /// height, since nothing is known to be pinned until a match has shown it.
    cut: u32,
}

fn row_bytes(image: &RgbaImage, y: u32) -> &[u8] {
    let stride = image.width() as usize * 4;
    let start = y as usize * stride;
    &image.as_raw()[start..start + stride]
}

fn rows_equal(a: &RgbaImage, ay: u32, b: &RgbaImage, by: u32) -> bool {
    row_bytes(a, ay) == row_bytes(b, by)
}

/// One hash per row, so the offset search compares integers instead of scanlines.
///
/// The search tries many candidate bands at many offsets; done on raw bytes that
/// is millions of scanline comparisons per frame, which at three frames a second
/// is not affordable. Hashing each row once turns the inner loop into integer
/// equality, and the band that wins is checked against the real bytes afterwards
/// so a collision cannot decide anything.
fn hash_rows(image: &RgbaImage) -> Vec<u64> {
    (0..image.height())
        .map(|y| {
            let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
            for &byte in row_bytes(image, y) {
                hash ^= u64::from(byte);
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
            hash
        })
        .collect()
}

/// Each row averaged down into `SEGMENTS` brightnesses.
///
/// A hash is no use for asking whether two rows are *nearly* the same, since
/// hashing destroys exactly the nearness the question is about. So the marks
/// stay as small arrays and get compared as numbers. Nothing on the matching
/// path uses them - matching stays exact, which is what makes it trustworthy -
/// and they are computed only when a frame has already failed to match.
fn mark_rows(image: &RgbaImage) -> Vec<Mark> {
    let width = image.width() as usize;
    (0..image.height())
        .map(|y| {
            let row = row_bytes(image, y);
            let mut mark = [0u8; SEGMENTS];
            for (segment, slot) in mark.iter_mut().enumerate() {
                let from = width * segment / SEGMENTS;
                let to = (width * (segment + 1) / SEGMENTS).max(from + 1).min(width);
                let mut total = 0u32;
                for pixel in row[from * 4..to * 4].chunks_exact(4) {
                    total += u32::from(pixel[0]) + u32::from(pixel[1]) + u32::from(pixel[2]);
                }
                *slot = (total / (3 * (to - from) as u32)) as u8;
            }
            mark
        })
        .collect()
}

fn marks_alike(a: &Mark, b: &Mark) -> bool {
    a.iter()
        .zip(b.iter())
        .all(|(x, y)| x.abs_diff(*y) <= SEGMENT_TOLERANCE)
}

impl Stitcher {
    pub fn new(first: RgbaImage) -> Result<Self> {
        if first.width() == 0 || first.height() == 0 {
            return Err(anyhow!("a scrolling capture cannot start from an empty frame"));
        }

        let rows = (0..first.height())
            .map(|y| row_bytes(&first, y).to_vec())
            .collect();

        Ok(Self {
            width: first.width(),
            frame_height: first.height(),
            rows,
            previous_hashes: hash_rows(&first),
            diagnosis: Diagnosis::Exact,
            cut: first.height(),
            previous: first,
        })
    }

    /// How the last frame was joined on, or why it was not.
    pub fn diagnosis(&self) -> Diagnosis {
        self.diagnosis
    }

    /// Rows of pinned content found along the bottom of the view.
    ///
    /// Zero until a frame has shown otherwise, and zero for good on a page with
    /// nothing pinned down there.
    #[cfg(test)]
    fn detected_footer(&self) -> u32 {
        self.frame_height - self.cut
    }

    /// Height of the image built so far, including any held-back footer.
    pub fn height(&self) -> u32 {
        self.rows.len() as u32 + (self.frame_height - self.cut)
    }

    /// Offer the next frame.
    pub fn push(&mut self, frame: RgbaImage) -> Result<Advance> {
        if frame.width() != self.width || frame.height() != self.frame_height {
            return Err(anyhow!(
                "every frame of a scrolling capture must be the same size: expected {}x{}, got {}x{}",
                self.width,
                self.frame_height,
                frame.width(),
                frame.height()
            ));
        }

        let hashes = hash_rows(&frame);

        let Some((at, shift)) = self.find_shift(&frame, &hashes) else {
            // Identical frames are the ordinary case both before the user has
            // started scrolling and after the page will go no further.
            if hashes == self.previous_hashes && self.frames_identical(&frame) {
                self.adopt(frame, hashes);
                return Ok(Advance::Unchanged);
            }

            // Nothing to join this frame onto - but it becomes the frame the
            // next one is measured against all the same. Holding on to the old
            // one instead meant a single flick of the wheel, which easily moves
            // further than a frame in the third of a second between grabs, left
            // every later frame being compared against a position the page had
            // long since left: the capture stopped growing and never restarted.
            // Content was missed either way; this at least resumes.
            self.diagnosis = self.explain(&frame, &hashes);
            self.adopt(frame, hashes);
            return Ok(Advance::Lost);
        };

        let scroll_end = self.scroll_end(&hashes, at, shift);
        self.take_new_rows(&frame, scroll_end, shift);

        self.diagnosis = Diagnosis::Exact;
        self.adopt(frame, hashes);
        Ok(Advance::Added(shift))
    }

    /// Why no offset was found, asked only once none was.
    ///
    /// Two questions, in order of how much they let us conclude. Are this
    /// frame's rows present in the previous one *byte for byte*, just not at any
    /// one offset? Then the capture is looking at a page that repeats, and no
    /// amount of better matching will help - the offset is not in the pixels.
    /// Failing that, are they present merely *recognisably*? Then the content is
    /// there but is being drawn afresh rather than moved, and exact matching is
    /// the wrong tool for this application. Neither: the region is not scrolling
    /// at all, it is changing.
    fn explain(&self, frame: &RgbaImage, hashes: &[u64]) -> Diagnosis {
        let sampled = || (0..self.frame_height as usize).step_by(EXPLAIN_STRIDE);
        let total = sampled().count();
        let majority = |count: usize| count * 2 > total;

        let known: std::collections::HashSet<u64> = self.previous_hashes.iter().copied().collect();
        if majority(sampled().filter(|&y| known.contains(&hashes[y])).count()) {
            return Diagnosis::Repeats;
        }

        let marks = mark_rows(frame);
        let was = mark_rows(&self.previous);
        let recognisable = sampled()
            .filter(|&y| was.iter().any(|old| marks_alike(&marks[y], old)))
            .count();

        if majority(recognisable) {
            Diagnosis::Redrawn
        } else {
            Diagnosis::Changed
        }
    }

    /// The finished image, with any pinned footer written once at the foot of it.
    pub fn finish(mut self) -> Result<RgbaImage> {
        // Taken from the last frame rather than the first: a footer that shows
        // a position or a count should read as it did when the capture ended,
        // and the rows below the cut carry straight on from the collected ones.
        for y in self.cut..self.frame_height {
            self.rows.push(row_bytes(&self.previous, y).to_vec());
        }

        let height = self.rows.len() as u32;
        let mut buffer = Vec::with_capacity(self.rows.len() * self.width as usize * 4);
        for row in self.rows {
            buffer.extend_from_slice(&row);
        }

        RgbaImage::from_raw(self.width, height, buffer)
            .ok_or_else(|| anyhow!("the stitched image did not fit its own dimensions"))
    }

    fn adopt(&mut self, frame: RgbaImage, hashes: Vec<u64>) {
        self.previous = frame;
        self.previous_hashes = hashes;
    }

    fn frames_identical(&self, frame: &RgbaImage) -> bool {
        (0..self.frame_height).all(|y| rows_equal(&self.previous, y, frame, y))
    }

    /// Where the scrolling area stops, read off the match that was just found.
    ///
    /// Below the scrolling area sits anything pinned to the bottom of the view.
    /// Pinned content does *not* move by `shift`, so the correspondence that
    /// holds all the way down a scrolling page breaks exactly where that content
    /// begins - which makes the break the measurement, with nothing to configure
    /// and nothing to detect up front.
    fn scroll_end(&self, hashes: &[u64], at: u32, shift: u32) -> u32 {
        // Rows below this have scrolled in from outside and have no counterpart
        // in the previous frame to be compared against.
        let comparable = self.frame_height - shift;

        // Counted from the bottom up, not from the top down. Pinned content
        // reaches the foot of the view, so the run of rows that fail to
        // correspond runs to the bottom too - whereas searching downwards for
        // the *first* failure calls everything below it pinned, and a single row
        // that changed for its own reasons is enough to trigger that. A picture
        // finishing loading, a row highlighting under the pointer, a caret
        // blinking: any one of them cut the frame short and had the rest
        // re-appear at the end of the finished image as a band that did not
        // belong there.
        let mut y = comparable;
        while y > at && hashes[(y - 1) as usize] != self.previous_hashes[(y - 1 + shift) as usize] {
            y -= 1;
        }

        if y == comparable {
            // The correspondence held to the last comparable row: nothing is
            // pinned along the bottom.
            self.frame_height
        } else {
            y + shift
        }
    }

    /// Append what this frame added, and move the cut to where it now is.
    ///
    /// The collected rows run contiguously only while every frame is cut at the
    /// same place, and `scroll_end` is a *measurement* - it moves whenever
    /// something near the foot of the view draws itself. A picture finishing
    /// loading, a row lighting up, a toast sliding in: any of them shortens the
    /// correspondence, and appending the bottom `shift` rows of a boundary that
    /// has moved up re-appends rows already collected. That is where the
    /// duplicated bands came from, each one paid for by the same number of rows
    /// going missing further down - every frame reporting success throughout.
    ///
    /// So the new boundary is applied to the previous frame as well as this one.
    /// Rows the last frame contributed below it were not scrolling content after
    /// all and are dropped; the frame is then read from wherever the collected
    /// rows now end, which is `shift` above whichever cut is the higher up. A
    /// boundary that moves back down is the same reconciliation in reverse, and
    /// hands back the rows the shorter cut had passed over.
    fn take_new_rows(&mut self, frame: &RgbaImage, scroll_end: u32, shift: u32) {
        // The boundary moved up: rows the last frame contributed below it were
        // not scrolling content after all.
        let stranded = self.cut.saturating_sub(scroll_end).min(self.rows.len() as u32);
        self.rows.truncate(self.rows.len() - stranded as usize);

        // The boundary moved down, by further than the page has since moved:
        // rows the old cut passed over are content after all, and this frame has
        // already carried them off its top. They are taken from the frame that
        // still holds them, which is the only place left that does.
        for y in self.cut..shift.min(scroll_end) {
            self.rows.push(row_bytes(&self.previous, y).to_vec());
        }

        // Whatever of this frame the collected rows do not already reach.
        for y in self.cut.min(scroll_end).saturating_sub(shift)..scroll_end {
            self.rows.push(row_bytes(frame, y).to_vec());
        }

        self.cut = scroll_end;
    }

    /// How far the picture scrolled, and the band of rows that showed it.
    ///
    /// Bands are tried from the top of the frame downwards until one *decides*
    /// the question. Three things stop a band deciding it, and all three were
    /// found by watching this fail on real pages rather than by thinking about
    /// it beforehand:
    ///
    /// * **Too few distinct rows.** A run of identical rows - a solid header,
    ///   the white space beside a paragraph - matches itself at every offset, so
    ///   it can only produce a wrong answer.
    /// * **Unchanged from the previous frame in place.** That is what pinned
    ///   content looks like, and it exists nowhere else to be found.
    /// * **Straddling the two.** A band that covers the bottom of a sticky
    ///   header *and* the top of the scrolling content below it can never match
    ///   anywhere, because no single offset moves both halves. This is the one
    ///   that cannot be screened out by looking at the band alone - which is why
    ///   the loop tries the next band rather than giving up on the frame.
    ///
    /// An offset also has to be the *only* offset. A band that lines up twice
    /// has found a page that repeats itself, and picking either would be a
    /// guess, so that band decides nothing.
    ///
    /// That last rule is only as good as the distance searched, which is what
    /// `pass` exists to keep honest - see there.
    fn find_shift(&self, frame: &RgbaImage, hashes: &[u64]) -> Option<(u32, u32)> {
        let band = MATCH_BAND.min(self.frame_height);
        if self.frame_height <= band {
            return None;
        }
        let span = self.frame_height - band;

        // Bands are taken from the top `last_at` rows and the rest of the frame
        // is the distance searched, so the two trade off against each other. The
        // early passes spend the frame on band positions, which is what catches
        // a page that repeats; the last one spends all of it on reach, so a
        // scroll of nearly a whole frame is still measurable. Reach only matters
        // when the earlier passes found nothing to go on, so it comes last.
        for last_at in [span / 4, span / 2, 0] {
            if let Some(found) = self.pass(frame, hashes, band, last_at, span - last_at) {
                return Some(found);
            }
        }

        None
    }

    /// One sweep of band positions, every band searching the same distance.
    ///
    /// The equal distance is the point. The distance available to a band used to
    /// be whatever was left below it, which quietly broke the "only offset" rule
    /// on any page built out of rows of one height - a mail list, a table, a
    /// file listing. Such a page matches at *every* multiple of the row pitch, so
    /// a band near the top sees several offsets and rightly decides nothing; but
    /// a band far enough down has room for only the smallest of them, calls it
    /// unique, and it is wrong by construction - it is the true scroll modulo the
    /// row pitch. Nothing reported this. The picture came out mis-joined and
    /// short, with every frame claiming success.
    ///
    /// So one distance for the whole sweep, and the offsets the bands agree on
    /// are intersected rather than taken from whichever band spoke first. A page
    /// that really does repeat leaves more than one survivor and is reported as a
    /// break, which is the honest answer: nothing in the pixels distinguishes the
    /// offsets, so there is nothing to choose between them. A page whose rows
    /// merely *look* alike - a real mail list, where every subject differs -
    /// leaves exactly one, and is stitched correctly.
    fn pass(
        &self,
        frame: &RgbaImage,
        hashes: &[u64],
        band: u32,
        last_at: u32,
        limit: u32,
    ) -> Option<(u32, u32)> {
        if limit == 0 {
            return None;
        }

        let row = |index: u32| index as usize;

        // The band a surviving offset was first measured at. `scroll_end` needs a
        // row known to be inside the scrolling area, and this is one.
        let mut anchor = None;
        let mut agreed: Vec<u32> = Vec::new();

        // Every third row: the band is far wider than the step, so this cannot
        // step over a usable stretch, and it keeps the scan cheap on a tall frame.
        for at in (0..=last_at).step_by(3) {
            let pinned = (0..band).all(|r| hashes[row(at + r)] == self.previous_hashes[row(at + r)]);
            if pinned {
                continue;
            }

            let distinct = 1 + (1..band)
                .filter(|&r| hashes[row(at + r - 1)] != hashes[row(at + r)])
                .count();
            if distinct < ENOUGH_VARIETY {
                continue;
            }

            let matches: Vec<u32> = (1..=limit)
                .filter(|&shift| {
                    (0..band)
                        .all(|r| self.previous_hashes[row(at + shift + r)] == hashes[row(at + r)])
                })
                .collect();

            // A band that matches nowhere is the straddling case, and says
            // nothing about the offset either way - intersecting it in would
            // wipe out what the other bands do know.
            if matches.is_empty() {
                continue;
            }

            if anchor.is_none() {
                anchor = Some(at);
                agreed = matches;
                continue;
            }

            agreed.retain(|shift| matches.contains(shift));
            if agreed.is_empty() {
                // Two bands of the same frame that cannot both be right. Whatever
                // this frame is, it is not this frame scrolled.
                return None;
            }
            if agreed.len() == 1 {
                break;
            }
        }

        let at = anchor?;
        let [shift] = agreed[..] else {
            return None;
        };

        // Hashes narrowed it to one offset; the bytes decide it.
        (0..band)
            .all(|r| rows_equal(&self.previous, at + shift + r, frame, at + r))
            .then_some((at, shift))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tall image whose every row is a different, recognisable colour.
    ///
    /// Row `y` is filled with a value derived from `y`, so a stitched result can
    /// be compared against the original exactly - if any row is duplicated,
    /// dropped or reordered, the comparison says so.
    fn ruler(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |_, y| {
            image::Rgba([(y % 251) as u8, (y / 251) as u8, ((y * 7) % 253) as u8, 255])
        })
    }

    /// The `height`-tall window of `source` starting at `top`, with optional
    /// bands of pinned content drawn over the top and bottom of it.
    fn window(
        source: &RgbaImage,
        top: u32,
        height: u32,
        sticky_top: u32,
        sticky_bottom: u32,
    ) -> RgbaImage {
        RgbaImage::from_fn(source.width(), height, |x, y| {
            if y < sticky_top {
                image::Rgba([9, 9, 9, 255])
            } else if y >= height - sticky_bottom {
                image::Rgba([200, 0, 200, 255])
            } else {
                *source.get_pixel(x, top + y)
            }
        })
    }

    fn assert_same(left: &RgbaImage, right: &RgbaImage) {
        assert_eq!(
            (left.width(), left.height()),
            (right.width(), right.height()),
            "size"
        );
        for y in 0..left.height() {
            assert_eq!(row_bytes(left, y), row_bytes(right, y), "row {y} differs");
        }
    }

    /// The plain case: a page scrolled in even steps, nothing pinned.
    #[test]
    fn rebuilds_a_page_scrolled_in_even_steps() {
        let page = ruler(40, 500);
        let frame_height = 120;
        let step = 50;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        let mut top = step;
        while top + frame_height <= page.height() {
            let advance = stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap();
            assert_eq!(advance, Advance::Added(step), "at scroll {top}");
            top += step;
        }

        let stitched = stitcher.finish().unwrap();
        let covered = top - step + frame_height;
        assert_same(&stitched, &window(&page, 0, covered, 0, 0));
    }

    /// Uneven steps are what a human scrolling by hand actually produces.
    #[test]
    fn rebuilds_a_page_scrolled_by_hand() {
        let page = ruler(40, 600);
        let frame_height = 150;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        let mut top = 0;
        for step in [17, 63, 8, 91, 44, 120, 5] {
            top += step;
            stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap();
        }

        let stitched = stitcher.finish().unwrap();
        assert_same(&stitched, &window(&page, 0, top + frame_height, 0, 0));
    }

    /// A sticky header must appear once, and must not be mistaken for the page
    /// standing still.
    #[test]
    fn a_pinned_header_is_kept_once_and_does_not_hide_the_scrolling() {
        let page = ruler(40, 400);
        let (frame_height, sticky, step) = (120, 30, 40);

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, sticky, 0)).unwrap();
        let mut top = step;
        while top + frame_height <= page.height() {
            let advance = stitcher
                .push(window(&page, top, frame_height, sticky, 0))
                .unwrap();
            assert_eq!(advance, Advance::Added(step), "pinned header hid the scroll");
            top += step;
        }

        let stitched = stitcher.finish().unwrap();
        // One header band, then the page from where the first frame started.
        let header_rows = (0..sticky).filter(|&y| {
            row_bytes(&stitched, y) == row_bytes(&window(&page, 0, frame_height, sticky, 0), y)
        });
        assert_eq!(header_rows.count(), sticky as usize);
        assert_eq!(stitched.height(), (top - step) + frame_height);
    }

    /// A pinned footer belongs at the foot of the finished image, not repeated
    /// through the middle of it.
    #[test]
    fn a_pinned_footer_is_written_once_at_the_end() {
        let page = ruler(40, 400);
        let (frame_height, sticky, step) = (120, 25, 40);
        let footer = image::Rgba([200u8, 0, 200, 255]);

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, sticky)).unwrap();
        let mut top = step;
        while top + frame_height <= page.height() {
            stitcher
                .push(window(&page, top, frame_height, 0, sticky))
                .unwrap();
            top += step;
        }

        let stitched = stitcher.finish().unwrap();
        let is_footer = |y: u32| (0..stitched.width()).all(|x| *stitched.get_pixel(x, y) == footer);

        for y in 0..stitched.height() - sticky {
            assert!(!is_footer(y), "footer band repeated at row {y}");
        }
        for y in (stitched.height() - sticky)..stitched.height() {
            assert!(is_footer(y), "footer missing from the end, row {y}");
        }
    }

    /// Scrolling stops. The frames that arrive afterwards must add nothing.
    #[test]
    fn a_still_picture_adds_nothing() {
        let page = ruler(40, 300);
        let frame = window(&page, 60, 120, 0, 0);

        let mut stitcher = Stitcher::new(frame.clone()).unwrap();
        let before = stitcher.height();

        assert_eq!(stitcher.push(frame.clone()).unwrap(), Advance::Unchanged);
        assert_eq!(stitcher.push(frame).unwrap(), Advance::Unchanged);
        assert_eq!(stitcher.height(), before);
    }

    /// Scrolling further than a whole frame in one step leaves a gap, and a gap
    /// must be reported rather than papered over by butting the two together.
    #[test]
    fn a_jump_past_the_overlap_is_reported() {
        let page = ruler(40, 800);
        let frame_height = 100;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        let advance = stitcher
            .push(window(&page, frame_height + 200, frame_height, 0, 0))
            .unwrap();
        assert_eq!(advance, Advance::Lost);
    }

    /// A page like a real one: mostly blank, with content here and there.
    ///
    /// `ruler` gives every row its own colour, which is the easiest thing there
    /// is to stitch and the least like a document. A real page is long runs of
    /// identical blank rows - and those are what a careless frozen-band
    /// measurement mistakes for content that is pinned in place.
    fn document(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| {
            if y > 8 && y % 24 < 3 && x % 37 < 22 {
                image::Rgba([(y % 97) as u8, 40, 40, 255])
            } else {
                image::Rgba([255, 255, 255, 255])
            }
        })
    }

    #[test]
    fn stitches_a_page_whose_background_is_blank() {
        let page = document(60, 500);
        let (frame_height, step) = (120, 40);

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        let mut top = step;
        while top + frame_height <= page.height() {
            stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap();
            top += step;
        }

        assert_eq!(
            stitcher.height(),
            (top - step) + frame_height,
            "blank background stopped the stitching"
        );
    }

    /// A list of fixed-height rows, drawn the same way down the whole page.
    ///
    /// Neither `ruler` nor `document` has this shape: both vary as they go, so
    /// neither can match at more than one offset, and between them they left the
    /// case that actually matters - a mail list, a table, a file listing -
    /// untested. `item` is the row pitch.
    fn list(width: u32, height: u32, item: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| match y % item {
            0 => image::Rgba([180, 180, 180, 255]),
            n if n < 7 => image::Rgba([if x % 3 == 0 { 60 } else { 20 }, 30, 30, 255]),
            _ => image::Rgba([250, 250, 250, 255]),
        })
    }

    /// The same list, with something of its own on every row - the way a real
    /// mail list has a different subject in each one.
    fn list_with_distinct_items(width: u32, height: u32, item: u32) -> RgbaImage {
        let mut page = list(width, height, item);
        for y in (3..page.height()).step_by(item as usize) {
            let n = (y / item) as u8;
            for x in 10..(10 + u32::from(n % 40)).min(width) {
                page.put_pixel(x, y, image::Rgba([n.wrapping_mul(37), 200, 90, 255]));
            }
        }
        page
    }

    /// A page whose rows really are interchangeable cannot say how far it moved,
    /// and must say so rather than pick the smallest offset that fits.
    ///
    /// This is the bug this pair of tests exists for: every frame came back
    /// `Added`, every offset was the true scroll modulo the row pitch, and the
    /// finished picture was mis-joined and about half the height it should have
    /// been - with nothing anywhere reporting a problem.
    #[test]
    fn a_page_of_identical_rows_is_reported_rather_than_guessed_at() {
        for &(frame_height, item, step) in &[(1200u32, 96u32, 150u32), (240, 32, 60)] {
            let page = list(80, 3000, item);

            let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
            let mut top = step;
            while top + frame_height <= page.height() {
                let advance = stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap();
                assert!(
                    !matches!(advance, Advance::Added(n) if n != step),
                    "item {item} step {step}: guessed a wrong offset {advance:?} at scroll {top}"
                );
                top += step;
            }
        }
    }

    /// The same list once its rows are told apart, which is what a real one is.
    /// Here there *is* an answer in the pixels, and it has to be found.
    #[test]
    fn a_list_whose_rows_differ_is_stitched_in_full() {
        let (frame_height, item, step) = (1200, 96, 150);
        let page = list_with_distinct_items(80, 3000, item);

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        let mut top = step;
        while top + frame_height <= page.height() {
            let advance = stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap();
            assert_eq!(advance, Advance::Added(step), "at scroll {top}");
            top += step;
        }

        let stitched = stitcher.finish().unwrap();
        assert_same(&stitched, &window(&page, 0, (top - step) + frame_height, 0, 0));
    }

    /// A page carrying text on nearly every row, the way a mail list at reading
    /// size does - as opposed to `document`, which is mostly blank.
    fn dense(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| {
            let line = y % 16;
            let ink = line < 11 && line != 5 && {
                let word = (x / 7 + y / 16 * 3) % 11;
                word != 0 && (x + y * 5) % 3 != 0
            };
            if ink {
                image::Rgba([30, 30, 34, 255])
            } else {
                image::Rgba([252, 252, 250, 255])
            }
        })
    }

    /// The same frame, redrawn.
    ///
    /// An application that re-rasterises as it scrolls hands back the same
    /// content with different bytes. What changes is the antialiasing: pixels
    /// along each edge are resampled and can move a long way, while everything
    /// either side of an edge is untouched. `nudge` stands for the frame number,
    /// since the same row drawn in two frames comes out differently.
    fn redrawn(frame: &RgbaImage, nudge: u8) -> RgbaImage {
        let edge = |x: u32, y: u32| {
            let here = frame.get_pixel(x, y)[0];
            [(1i64, 0i64), (-1, 0), (0, 1), (0, -1)].iter().any(|(dx, dy)| {
                let (nx, ny) = (x as i64 + dx, y as i64 + dy);
                nx >= 0
                    && ny >= 0
                    && nx < frame.width() as i64
                    && ny < frame.height() as i64
                    && frame.get_pixel(nx as u32, ny as u32)[0].abs_diff(here) > 32
            })
        };

        RgbaImage::from_fn(frame.width(), frame.height(), |x, y| {
            let mut pixel = *frame.get_pixel(x, y);
            if !edge(x, y) {
                return pixel;
            }
            let by = 40 + nudge % 24;
            for channel in 0..3 {
                pixel[channel] = if (x + y + u32::from(nudge)) % 2 == 0 {
                    pixel[channel].saturating_add(by)
                } else {
                    pixel[channel].saturating_sub(by)
                };
            }
            pixel
        })
    }

    /// An application that redraws as it scrolls has to be told apart from one
    /// that repeats and from one that is not scrolling, because the three want
    /// different things done about them and only the machine it fails on can
    /// say which is happening.
    #[test]
    fn a_page_redrawn_as_it_scrolls_is_reported_as_redrawn() {
        let page = dense(400, 2400);
        let frame_height = 600;

        let mut stitcher = Stitcher::new(redrawn(&window(&page, 0, frame_height, 0, 0), 0)).unwrap();
        let advance = stitcher
            .push(redrawn(&window(&page, 90, frame_height, 0, 0), 1))
            .unwrap();

        assert_eq!(advance, Advance::Lost, "exact matching cannot join a redrawn frame");
        assert_eq!(stitcher.diagnosis(), Diagnosis::Redrawn);
    }

    /// A page of interchangeable rows has its rows all present byte for byte;
    /// what it lacks is a single offset that fits them.
    #[test]
    fn a_page_of_identical_rows_is_reported_as_repeating() {
        let page = list(80, 3000, 96);
        let frame_height = 1200;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        stitcher.push(window(&page, 150, frame_height, 0, 0)).unwrap();

        assert_eq!(stitcher.diagnosis(), Diagnosis::Repeats);
    }

    /// A region whose content is changing on its own is neither of the above.
    #[test]
    fn a_region_that_is_not_scrolling_says_so() {
        let page = ruler(60, 900);
        let mut stitcher = Stitcher::new(window(&page, 0, 200, 0, 0)).unwrap();

        let noise = RgbaImage::from_fn(60, 200, |x, y| {
            image::Rgba([((x * 31 + y * 17) % 255) as u8, (y % 97) as u8, 12, 255])
        });
        assert_eq!(stitcher.push(noise).unwrap(), Advance::Lost);
        assert_eq!(stitcher.diagnosis(), Diagnosis::Changed);
    }

    /// A frame that joins on cleanly reports nothing wrong.
    #[test]
    fn an_ordinary_scroll_is_diagnosed_as_exact() {
        let page = ruler(40, 500);
        let mut stitcher = Stitcher::new(window(&page, 0, 120, 0, 0)).unwrap();
        stitcher.push(window(&page, 50, 120, 0, 0)).unwrap();
        assert_eq!(stitcher.diagnosis(), Diagnosis::Exact);
    }

    /// The real sequence: the timer fires before the user has begun to scroll,
    /// so the first pair of frames is identical. Whatever is learned from a pair
    /// of frames has to survive that.
    #[test]
    fn a_still_first_frame_does_not_break_what_follows() {
        let page = document(60, 500);
        let (frame_height, step) = (120, 40);
        let first = window(&page, 0, frame_height, 0, 0);

        let mut stitcher = Stitcher::new(first.clone()).unwrap();
        assert_eq!(stitcher.push(first).unwrap(), Advance::Unchanged);

        let mut top = step;
        while top + frame_height <= page.height() {
            stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap();
            top += step;
        }

        assert_eq!(
            stitcher.height(),
            (top - step) + frame_height,
            "a still first frame stopped everything after it"
        );
    }

    /// The same, with the sticky header a real site has. This is the shape of
    /// the failure reported from the app: nothing was ever appended.
    #[test]
    fn a_still_first_frame_then_a_pinned_header() {
        let page = document(60, 500);
        let (frame_height, sticky, step) = (120, 40, 40);
        let first = window(&page, 0, frame_height, sticky, 0);

        let mut stitcher = Stitcher::new(first.clone()).unwrap();
        assert_eq!(stitcher.push(first).unwrap(), Advance::Unchanged);

        let mut top = step;
        while top + frame_height <= page.height() {
            stitcher
                .push(window(&page, top, frame_height, sticky, 0))
                .unwrap();
            top += step;
        }

        assert_eq!(
            stitcher.height(),
            (top - step) + frame_height,
            "a pinned header after a still start stopped the stitching"
        );
    }

    /// One row changing for its own reasons must not be read as pinned content.
    ///
    /// Pages do this constantly - a picture finishes loading, a row lights up
    /// under the pointer. Treating the first such row as the top of a pinned
    /// band threw away everything below it and put it back at the end of the
    /// finished image, which is what a real capture of a search page showed:
    /// the site header re-appearing two thirds of the way down.
    #[test]
    fn a_patch_that_changed_on_its_own_is_not_a_pinned_footer() {
        let page = ruler(40, 400);
        let (frame_height, step) = (120, 30);

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();

        let mut top = step;
        while top + frame_height <= page.height() {
            let mut frame = window(&page, top, frame_height, 0, 0);
            // Something halfway down repaints itself, unrelated to scrolling.
            for x in 0..frame.width() {
                frame.put_pixel(x, frame_height / 2, image::Rgba([1, 2, 3, 255]));
            }
            stitcher.push(frame).unwrap();
            top += step;
        }

        // Nothing on this page is pinned along the bottom, so nothing should
        // have been held back. Asserting on the height alone would prove
        // nothing: a wrongly-detected footer is trimmed off the front and added
        // back at the end, so the total comes out the same while the content in
        // the middle is wrong.
        assert_eq!(
            stitcher.detected_footer(),
            0,
            "a row that repainted itself was taken for the top of a pinned band"
        );
        assert_eq!(stitcher.height(), (top - step) + frame_height);
    }

    /// One scroll too fast must not end the capture.
    ///
    /// A flick of the wheel can move further than a frame in the third of a
    /// second between grabs. That frame has nothing to join onto - but the ones
    /// after it do, and if the stitcher is still holding the frame from before
    /// the flick it will never match anything again.
    #[test]
    fn recovers_after_one_scroll_that_was_too_fast() {
        let page = ruler(40, 900);
        let frame_height = 120;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        stitcher.push(window(&page, 40, frame_height, 0, 0)).unwrap();

        // Past the overlap: reported, and nothing to add.
        assert_eq!(
            stitcher.push(window(&page, 600, frame_height, 0, 0)).unwrap(),
            Advance::Lost
        );

        // Carrying on scrolling from where the flick landed must work again.
        assert_eq!(
            stitcher.push(window(&page, 640, frame_height, 0, 0)).unwrap(),
            Advance::Added(40),
            "the capture never recovered from a single fast scroll"
        );
    }

    /// The region is fixed for the whole capture; a frame of another size is a
    /// caller error, not something to guess around.
    #[test]
    fn frames_must_all_be_the_same_size() {
        let page = ruler(40, 300);
        let mut stitcher = Stitcher::new(window(&page, 0, 120, 0, 0)).unwrap();
        assert!(stitcher.push(window(&page, 10, 90, 0, 0)).is_err());
    }

    /// Something drawing itself low in the view must not shift where the frame
    /// is cut, because everything collected so far was cut at the old place.
    ///
    /// This is lazy loading, which every long page does: a picture arrives in
    /// the last part of the view a moment after the rows around it. The
    /// correspondence with the previous frame stops where the picture starts,
    /// and reading that as the top of a pinned footer cut the frame short. The
    /// rows between the two boundaries went in twice and the rows that should
    /// have followed them never went in at all - a duplicated band and a jump,
    /// with every frame reporting `Added` and the finished image coming out the
    /// height it should be.
    #[test]
    fn a_patch_drawn_low_in_the_view_does_not_duplicate_a_band() {
        let page = ruler(40, 600);
        let (frame_height, step, patch) = (150u32, 30u32, 20u32);

        // The picture lands in the frame where it loads and stays put on the
        // page afterwards, which is what makes it a one-frame disturbance.
        let loads_at = 3;
        let mut painted = page.clone();

        let mut stitcher = Stitcher::new(window(&painted, 0, frame_height, 0, 0)).unwrap();
        let mut top = step;
        let mut n = 1;
        while top + frame_height <= page.height() {
            if n == loads_at {
                let bottom = top + frame_height - step;
                for y in (bottom - patch)..bottom {
                    for x in 0..painted.width() {
                        painted.put_pixel(x, y, image::Rgba([7, 7, 7, 255]));
                    }
                }
            }
            stitcher.push(window(&painted, top, frame_height, 0, 0)).unwrap();
            top += step;
            n += 1;
        }

        let stitched = stitcher.finish().unwrap();
        assert_same(&stitched, &window(&painted, 0, (top - step) + frame_height, 0, 0));
    }

    /// A footer that only appears once the page starts moving is the same
    /// reconciliation the other way round: the rows it covers were collected
    /// before there was anything to say they were not content.
    #[test]
    fn a_footer_that_appears_after_the_first_frames_is_still_written_once() {
        let page = ruler(40, 500);
        let (frame_height, sticky, step) = (120u32, 25u32, 30u32);
        let footer = image::Rgba([200u8, 0, 200, 255]);

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        let mut top = step;
        let mut n = 1;
        while top + frame_height <= page.height() {
            let showing = if n >= 2 { sticky } else { 0 };
            stitcher
                .push(window(&page, top, frame_height, 0, showing))
                .unwrap();
            top += step;
            n += 1;
        }

        let stitched = stitcher.finish().unwrap();
        let is_footer = |y: u32| (0..stitched.width()).all(|x| *stitched.get_pixel(x, y) == footer);
        for y in 0..stitched.height() - sticky {
            assert!(!is_footer(y), "footer band left in the picture at row {y}");
        }
        for y in (stitched.height() - sticky)..stitched.height() {
            assert!(is_footer(y), "footer missing from the end, row {y}");
        }
    }

    /// A scroll longer than the boundary the last frame was cut at.
    ///
    /// Reachable once a disturbance low in the view has shortened the cut: the
    /// belief is stale, the page then moves further than it, and the rows in
    /// between are in neither the collected image nor this frame. Getting the
    /// arithmetic wrong here is a subtraction below zero, which is a panic in a
    /// debug build and a range of billions of rows in a release one.
    #[test]
    fn a_scroll_longer_than_the_last_cut_is_survivable() {
        let page = ruler(40, 900);
        let frame_height = 150u32;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();

        // A short step, with something drawn over everything below row 30 -
        // which is what shortens the cut.
        let mut disturbed = window(&page, 10, frame_height, 0, 0);
        for y in 30..(frame_height - 10) {
            for x in 0..disturbed.width() {
                disturbed.put_pixel(x, y, image::Rgba([7, 7, 7, 255]));
            }
        }
        stitcher.push(disturbed).unwrap();

        // Now steps longer than the cut that left behind. The first of them has
        // nothing to match against and says so; the point is what the one after
        // it does with a cut that no longer means anything.
        assert_eq!(
            stitcher.push(window(&page, 70, frame_height, 0, 0)).unwrap(),
            Advance::Lost
        );
        let last = window(&page, 130, frame_height, 0, 0);
        assert_eq!(stitcher.push(last.clone()).unwrap(), Advance::Added(60));

        let stitched = stitcher.finish().unwrap();
        for y in 0..frame_height {
            assert_eq!(
                row_bytes(&stitched, stitched.height() - frame_height + y),
                row_bytes(&last, y),
                "row {y} of the last frame is not where the picture ends"
            );
        }
    }
}



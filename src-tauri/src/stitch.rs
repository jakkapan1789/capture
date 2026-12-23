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
//! Several things break a naive version, and none is the one you would guess.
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
//!
//! **Part of the region may not scroll at all.** A documentation page's sticky
//! sidebars, the table of contents beside an article, a mail client's folder
//! pane and message list beside the reading pane, a scrollbar. Rows are
//! matched whole, and a row that is half still pane and half page exists in no
//! other frame - recorded off MDN, half the frames were lost to it. Matching
//! runs on the columns that moved first (`moving_columns`), and the finished
//! image is cropped to the columns that carried the scroll (`kept_columns`),
//! or the still pane comes out repeated in slices down its side.
//!
//! **A header that sticks partway through is a band that lies.** In the frame
//! where it sticks it was still scrolling in the previous one, so it lines up
//! at the distance it travelled, not the distance the page moved. Bands vote
//! rather than the first one deciding - see `pass`.
//!
//! **The end of a page bounces.** Moving back up is recognised and measured
//! from the frame the page left, or settling back down appends rows twice -
//! see `moved_back`.
//!
//! These were found by recording real pages and replaying them - see
//! `replay_recorded_frames`, which is how the next one should be found too.
//!
//! # When the bytes do not match
//!
//! "The same content rendered twice is the same bytes" is true of most
//! applications and false of some. Outlook on Windows at fractional display
//! scaling re-rasterises the message on every scroll, so the antialiasing along
//! every edge comes out differently each time and no row ever matches its
//! counterpart exactly. Exact matching finds nothing there, every frame is a
//! break, and the capture never grows past its first frame.
//!
//! So when exact matching has found nothing, the frame is tried once more with
//! each row reduced to a coarse brightness profile - see `find_redrawn_shift`.
//! Averaging a row down to a few dozen numbers throws away exactly the edge
//! pixels a redraw changes and keeps where the ink is, which is what says where
//! the row came from. It is a fallback and nothing more: exact matching is
//! tried first and decides every frame it can, because an approximate match can
//! only ever be as good as the margin it wins by.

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

/// Segments a row is averaged down to when joining a frame that was redrawn.
///
/// Finer than `SEGMENTS`, because these decide where a frame goes rather than
/// merely explaining why it went nowhere: they have to tell one line of text
/// from the next, and a line of text is told apart by where along it the words
/// fall.
const PROFILE_SEGMENTS: usize = 96;

/// A row reduced to `PROFILE_SEGMENTS` averages.
type Profile = [u8; PROFILE_SEGMENTS];

/// Mean distance per segment at which two profiles are the same row redrawn.
const PROFILE_TOLERANCE: u32 = 10;

/// How far apart a profile's brightest and darkest segments must be for the row
/// to say anything about where it is. Blank rows are alike everywhere, and
/// counting them as agreement would let any offset look convincing.
const PROFILE_VARIETY: u8 = 24;

/// Every second row is enough to find a redrawn frame's offset, and halves the
/// price of a search that runs on every frame of an application that needs it.
const REDRAWN_STRIDE: usize = 2;

/// Sampled rows that must agree before a redrawn offset is believed.
const REDRAWN_MIN_ROWS: usize = 16;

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
    ///
    /// Reported both for a frame joined on by `find_redrawn_shift` and for one
    /// that even that could not place - the UI only speaks up about the second.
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
    /// The previous frame's profiles, kept once computed. An application that
    /// needs them needs them on every frame, and each frame is the previous one
    /// the next time round.
    previous_profiles: Option<Vec<Profile>>,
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
    /// How many of the frames joined on by their scrolling columns alone each
    /// column was seen carrying scrolling content in, and how many such frames
    /// there were. What `finish` crops to - see `kept_columns`.
    scrolled_in: Vec<u32>,
    narrow_joins: u32,
    /// Whether some frame was joined on across the whole width - in which case
    /// every column scrolled and there is nothing to crop.
    joined_whole: bool,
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
            // Eight bytes a step rather than one: the hash is run over every
            // row of up to three frames per grab, and a byte at a time it was
            // most of what a frame cost. Its quality matters little - a band
            // is only ever accepted after its bytes have been compared.
            let row = row_bytes(image, y);
            let mut words = row.chunks_exact(8);
            let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
            for word in &mut words {
                hash ^= u64::from_le_bytes(word.try_into().expect("an eight-byte chunk"));
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3).rotate_left(29);
            }
            for &byte in words.remainder() {
                hash ^= u64::from(byte);
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
            hash
        })
        .collect()
}

/// Each row averaged down into `N` brightnesses.
///
/// A hash is no use for asking whether two rows are *nearly* the same, since
/// hashing destroys exactly the nearness the question is about. So the marks
/// stay as small arrays and get compared as numbers. They are computed only
/// once a frame has already failed to match exactly: exact matching decides
/// every frame it can, which is what makes it trustworthy.
fn mark_rows<const N: usize>(image: &RgbaImage) -> Vec<[u8; N]> {
    let width = image.width() as usize;
    (0..image.height())
        .map(|y| {
            let row = row_bytes(image, y);
            let mut mark = [0u8; N];
            for (segment, slot) in mark.iter_mut().enumerate() {
                let from = width * segment / N;
                let to = (width * (segment + 1) / N).max(from + 1).min(width);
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

/// Whether two profiles are the same row, drawn twice.
///
/// Judged on the total rather than segment by segment. A redraw moves every
/// segment a little, and a row that scrolled by a fraction of a pixel moves a
/// few of them a lot; what it does not do is move the row as a whole the way
/// swapping in a different line of text does.
fn profiles_alike(a: &Profile, b: &Profile) -> bool {
    let budget = PROFILE_TOLERANCE * PROFILE_SEGMENTS as u32;
    let mut total = 0u32;
    for (x, y) in a.iter().zip(b.iter()) {
        total += u32::from(x.abs_diff(*y));
        // Nearly every comparison in the search is between rows that have
        // nothing to do with each other, and most of them say so early.
        if total > budget {
            return false;
        }
    }
    true
}

/// Whether a row has enough going on in it to say where it is.
fn informative(profile: &Profile) -> bool {
    let (low, high) = profile
        .iter()
        .fold((u8::MAX, u8::MIN), |(low, high), &v| (low.min(v), high.max(v)));
    high - low >= PROFILE_VARIETY
}

/// What the fallback made of a frame exact matching could not place.
enum Redraw {
    /// Nothing has moved but the antialiasing.
    Still,
    /// The picture moved `shift` rows, as seen at row `at` of the frame.
    Moved { at: u32, shift: u32 },
    /// No offset stands out: the fallback is no wiser than exact matching.
    Unknown,
}

/// A candidate offset: sampled rows that agree at it, out of those that could.
#[derive(Clone, Copy)]
struct Candidate {
    shift: u32,
    agree: usize,
    eligible: usize,
    first: usize,
}

impl Candidate {
    /// Whether this candidate's share of agreeing rows is the larger, compared
    /// as integers so no rounding decides anything.
    fn beats(&self, other: &Candidate) -> bool {
        self.agree * other.eligible > other.agree * self.eligible
    }

    /// Whether `other` is too close behind this one for this to be trusted.
    ///
    /// Measured on the rows that *disagree*, which is where the two differ: at
    /// the right offset hardly any do, and at a wrong one on an ordinary page a
    /// good share do - even where the page nearly repeats and most rows agree
    /// at both. A page that truly repeats has next to none disagreeing at
    /// either, and that is the case this refuses.
    fn is_rivalled_by(&self, other: &Candidate) -> bool {
        let misses = |c: &Candidate| c.eligible - c.agree;
        // Under one row in twenty astray: as good as a match, whatever this
        // one's own share.
        let other_nearly_exact = misses(other) * 20 < other.eligible;
        // Fewer than three times this one's share astray.
        let other_close = misses(other) * self.eligible < 3 * misses(self) * other.eligible;
        other_nearly_exact || other_close
    }
}

/// How far a channel may move and the pixel still count as standing still, when
/// sorting columns into those that scroll and those that do not. Generous, so an
/// application that redraws its antialiasing on every frame still has panes that
/// read as still.
const IN_PLACE_TOLERANCE: u8 = 32;

/// Share of a column's rows, in tenths, that must have changed for it to count
/// as scrolling. A sticky table of contents lighting up the current heading, or
/// a scrollbar thumb sliding, changes a few rows of its columns - not this many.
const MOVING_TENTHS: u32 = 1;

/// A column carried the scroll in a frame if at least one row in this many did
/// - see `Stitcher::joined_by`.
const CARRIED_EVIDENCE: u32 = 200;

/// Fewest scrolling columns worth matching on alone, as a share of the width.
/// Fewer than that is a caret or a small animation, not a pane.
const MIN_MOVING_SHARE: usize = 50;

/// The columns that changed between two frames, or `None` to match on all of
/// them.
///
/// **Rows are matched whole, so anything in the region that does not scroll
/// stops them matching.** A web page's sticky sidebars, the table of contents
/// beside an article, a mail client's folder pane and message list next to the
/// reading pane, a scrollbar: each sits still while the content beside it moves,
/// so row `y` of one frame is the content's row `y + shift` *joined to* the
/// sidebar's row `y` - which exists nowhere in the previous frame. Only rows
/// where the sidebar happens to be blank at both heights ever matched. Recorded
/// off MDN, half of all frames were lost to this.
///
/// Columns that stand still are left out of the match instead. They carry no
/// information about the scroll anyway: their only possible offset is zero.
/// `None` when every column changed, which is the ordinary case and needs no
/// copy, and when too few did to be a pane rather than a blinking caret.
fn moving_columns(was: &RgbaImage, now: &RgbaImage) -> Option<Vec<u32>> {
    let width = now.width() as usize;
    let mut changed = vec![0u32; width];
    for y in 0..now.height() {
        let (a, b) = (row_bytes(was, y), row_bytes(now, y));
        if a == b {
            continue;
        }
        for ((count, p), q) in changed.iter_mut().zip(a.chunks_exact(4)).zip(b.chunks_exact(4)) {
            // Most pixels of a changed row are still identical; say so cheaply.
            if p != q && p[..3].iter().zip(&q[..3]).any(|(p, q)| p.abs_diff(*q) > IN_PLACE_TOLERANCE) {
                *count += 1;
            }
        }
    }

    let threshold = now.height() * MOVING_TENTHS / 10;
    let moving: Vec<u32> = (0..width as u32)
        .filter(|&x| changed[x as usize] > threshold)
        .collect();

    if moving.len() == width || moving.len() * MIN_MOVING_SHARE < width {
        None
    } else {
        Some(moving)
    }
}

/// `image` with only `columns` kept, in order.
fn narrow(image: &RgbaImage, columns: &[u32]) -> RgbaImage {
    let mut buffer = Vec::with_capacity(columns.len() * image.height() as usize * 4);
    for y in 0..image.height() {
        let row = row_bytes(image, y);
        for &x in columns {
            let x = x as usize * 4;
            buffer.extend_from_slice(&row[x..x + 4]);
        }
    }
    RgbaImage::from_raw(columns.len() as u32, image.height(), buffer)
        .expect("a narrowed frame is exactly its columns by its rows")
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
            previous_profiles: None,
            diagnosis: Diagnosis::Exact,
            cut: first.height(),
            scrolled_in: vec![0; first.width() as usize],
            narrow_joins: 0,
            joined_whole: false,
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

        // Identical frames are the ordinary case both before the user has
        // started scrolling and after the page will go no further.
        if frame.as_raw() == self.previous.as_raw() {
            return Ok(Advance::Unchanged);
        }

        let hashes = hash_rows(&frame);

        // Matched on the columns that scroll first, when part of the region does
        // not - see `moving_columns`. Exact and verified byte for byte, so it is
        // as trustworthy as the full-width match below; it only gets to answer
        // more often.
        let columns = moving_columns(&self.previous, &frame);
        if let Some(columns) = &columns {
            let was = narrow(&self.previous, columns);
            let now = narrow(&frame, columns);
            let (was_hashes, now_hashes) = (hash_rows(&was), hash_rows(&now));
            if let Some((at, shift)) = self.find_shift(&was, &was_hashes, &now, &now_hashes) {
                let scroll_end = self.scroll_end(at, shift, |now, then| {
                    now_hashes[now as usize] == was_hashes[then as usize]
                });
                self.take_new_rows(&frame, scroll_end, shift);
                self.joined_by(&frame, shift);

                self.diagnosis = Diagnosis::Exact;
                self.adopt(frame, hashes);
                return Ok(Advance::Added(shift));
            }
            if self.find_shift(&now, &now_hashes, &was, &was_hashes).is_some() {
                return Ok(self.moved_back());
            }
        }

        let found = self.find_shift(&self.previous, &self.previous_hashes, &frame, &hashes);
        if found.is_none()
            && self
                .find_shift(&frame, &hashes, &self.previous, &self.previous_hashes)
                .is_some()
        {
            return Ok(self.moved_back());
        }

        let Some((at, shift)) = found else {
            // Exact matching is out of answers. An application that redraws as
            // it scrolls still has one, in the rows' profiles.
            let profiles = mark_rows::<PROFILE_SEGMENTS>(&frame);
            let was = self
                .previous_profiles
                .take()
                .unwrap_or_else(|| mark_rows::<PROFILE_SEGMENTS>(&self.previous));

            let mut redraw = self.find_redrawn_shift(&profiles, &was);

            // The same again on the scrolling columns alone. Full width first,
            // because that is what decided every redrawn frame before columns
            // were looked at; this is only for the frames it cannot place.
            let mut narrowed = None;
            if let (Redraw::Unknown, Some(columns)) = (&redraw, &columns) {
                let now = mark_rows::<PROFILE_SEGMENTS>(&narrow(&frame, columns));
                let then = mark_rows::<PROFILE_SEGMENTS>(&narrow(&self.previous, columns));
                redraw = self.find_redrawn_shift(&now, &then);
                narrowed = Some((now, then));
            }

            match redraw {
                Redraw::Still => {
                    // The previous frame stays the reference rather than this
                    // one. A page creeping a pixel at a time - the tail of a
                    // smooth scroll - looks still at every step, and adopting
                    // each frame would drop that pixel every time; measured
                    // against the frame it left, the creep adds up until it is
                    // big enough to be seen.
                    self.previous_profiles = Some(was);
                    return Ok(Advance::Unchanged);
                }
                Redraw::Moved { at, shift } => {
                    let (now, then) = narrowed.as_ref().map_or((&profiles, &was), |(now, then)| (now, then));
                    let scroll_end = self.scroll_end(at, shift, |y, from| {
                        profiles_alike(&now[y as usize], &then[from as usize])
                    });
                    self.take_new_rows(&frame, scroll_end, shift);
                    match (&narrowed, &columns) {
                        (Some(_), Some(_)) => self.joined_by(&frame, shift),
                        _ => self.joined_whole = true,
                    }

                    self.diagnosis = Diagnosis::Redrawn;
                    self.adopt(frame, hashes);
                    self.previous_profiles = Some(profiles);
                    return Ok(Advance::Added(shift));
                }
                Redraw::Unknown => {}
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
            self.previous_profiles = Some(profiles);
            return Ok(Advance::Lost);
        };

        let scroll_end = self.scroll_end(at, shift, |now, then| {
            hashes[now as usize] == self.previous_hashes[then as usize]
        });
        self.take_new_rows(&frame, scroll_end, shift);
        self.joined_whole = true;

        self.diagnosis = Diagnosis::Exact;
        self.adopt(frame, hashes);
        Ok(Advance::Added(shift))
    }

    /// Note which columns carried the scroll, for a frame joined on by its
    /// scrolling columns alone. Called before the frame is adopted.
    ///
    /// A column carries the scroll where its pixels changed in place *and* are
    /// found again exactly `shift` rows further down the previous frame - the
    /// content moved, by as much as the page did. That is a stricter question
    /// than whether the column changed at all, and the difference is the point:
    /// a sticky table of contents lighting up the next heading changes, and so
    /// does a scrollbar whose thumb slides, but neither moves *by the scroll*.
    fn joined_by(&mut self, frame: &RgbaImage, shift: u32) {
        let alike = |p: &[u8], q: &[u8]| {
            p == q || p[..3].iter().zip(&q[..3]).all(|(p, q)| p.abs_diff(*q) <= IN_PLACE_TOLERANCE)
        };

        let mut carried = vec![0u32; self.width as usize];
        for y in 0..self.frame_height - shift {
            let (now, still, moved) = (
                row_bytes(frame, y),
                row_bytes(&self.previous, y),
                row_bytes(&self.previous, y + shift),
            );
            if now == still {
                continue;
            }
            let pixels = now.chunks_exact(4).zip(still.chunks_exact(4)).zip(moved.chunks_exact(4));
            for (count, ((pixel, still), moved)) in carried.iter_mut().zip(pixels) {
                if !alike(pixel, still) && alike(pixel, moved) {
                    *count += 1;
                }
            }
        }

        let enough = (self.frame_height / CARRIED_EVIDENCE).max(1);
        for (x, count) in carried.into_iter().enumerate() {
            if count >= enough {
                self.scrolled_in[x] += 1;
            }
        }
        self.narrow_joins += 1;
    }

    /// The columns the finished image keeps, as a range.
    ///
    /// Everything, unless every frame was joined on by its scrolling columns
    /// alone. Then the columns either side of them never moved, and appending a
    /// frame's new rows appended *their* rows too: a sticky sidebar came out
    /// repeated in slices all the way down the picture beside the content it was
    /// next to, and a scrollbar came out as a column of thumbs. Those columns are
    /// cropped away, so the picture is what scrolled.
    ///
    /// A column counts as scrolling if it carried the scroll in at least a
    /// quarter of those frames, not in any one of them. A page settling in - a
    /// banner scrolling away before the sticky parts stick - really does move
    /// the sidebars by the scroll for a frame or two, and taking the widest
    /// extent ever seen kept them. Not half, or more: the far side of a column
    /// of text only has something in it when a long line passes, and cropping
    /// there cut words off - recorded off Wikipedia.
    ///
    /// Widened over plain columns either side - the margin of a page is blank,
    /// so it never registers as scrolling, but cropping hard against the text
    /// would look cut off. It stops at the first column with anything in it,
    /// which is where a sidebar or scrollbar begins.
    fn kept_columns(&self) -> std::ops::Range<u32> {
        if self.joined_whole || self.narrow_joins == 0 {
            return 0..self.width;
        }
        let mostly = |x: &u32| self.scrolled_in[*x as usize] * 4 >= self.narrow_joins;
        let (Some(mut left), Some(mut right)) =
            ((0..self.width).find(mostly), (0..self.width).rev().find(mostly))
        else {
            return 0..self.width;
        };

        let plain = |x: u32| {
            let first = *self.previous.get_pixel(x, 0);
            (0..self.frame_height).all(|y| *self.previous.get_pixel(x, y) == first)
        };
        while left > 0 && plain(left - 1) {
            left -= 1;
        }
        while right + 1 < self.width && plain(right + 1) {
            right += 1;
        }
        left..right + 1
    }

    /// The page moved back up, by less than a frame.
    ///
    /// Nothing is added, and - the point of telling this apart from a frame that
    /// could not be placed - the previous frame stays the one the next is
    /// measured against. The end of a page bounces: the browser overshoots and
    /// settles a pixel or two back. Treated as a break, the bounced frame became
    /// the reference, so settling back down was read as new content and the
    /// same rows were appended again, every bounce. Measured against the frame
    /// the page left, settling back is simply the same picture again, and a user
    /// scrolling up to look at something and back down loses nothing either.
    fn moved_back(&mut self) -> Advance {
        self.diagnosis = Diagnosis::Exact;
        Advance::Unchanged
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

        let marks = mark_rows::<SEGMENTS>(frame);
        let was = mark_rows::<SEGMENTS>(&self.previous);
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

        let kept = self.kept_columns();
        let bytes = kept.start as usize * 4..kept.end as usize * 4;

        let height = self.rows.len() as u32;
        let mut buffer = Vec::with_capacity(self.rows.len() * bytes.len());
        for row in self.rows {
            buffer.extend_from_slice(&row[bytes.clone()]);
        }

        RgbaImage::from_raw(kept.len() as u32, height, buffer)
            .ok_or_else(|| anyhow!("the stitched image did not fit its own dimensions"))
    }

    /// Make `frame` the one the next is compared against. Its profiles, if the
    /// caller has them, are for the caller to hand over afterwards.
    fn adopt(&mut self, frame: RgbaImage, hashes: Vec<u64>) {
        self.previous = frame;
        self.previous_hashes = hashes;
        self.previous_profiles = None;
    }

    /// Where the scrolling area stops, read off the match that was just found.
    ///
    /// Below the scrolling area sits anything pinned to the bottom of the view.
    /// Pinned content does *not* move by `shift`, so the correspondence that
    /// holds all the way down a scrolling page breaks exactly where that content
    /// begins - which makes the break the measurement, with nothing to configure
    /// and nothing to detect up front.
    ///
    /// `corresponds(y, y + shift)` says whether row `y` of this frame is row
    /// `y + shift` of the previous one - exactly, or as a redraw, depending on
    /// how the offset was found.
    fn scroll_end(&self, at: u32, shift: u32, corresponds: impl Fn(u32, u32) -> bool) -> u32 {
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
        while y > at && !corresponds(y - 1, y - 1 + shift) {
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
    ///
    /// `was` and `was_hashes` are the frame being measured against. Usually the
    /// previous frame as it is, but they may be both frames cut down to the
    /// columns that scroll - see `moving_columns`.
    fn find_shift(
        &self,
        was: &RgbaImage,
        was_hashes: &[u64],
        frame: &RgbaImage,
        hashes: &[u64],
    ) -> Option<(u32, u32)> {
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
            if let Some(found) =
                self.pass(was, was_hashes, frame, hashes, band, last_at, span - last_at)
            {
                return Some(found);
            }
        }

        None
    }

    /// How far a redrawn picture scrolled, found from row profiles.
    ///
    /// Asked only once exact matching has found nothing. The rules are the ones
    /// `find_shift` keeps, restated for rows that can only be *alike*:
    ///
    /// * **Blank rows are no evidence.** They are alike at every offset, so only
    ///   rows with something in them are counted at all.
    /// * **Rows alike in place are pinned, not scrolling.** A header or footer
    ///   is left out of the count, where it would otherwise vote for no
    ///   movement at every offset. If nearly everything is alike in place, the
    ///   page has not moved.
    /// * **The offset has to win clearly.** Being the best is not enough on a
    ///   page that repeats - a mail list is nearly as alike one row pitch on -
    ///   so the best has to beat every offset not beside it by a wide margin,
    ///   or it decides nothing. See `Candidate::is_rivalled_by` for the margin. Its neighbours are excused because a row a
    ///   pixel away from itself is still mostly itself, and a scroll by a
    ///   fraction of a pixel really does sit between two offsets.
    ///
    /// Offsets are compared by the *share* of rows that agree rather than the
    /// count, since a smaller offset leaves more rows to compare and would
    /// otherwise win on quantity.
    fn find_redrawn_shift(&self, now: &[Profile], was: &[Profile]) -> Redraw {
        let height = self.frame_height as usize;

        let sampled: Vec<usize> = (0..height)
            .step_by(REDRAWN_STRIDE)
            .filter(|&y| informative(&now[y]))
            .collect();
        if sampled.len() < REDRAWN_MIN_ROWS {
            return Redraw::Unknown;
        }

        let moving: Vec<usize> = sampled
            .iter()
            .copied()
            .filter(|&y| !profiles_alike(&now[y], &was[y]))
            .collect();
        if moving.len() * 10 <= sampled.len() {
            return Redraw::Still;
        }

        let mut candidates = Vec::new();
        for shift in 1..height {
            let mut eligible = 0;
            let mut agree = 0;
            let mut first = None;
            // `moving` is in order, so the rows with a counterpart this far down
            // are a prefix of it.
            for &y in moving.iter().take_while(|&&y| y + shift < height) {
                eligible += 1;
                if profiles_alike(&now[y], &was[y + shift]) {
                    agree += 1;
                    first.get_or_insert(y);
                }
            }
            // Fewer rows to compare at every larger offset: once too few are
            // left to reach the minimum, none of the rest can either.
            if eligible < REDRAWN_MIN_ROWS {
                break;
            }
            if let Some(first) = first.filter(|_| agree >= REDRAWN_MIN_ROWS) {
                candidates.push(Candidate { shift: shift as u32, agree, eligible, first });
            }
        }

        let Some(best) = candidates
            .iter()
            .copied()
            .reduce(|best, next| if next.beats(&best) { next } else { best })
        else {
            return Redraw::Unknown;
        };

        // Most of the rows that moved have to be where the offset says. At the
        // right one it is nearly all of them; what falls short is content that
        // changed on its own while the page moved.
        if best.agree * 10 < best.eligible * 6 {
            return Redraw::Unknown;
        }

        let rival = candidates
            .iter()
            .filter(|c| c.shift.abs_diff(best.shift) > 2)
            .any(|c| best.is_rivalled_by(c));
        if rival {
            return Redraw::Unknown;
        }

        Redraw::Moved { at: best.first as u32, shift: best.shift }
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
    /// So one distance for the whole sweep, and every band's offsets are counted
    /// rather than taken from whichever band spoke first. A page that really does
    /// repeat has no offset ahead of the others and is reported as a break, which
    /// is the honest answer: nothing in the pixels distinguishes the offsets, so
    /// there is nothing to choose between them. A page whose rows merely *look*
    /// alike - a real mail list, where every subject differs - has one offset far
    /// ahead, and is stitched correctly.
    #[allow(clippy::too_many_arguments)]
    fn pass(
        &self,
        was: &RgbaImage,
        was_hashes: &[u64],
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

        // Every offset any band lines up at: how many bands line up there, and
        // the first of them. `scroll_end` needs a row known to be inside the
        // scrolling area, and that band is one.
        let mut tally: std::collections::HashMap<u32, (usize, u32)> =
            std::collections::HashMap::new();

        // Every third row: the band is far wider than the step, so this cannot
        // step over a usable stretch, and it keeps the scan cheap on a tall frame.
        for at in (0..=last_at).step_by(3) {
            let pinned = (0..band).all(|r| hashes[row(at + r)] == was_hashes[row(at + r)]);
            if pinned {
                continue;
            }

            let distinct = 1 + (1..band)
                .filter(|&r| hashes[row(at + r - 1)] != hashes[row(at + r)])
                .count();
            if distinct < ENOUGH_VARIETY {
                continue;
            }

            // A band that matches nowhere is the straddling case, or the page
            // moved further than this pass looks; it votes for nothing.
            for shift in (1..=limit).filter(|&shift| {
                (0..band).all(|r| was_hashes[row(at + shift + r)] == hashes[row(at + r)])
            }) {
                tally.entry(shift).or_insert((0, at)).0 += 1;
            }
        }

        // The offset most bands agree on, and only if it wins clearly.
        //
        // This was an intersection, taking the first band that spoke as the
        // anchor and stopping as soon as one offset survived - which let a single
        // band decide the frame. A header that *becomes* sticky is exactly such a
        // band: in the previous frame it was still scrolling, further down, so it
        // matches there, at how far it travelled before it stuck rather than how
        // far the page moved. It sits at the top, so it was asked first. Recorded
        // off GitHub, that dropped a heading and a paragraph from the middle of
        // the README while every frame reported success.
        //
        // Counted instead, it is a few bands against the whole page. A page that
        // truly repeats still decides nothing: every band lines up at every
        // multiple of the row pitch, so no offset outnumbers the others.
        let mut ranked: Vec<(u32, (usize, u32))> = tally.into_iter().collect();
        ranked.sort_by(|a, b| b.1 .0.cmp(&a.1 .0).then(a.0.cmp(&b.0)));
        let (shift, (votes, at)) = *ranked.first()?;
        let runner_up = ranked.get(1).map_or(0, |(_, (votes, _))| *votes);
        if votes < 2 * runner_up {
            return None;
        }
        // Hashes chose the offset; the bytes confirm it.
        (0..band)
            .all(|r| rows_equal(was, at + shift + r, frame, at + r))
            .then_some((at, shift))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Replay frames recorded from a real application, in name order.
    ///
    /// `SCROLL_FRAMES=<dir> cargo test --lib replay_recorded_frames -- --ignored
    /// --nocapture` prints what every frame did and writes the stitched result
    /// to `<dir>/stitched.png`. Synthetic pages only ever fail the ways their
    /// author thought of; this is how a failure on a real page is reproduced.
    #[test]
    #[ignore]
    fn replay_recorded_frames() {
        let Ok(dir) = std::env::var("SCROLL_FRAMES") else {
            eprintln!("set SCROLL_FRAMES to a directory of frames");
            return;
        };
        let mut paths: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| {
                path.extension().is_some_and(|ext| ext == "png")
                    && path.file_stem().is_some_and(|stem| stem != "stitched")
            })
            .collect();
        paths.sort();

        // `SCROLL_CROP=x,y,w,h` replays only part of each frame - the region a
        // user would have drawn over one pane of a window.
        let crop: Option<Vec<u32>> = std::env::var("SCROLL_CROP")
            .ok()
            .map(|value| value.split(',').map(|n| n.parse().unwrap()).collect());
        let load = |path: &std::path::Path| {
            let frame = image::open(path).unwrap().to_rgba8();
            match &crop {
                Some(c) => image::imageops::crop_imm(&frame, c[0], c[1], c[2], c[3]).to_image(),
                None => frame,
            }
        };
        let mut stitcher = Stitcher::new(load(&paths[0])).unwrap();
        for path in &paths[1..] {
            let started = std::time::Instant::now();
            let advance = stitcher.push(load(path)).unwrap();
            println!(
                "{} {:?} {:?} height {} ({:?})",
                path.file_name().unwrap().to_string_lossy(),
                advance,
                stitcher.diagnosis(),
                stitcher.height(),
                started.elapsed()
            );
        }
        stitcher
            .finish()
            .unwrap()
            .save(std::path::Path::new(&dir).join("stitched.png"))
            .unwrap();
    }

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

    /// A pane beside the scroll that stays put - a sidebar, a folder list -
    /// with something different on every row, so no whole row of one frame is
    /// ever found in another.
    fn beside_sidebar(page_window: &RgbaImage, sidebar: u32) -> RgbaImage {
        RgbaImage::from_fn(page_window.width() + sidebar, page_window.height(), |x, y| {
            if x < sidebar {
                image::Rgba([(y * 13 % 256) as u8, (x * 31 % 256) as u8, 77, 255])
            } else {
                *page_window.get_pixel(x - sidebar, y)
            }
        })
    }

    /// Whole rows never match when part of the region stands still, which is
    /// what lost half the frames of a documentation page with sticky sidebars
    /// and every frame of a mail client captured with its folder pane. The
    /// scrolling columns alone carry the match, and the still pane is cropped
    /// away rather than repeated down the side of the result.
    #[test]
    fn a_still_pane_beside_the_scroll_neither_stops_it_nor_repeats() {
        let page = ruler(60, 600);
        let frame_height = 150;
        let frame = |top| beside_sidebar(&window(&page, top, frame_height, 0, 0), 20);

        let mut stitcher = Stitcher::new(frame(0)).unwrap();
        let mut top = 0;
        for step in [40, 63, 25, 90, 51] {
            top += step;
            assert_eq!(stitcher.push(frame(top)).unwrap(), Advance::Added(step), "at {top}");
        }

        let stitched = stitcher.finish().unwrap();
        assert_same(&stitched, &window(&page, 0, top + frame_height, 0, 0));
    }

    /// A header that sticks to the top partway through a capture was, in the
    /// frame where it stuck, still scrolling in the previous one - so it lines
    /// up at how far it travelled before it stuck, not how far the page moved.
    /// Being at the top it was asked first, and it decided the frame alone.
    ///
    /// Proportioned like the page it was found on: the header is a small part
    /// of the frame. One nearly as tall as the stretch of page the first pass
    /// looks at can still outvote it - a known limit, not a case met so far.
    #[test]
    fn a_header_that_becomes_sticky_does_not_decide_the_offset() {
        let page = ruler(40, 1200);
        let frame_height = 600;
        let (bar_at, bar_height) = (100, 40);
        let frame = |top: u32| {
            RgbaImage::from_fn(40, frame_height, |x, y| {
                if top > bar_at && y < bar_height {
                    *page.get_pixel(x, bar_at + y)
                } else {
                    *page.get_pixel(x, top + y)
                }
            })
        };

        let mut stitcher = Stitcher::new(frame(0)).unwrap();
        assert_eq!(stitcher.push(frame(150)).unwrap(), Advance::Added(150));
    }

    /// The end of a page bounces: it overshoots and settles a pixel or two
    /// back. Settling back down must not append the same rows again.
    #[test]
    fn a_page_that_bounces_back_adds_nothing_twice() {
        let page = ruler(40, 600);
        let frame_height = 150;

        let mut stitcher = Stitcher::new(window(&page, 0, frame_height, 0, 0)).unwrap();
        assert_eq!(
            stitcher.push(window(&page, 100, frame_height, 0, 0)).unwrap(),
            Advance::Added(100)
        );
        for top in [98, 100, 99, 100] {
            assert_eq!(
                stitcher.push(window(&page, top, frame_height, 0, 0)).unwrap(),
                Advance::Unchanged,
                "at {top}"
            );
        }
        assert_eq!(
            stitcher.push(window(&page, 130, frame_height, 0, 0)).unwrap(),
            Advance::Added(30)
        );

        let stitched = stitcher.finish().unwrap();
        assert_same(&stitched, &window(&page, 0, 130 + frame_height, 0, 0));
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

    /// A hash of `n`, for drawing things that must not repeat.
    fn scramble(n: u32) -> u32 {
        let mut x = n.wrapping_mul(0x9e37_79b9);
        x ^= x >> 15;
        x = x.wrapping_mul(0x85eb_ca6b);
        x ^= x >> 13;
        x
    }

    /// Paragraphs of text that, like real text, never repeat.
    ///
    /// A page drawn from a pattern comes round again sooner than it looks once
    /// its rows are averaged into profiles - the texture inside each word is
    /// the first thing averaging throws away - and on it an offset and that
    /// offset plus the period are genuinely the same answer. Here the words,
    /// their lengths, where each line ends and which lines are blank all come
    /// from a hash.
    fn prose(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, y| {
            let (line, row) = (y / 18, y % 18);
            let ends_at = width / 2 + scramble(line) % (width / 2);
            let ink = !scramble(line ^ 0x5555).is_multiple_of(7)
                && (3..15).contains(&row)
                && x < ends_at
                && !scramble(line * 1009 + x / 6).is_multiple_of(5)
                && scramble(line * 100_003 + x * 31 + row * 7).is_multiple_of(3);
            if ink {
                image::Rgba([30, 30, 34, 255])
            } else {
                image::Rgba([252, 252, 250, 255])
            }
        })
    }

    /// Whether two images show the same thing, allowing for a redraw.
    fn assert_alike(left: &RgbaImage, right: &RgbaImage) {
        assert_eq!(
            (left.width(), left.height()),
            (right.width(), right.height()),
            "size"
        );
        let (a, b) = (
            mark_rows::<PROFILE_SEGMENTS>(left),
            mark_rows::<PROFILE_SEGMENTS>(right),
        );
        for y in 0..a.len() {
            assert!(profiles_alike(&a[y], &b[y]), "row {y} is not the row it should be");
        }
    }

    /// The Outlook case: an application that re-rasterises as it scrolls, so
    /// not one row ever matches exactly. It used to come back `Lost` on every
    /// frame, and the capture never grew past the first.
    #[test]
    fn a_page_redrawn_as_it_scrolls_is_still_stitched() {
        let page = prose(400, 2400);
        let frame_height = 600;

        let mut stitcher = Stitcher::new(redrawn(&window(&page, 0, frame_height, 0, 0), 0)).unwrap();
        let mut top = 0;
        for (n, step) in [90u32, 37, 150, 8, 211, 64, 120].into_iter().enumerate() {
            top += step;
            let frame = redrawn(&window(&page, top, frame_height, 0, 0), n as u8 + 1);
            assert_eq!(stitcher.push(frame).unwrap(), Advance::Added(step), "at scroll {top}");
            assert_eq!(stitcher.diagnosis(), Diagnosis::Redrawn);
        }

        let stitched = stitcher.finish().unwrap();
        assert_alike(&stitched, &window(&page, 0, top + frame_height, 0, 0));
    }

    /// Pinned bands, redrawn along with everything else, still go in once.
    #[test]
    fn a_redrawn_page_keeps_its_header_and_footer_once() {
        let page = prose(400, 2400);
        let (frame_height, header, footer, step) = (600u32, 60u32, 40u32, 70u32);

        let mut stitcher =
            Stitcher::new(redrawn(&window(&page, 0, frame_height, header, footer), 0)).unwrap();
        let mut top = step;
        let mut n = 1u8;
        while top + frame_height <= 1500 {
            let frame = redrawn(&window(&page, top, frame_height, header, footer), n);
            assert_eq!(stitcher.push(frame).unwrap(), Advance::Added(step), "at scroll {top}");
            top += step;
            n += 1;
        }

        // Told apart by colour rather than compared against the page: the
        // redraw is heaviest where a solid band meets the page, and a row
        // either side of one is not the page's row, it is the screen's.
        let stitched = stitcher.finish().unwrap();
        assert_eq!(stitched.height(), (top - step) + frame_height);
        let mostly = |y: u32, test: fn(&image::Rgba<u8>) -> bool| {
            (0..stitched.width()).filter(|&x| test(stitched.get_pixel(x, y))).count() * 2
                > stitched.width() as usize
        };
        // Wide margins, because the redraw moves an edge row's pixels by up to
        // 63 either way.
        let is_header = |y| mostly(y, |p| p[0] < 80 && p[1] < 80 && p[2] < 80);
        let is_footer = |y| mostly(y, |p| p[0] > 120 && p[1] < 110 && p[2] > 120);

        let height = stitched.height();
        for y in 0..height {
            let in_header = y < header;
            let in_footer = y >= height - footer;
            assert_eq!(is_header(y), in_header, "header band wrong at row {y}");
            assert_eq!(is_footer(y), in_footer, "footer band wrong at row {y}");
        }
    }

    /// Redrawn frames of a page that has not moved must add nothing - and in
    /// particular must not creep forward a row at a time, which is what an
    /// approximate match of a row against its neighbour would do.
    #[test]
    fn a_redrawn_still_page_adds_nothing() {
        let page = prose(400, 1200);
        let frame = window(&page, 100, 600, 0, 0);

        let mut stitcher = Stitcher::new(redrawn(&frame, 0)).unwrap();
        let before = stitcher.height();
        for n in 1..6 {
            assert_eq!(stitcher.push(redrawn(&frame, n)).unwrap(), Advance::Unchanged);
        }
        assert_eq!(stitcher.height(), before);
    }

    /// The tail of a smooth scroll moves a pixel at a time, and every step on
    /// its own looks still. None of those pixels may go missing.
    #[test]
    fn a_redrawn_page_creeping_a_pixel_at_a_time_loses_nothing() {
        let page = prose(400, 1200);
        let frame_height = 600;

        let mut stitcher = Stitcher::new(redrawn(&window(&page, 0, frame_height, 0, 0), 0)).unwrap();
        let mut top = 0;
        for n in 1..=40u8 {
            top += 1;
            stitcher
                .push(redrawn(&window(&page, top, frame_height, 0, 0), n))
                .unwrap();
        }
        // Whatever the last pixel or two did, a final larger step has to land
        // the picture exactly where the page is.
        top += 50;
        stitcher
            .push(redrawn(&window(&page, top, frame_height, 0, 0), 99))
            .unwrap();

        let stitched = stitcher.finish().unwrap();
        assert_alike(&stitched, &window(&page, 0, top + frame_height, 0, 0));
    }

    /// Approximate matching must not undo the guard against guessing on a page
    /// of interchangeable rows: redrawn, such a page is no easier to place.
    #[test]
    fn a_redrawn_page_of_identical_rows_is_not_guessed_at() {
        let (frame_height, item, step) = (600u32, 48u32, 70u32);
        let page = list(120, 2400, item);

        let mut stitcher = Stitcher::new(redrawn(&window(&page, 0, frame_height, 0, 0), 0)).unwrap();
        let mut top = step;
        let mut n = 1u8;
        while top + frame_height <= page.height() {
            let advance = stitcher
                .push(redrawn(&window(&page, top, frame_height, 0, 0), n))
                .unwrap();
            assert!(
                !matches!(advance, Advance::Added(k) if k != step),
                "guessed a wrong offset {advance:?} at scroll {top}"
            );
            top += step;
            n = n.wrapping_add(1);
        }
    }

    /// A redrawn page scrolled past the overlap is a gap all the same, and has
    /// to be reported as one rather than joined on at a guess.
    #[test]
    fn a_redrawn_jump_past_the_overlap_is_reported() {
        let page = prose(400, 2400);
        let frame_height = 600;

        let mut stitcher = Stitcher::new(redrawn(&window(&page, 0, frame_height, 0, 0), 0)).unwrap();
        let advance = stitcher
            .push(redrawn(&window(&page, 900, frame_height, 0, 0), 1))
            .unwrap();

        assert_eq!(advance, Advance::Lost);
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



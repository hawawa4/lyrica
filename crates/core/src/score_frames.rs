//! Edits to the sequence of measures and frames a score is laid out from:
//! making sure it has a title, and that every piece of a multi-piece file
//! starts on a page of its own.
//!
//! A `.mscx` keeps that sequence in its first score-level `<Staff id="1">`
//! (the one under `<Score>`, not the staff definition inside `<Part>`): its
//! children are `<Measure>`s and frames (`<VBox>`, `<TBox>`, `<HBox>`…) in
//! page order. Layout breaks are properties of those elements — a
//! `<LayoutBreak>` with subtype `page` on an element starts a new page *after*
//! it — and only the first staff carries them.
//!
//! A piece starts at a frame holding a `title`-style text — the same signal
//! `pieces::detect_pieces` uses, so the pages broken here are exactly the
//! pieces the sidebar lists.

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

/// What a frame needs to count as a piece's title (see `pieces.rs`).
fn is_frame(name: &[u8]) -> bool {
    matches!(name, b"VBox" | b"TBox")
}

/// One direct child of the first staff's measure list.
#[derive(Debug)]
struct Child {
    is_measure: bool,
    /// A frame holding a title text: a piece starts here.
    is_title_frame: bool,
    /// Byte offset just after its start tag (where a property can be inserted). `None` for an empty element (`<Measure/>`).
    inner_start: Option<usize>,
    has_page_break: bool,
}

#[derive(Clone, Copy)]
enum Reading {
    TextStyle,
    BreakSubtype,
}

struct MeasureStaff {
    /// Byte offset just after `<Staff id="1">`'s start tag.
    inner_start: usize,
    children: Vec<Child>,
}

fn is_staff_one(e: &BytesStart) -> bool {
    e.name().as_ref() == b"Staff"
        && e.attributes()
            .flatten()
            .any(|a| a.key.as_ref() == b"id" && a.value.as_ref() == b"1")
}

/// Reads the first score-level `<Staff id="1">`'s children, or `None` if the
/// text has none (or isn't well-formed enough to find it).
fn measure_staff(mscx: &str) -> Option<MeasureStaff> {
    let mut reader = Reader::from_str(mscx);
    // Element path from the root, by name.
    let mut path: Vec<Vec<u8>> = Vec::new();
    let mut staff: Option<MeasureStaff> = None;
    // Depth of the staff element itself (its children are one deeper).
    let mut staff_depth = 0usize;
    // Inside a frame text's `<style>` / an element's own `<LayoutBreak><subtype>`: its text decides.
    let mut reading: Option<Reading> = None;

    loop {
        let event = reader.read_event().ok()?;
        let pos = reader.buffer_position() as usize;
        match event {
            Event::Start(e) => {
                let name = e.name().as_ref().to_vec();
                let depth = path.len(); // depth of this element (root = 0)
                if staff.is_none() {
                    // museScore > Score > Staff
                    if depth == 2 && path[1] == b"Score" && is_staff_one(&e) {
                        staff = Some(MeasureStaff {
                            inner_start: pos,
                            children: Vec::new(),
                        });
                        staff_depth = depth;
                    }
                } else if let Some(s) = staff.as_mut() {
                    if depth == staff_depth + 1 {
                        s.children.push(Child {
                            is_measure: name == b"Measure",
                            is_title_frame: false,
                            inner_start: Some(pos),
                            has_page_break: false,
                        });
                    } else if depth > staff_depth + 1 {
                        let child_is_frame = is_frame(&path[staff_depth + 1]);
                        let parent = path.last().map(Vec::as_slice);
                        // `<style>title</style>` in a frame's `<Text>`; `<subtype>page</subtype>` in the element's own `<LayoutBreak>`.
                        let title_style =
                            child_is_frame && name == b"style" && parent == Some(b"Text");
                        let break_subtype = name == b"subtype"
                            && parent == Some(b"LayoutBreak")
                            && depth == staff_depth + 3;
                        if title_style {
                            reading = Some(Reading::TextStyle);
                        } else if break_subtype {
                            reading = Some(Reading::BreakSubtype);
                        }
                    }
                }
                path.push(name);
            }
            Event::Empty(e) => {
                if let Some(s) = staff.as_mut() {
                    if path.len() == staff_depth + 1 {
                        s.children.push(Child {
                            is_measure: e.name().as_ref() == b"Measure",
                            is_title_frame: false,
                            inner_start: None,
                            has_page_break: false,
                        });
                    }
                }
            }
            Event::Text(t) => {
                if let (Some(what), Some(child)) =
                    (reading, staff.as_mut().and_then(|s| s.children.last_mut()))
                {
                    let value = t
                        .unescape()
                        .map(|v| v.trim().to_string())
                        .unwrap_or_default();
                    match what {
                        Reading::TextStyle => child.is_title_frame |= value == "title",
                        Reading::BreakSubtype => child.has_page_break |= value == "page",
                    }
                }
            }
            Event::End(_) => {
                reading = None;
                path.pop();
                if staff.is_some() && path.len() == staff_depth {
                    return staff; // the staff closed
                }
            }
            Event::Eof => return None,
            _ => {}
        }
    }
}

/// Inserts `insertions` (offset, text) into `text`, which must be sorted by offset.
fn splice(text: &str, insertions: &[(usize, String)]) -> String {
    let mut out =
        String::with_capacity(text.len() + insertions.iter().map(|(_, s)| s.len()).sum::<usize>());
    let mut at = 0;
    for (offset, insert) in insertions {
        out.push_str(&text[at..*offset]);
        out.push_str(insert);
        at = *offset;
    }
    out.push_str(&text[at..]);
    out
}

const PAGE_BREAK: &str =
    "\n        <LayoutBreak>\n          <subtype>page</subtype>\n          </LayoutBreak>";

/// The score with a page break on the element before each piece's title
/// frame (except the first piece's), so no piece starts partway down a page
/// another one is on — or `None` if every piece already starts a page.
///
/// A title frame with no measure before it (the file's own title, possibly
/// after an empty spacer frame) is the first piece, and gets no break.
pub fn add_piece_page_breaks(mscx: &str) -> Option<String> {
    let staff = measure_staff(mscx)?;
    let mut insertions = Vec::new();
    let mut seen_measure = false;
    for (i, child) in staff.children.iter().enumerate() {
        if child.is_title_frame && seen_measure {
            let previous = &staff.children[i - 1];
            if let (false, Some(offset)) = (previous.has_page_break, previous.inner_start) {
                insertions.push((offset, PAGE_BREAK.to_string()));
            }
        }
        seen_measure |= child.is_measure;
    }
    if insertions.is_empty() {
        return None;
    }
    Some(splice(mscx, &insertions))
}

fn escape_xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The score with `title` shown as its title, if nothing before its first
/// measure is a title frame — or `None` when it already has one (or `title`
/// is blank).
///
/// webmscore's MusicXML import builds the title frame from the file's
/// `<credit>`s whenever it has any, so a file whose only credit is, say, a
/// subtitle ends up with no title on the page at all — though the work title
/// is still in its metadata. The title goes into a frame already at the top
/// of the score, or a new one, laid out exactly as the importer writes its own.
///
/// A frame's text doesn't wrap, so a title too long for `line_width` (the
/// page's printable width, in points) is broken into lines and, if it would
/// still take more than two, set smaller.
pub fn ensure_title_frame(mscx: &str, title: &str, line_width: f64) -> Option<String> {
    let title = title.trim();
    if title.is_empty() {
        return None;
    }
    let staff = measure_staff(mscx)?;
    let leading = staff.children.iter().take_while(|c| !c.is_measure);
    if leading.clone().any(|c| c.is_title_frame) {
        return None;
    }
    let (lines, size) = fit_title(title, line_width);
    let size_tag = if size < TITLE_SIZE {
        format!("\n            <size>{size}</size>")
    } else {
        String::new()
    };
    let text = format!(
        "\n          <Text>\n            <style>title</style>{size_tag}\n            <text>{}</text>\n            </Text>",
        escape_xml(&lines.join("\n"))
    );
    // Room for every line (a spatium is 5pt at MuseScore's default staff size).
    let height = (10.0_f64).max((lines.len() as f64 * size * 1.3 / 5.0 + 3.0).ceil());
    // A leading frame that's a VBox (credits, a spacer) takes the title as its first text.
    let first = staff.children.first().filter(|c| !c.is_measure);
    let vbox_start = first
        .and_then(|c| c.inner_start)
        .filter(|&at| mscx[..at].ends_with("<VBox>"));
    let insertion = match vbox_start {
        Some(at) => (at, text),
        None => (
            staff.inner_start,
            format!("\n      <VBox>\n        <height>{height}</height>{text}\n        </VBox>"),
        ),
    };
    Some(splice(mscx, &[insertion]))
}

/// The title style's font size, in points.
const TITLE_SIZE: f64 = 22.0;
/// The smallest size a long title is shrunk to before it just takes more lines.
const MIN_TITLE_SIZE: f64 = 14.0;

/// `title` broken into lines that fit `line_width` points, and the font size
/// (≤ `TITLE_SIZE`) they're set at: the largest that needs at most two lines,
/// breaking only at spaces and separators if that's enough, then also between
/// CJK characters — or, failing both, as many lines as it takes at `MIN_TITLE_SIZE`.
fn fit_title(title: &str, line_width: f64) -> (Vec<String>, f64) {
    for between_cjk in [false, true] {
        let mut size = TITLE_SIZE;
        while size >= MIN_TITLE_SIZE {
            let max_ems = line_width / size;
            let lines = wrap_title(title, max_ems, between_cjk);
            if lines.len() <= 2 && lines.iter().all(|l| text_ems(l) <= max_ems) {
                return (lines, size);
            }
            size -= 1.0;
        }
    }
    (
        wrap_title(title, line_width / MIN_TITLE_SIZE, true),
        MIN_TITLE_SIZE,
    )
}

/// A rough width, in ems, of `c` in the title font: CJK and full-width
/// characters take a whole em, anything else a generous average.
fn char_ems(c: char) -> f64 {
    let wide = matches!(c as u32,
        0x1100..=0x115F | 0x2E80..=0x303E | 0x3041..=0x33FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF
        | 0xA000..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFF60
        | 0xFFE0..=0xFFE6);
    if wide {
        1.0
    } else {
        0.6
    }
}

fn text_ems(text: &str) -> f64 {
    text.chars().map(char_ems).sum()
}

/// Punctuation that mustn't start a line.
const NO_LINE_START: &str = "、。】」』）)・ー";

/// Whether a line may break between `prev` and `next`: after a space or a
/// separator, before an opening bracket, or (`between_cjk`) between two CJK
/// characters — never before punctuation that mustn't start a line.
fn can_break(prev: char, next: char, between_cjk: bool) -> bool {
    if NO_LINE_START.contains(next) {
        return false;
    }
    prev.is_whitespace()
        || "/・、。】」』）)-–—|".contains(prev)
        || "【「『（(".contains(next)
        || (between_cjk && char_ems(prev) == 1.0 && char_ems(next) == 1.0)
}

/// `title` greedily broken into lines of at most `max_ems`. With
/// `between_cjk`, a run with no break in it that's longer than a line is
/// broken anywhere; without, it's left over-long.
fn wrap_title(title: &str, max_ems: f64, between_cjk: bool) -> Vec<String> {
    let chars: Vec<char> = title.chars().collect();
    // Unbreakable runs.
    let mut runs: Vec<String> = Vec::new();
    let mut run = String::new();
    for (i, &c) in chars.iter().enumerate() {
        if i > 0 && can_break(chars[i - 1], c, between_cjk) {
            runs.push(std::mem::take(&mut run));
        }
        run.push(c);
    }
    runs.push(run);

    let mut lines: Vec<String> = Vec::new();
    let mut line = String::new();
    for run in runs {
        if !line.is_empty() && text_ems(&line) + text_ems(run.trim_end()) > max_ems {
            lines.push(line.trim_end().to_string());
            line = String::new();
        }
        let run = if line.is_empty() {
            run.trim_start()
        } else {
            run.as_str()
        };
        for c in run.chars() {
            let full = !line.is_empty() && text_ems(&line) + char_ems(c) > max_ems;
            if between_cjk && full && !c.is_whitespace() {
                lines.push(line.trim_end().to_string());
                line = String::new();
            }
            line.push(c);
        }
    }
    if !line.trim().is_empty() {
        lines.push(line.trim_end().to_string());
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pieces::detect_pieces;

    const PART: &str = "<Part><Staff id=\"1\"><StaffType group=\"pitched\"/></Staff><trackName>Piano</trackName></Part>";

    fn score(staff_one: &str) -> String {
        format!(
            "<museScore version=\"4.00\">\n  <Score>\n    {PART}\n    <Staff id=\"1\">{staff_one}\n      </Staff>\n    <Staff id=\"2\">\n      <Measure><voice/></Measure>\n      </Staff>\n    </Score>\n  </museScore>"
        )
    }

    fn title_frame(title: &str) -> String {
        format!("\n      <VBox>\n        <height>10</height>\n        <Text>\n          <style>title</style>\n          <text>{title}</text>\n          </Text>\n        </VBox>")
    }

    const MEASURE: &str = "\n      <Measure>\n        <voice/>\n        </Measure>";

    fn page_breaks(mscx: &str) -> usize {
        mscx.matches("<subtype>page</subtype>").count()
    }

    #[test]
    fn each_piece_after_the_first_starts_a_page() {
        let mscx = score(&format!(
            "{}{MEASURE}{MEASURE}{}{MEASURE}{}{MEASURE}",
            title_frame("A"),
            title_frame("B"),
            title_frame("C")
        ));
        let out = add_piece_page_breaks(&mscx).unwrap();
        assert_eq!(page_breaks(&out), 2);
        // The break sits on the measure right before each later title.
        let before_b = &out[..out.find("<text>B</text>").unwrap()];
        let last_measure = before_b.rfind("<Measure>").unwrap();
        assert!(before_b[last_measure..].contains("<subtype>page</subtype>"));
        // Measures (and so the pieces' measure indices) are untouched.
        assert_eq!(detect_pieces(&out).unwrap(), detect_pieces(&mscx).unwrap());
        assert_eq!(
            out.matches("<Measure>").count(),
            mscx.matches("<Measure>").count()
        );
        // Idempotent.
        assert_eq!(add_piece_page_breaks(&out), None);
    }

    #[test]
    fn existing_page_breaks_are_kept_and_not_doubled() {
        let broken = "\n      <Measure>\n        <LayoutBreak>\n          <subtype>page</subtype>\n          </LayoutBreak>\n        <voice/>\n        </Measure>";
        let mscx = score(&format!(
            "{}{MEASURE}{broken}{}{MEASURE}",
            title_frame("A"),
            title_frame("B")
        ));
        assert_eq!(add_piece_page_breaks(&mscx), None);
    }

    #[test]
    fn a_section_break_alone_still_gets_a_page_break() {
        let section = "\n      <Measure>\n        <LayoutBreak>\n          <subtype>section</subtype>\n          </LayoutBreak>\n        <voice/>\n        </Measure>";
        let mscx = score(&format!(
            "{}{MEASURE}{section}{}{MEASURE}",
            title_frame("A"),
            title_frame("B")
        ));
        let out = add_piece_page_breaks(&mscx).unwrap();
        assert_eq!(page_breaks(&out), 1);
        assert!(out.contains("<subtype>section</subtype>"));
    }

    #[test]
    fn single_piece_and_leading_frames_get_no_break() {
        assert_eq!(
            add_piece_page_breaks(&score(&format!("{}{MEASURE}{MEASURE}", title_frame("A")))),
            None
        );
        // A spacer frame before the title is still before any music.
        let spacer = "\n      <VBox>\n        <height>5</height>\n        </VBox>";
        assert_eq!(
            add_piece_page_breaks(&score(&format!("{spacer}{}{MEASURE}", title_frame("A")))),
            None
        );
        assert_eq!(add_piece_page_breaks(&score(MEASURE)), None);
    }

    #[test]
    fn staff_definitions_inside_part_are_not_the_measure_list() {
        // A `<Staff id="1">` in `<Part>` comes first; the measures are in the score-level one.
        let mscx = score(&format!("{MEASURE}{}{MEASURE}", title_frame("B")));
        let out = add_piece_page_breaks(&mscx).unwrap();
        assert!(out.find("<subtype>page</subtype>").unwrap() > out.find("</Part>").unwrap());
    }

    #[test]
    fn missing_title_gets_a_frame_before_the_music() {
        let mscx = score(MEASURE);
        let out = ensure_title_frame(&mscx, " Rock & <Roll> ", 540.0).unwrap();
        assert!(
            out.contains("<text>Rock &amp; &lt;Roll&gt;</text>"),
            "{out}"
        );
        let pieces = detect_pieces(&out).unwrap();
        assert_eq!(pieces.len(), 1);
        assert_eq!(pieces[0].start_measure_index, 0);
        assert_eq!(pieces[0].title, "Rock & <Roll>");
        assert!(out.find("<VBox>").unwrap() > out.find("</Part>").unwrap());
    }

    #[test]
    fn a_leading_frame_without_a_title_takes_one() {
        let credits = "\n      <VBox>\n        <height>10</height>\n        <Text>\n          <style>subtitle</style>\n          <text>WIP</text>\n          </Text>\n        </VBox>";
        let out =
            ensure_title_frame(&score(&format!("{credits}{MEASURE}")), "Song", 540.0).unwrap();
        assert_eq!(out.matches("<VBox>").count(), 1);
        assert!(out.find("<text>Song</text>").unwrap() < out.find("<text>WIP</text>").unwrap());
        assert_eq!(detect_pieces(&out).unwrap()[0].title, "Song");
    }

    #[test]
    fn an_existing_title_or_a_blank_one_changes_nothing() {
        assert_eq!(
            ensure_title_frame(
                &score(&format!("{}{MEASURE}", title_frame("A"))),
                "Other",
                540.0
            ),
            None
        );
        assert_eq!(ensure_title_frame(&score(MEASURE), "  ", 540.0), None);
    }

    #[test]
    fn a_short_title_stays_one_line_at_the_style_size() {
        assert_eq!(
            fit_title("Usagi Flap & Bossanova - Blue Archive", 540.0),
            (
                vec!["Usagi Flap & Bossanova - Blue Archive".to_string()],
                TITLE_SIZE
            )
        );
    }

    #[test]
    fn a_long_title_is_wrapped_at_its_separators_and_shrunk_to_two_lines() {
        let title = "【東方爆音ジャズ8】愉快な日本の神様/ネイティブフェイス・明日ハレの日、ケの昨日【東京アクティブNEETs】";
        let (lines, size) = fit_title(title, 540.0);
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!((MIN_TITLE_SIZE..TITLE_SIZE).contains(&size));
        assert_eq!(lines.concat(), title);
        for line in &lines {
            assert!(
                line.chars().map(char_ems).sum::<f64>() * size <= 540.0,
                "{line}"
            );
            assert!(!line.starts_with(['、', '】', '・']), "{line}");
        }
        // At a separator, not inside a word.
        assert!(
            lines[0].ends_with(['/', '・', '、', '】']) || lines[1].starts_with('【'),
            "{lines:?}"
        );
    }

    #[test]
    fn a_title_without_separators_breaks_between_cjk_characters() {
        let title =
            "愉快な日本の神様愉快な日本の神様愉快な日本の神様愉快な日本の神様愉快な日本の神様";
        let (lines, size) = fit_title(title, 540.0);
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert_eq!(lines.concat(), title);
        assert!(lines.iter().all(|l| text_ems(l) * size <= 540.0));
    }

    #[test]
    fn latin_titles_break_between_words() {
        let lines = wrap_title("one two three four", 5.0, false);
        assert_eq!(lines, ["one two", "three", "four"]);
    }

    #[test]
    fn a_wrapped_title_gets_a_frame_tall_enough() {
        let title = "A very long title that will certainly not fit on one line of the page at all, no matter what";
        let out = ensure_title_frame(&score(MEASURE), title, 300.0).unwrap();
        let text = &out[out.find("<text>").unwrap()..];
        assert!(text[..text.find("</text>").unwrap()].contains('\n'));
        let height: f64 = out[out.find("<height>").unwrap() + 8..out.find("</height>").unwrap()]
            .parse()
            .unwrap();
        assert!(height > 10.0);
    }

    #[test]
    fn real_multi_piece_file_gets_the_one_page_break_it_lacks() {
        let path = std::path::Path::new("/home/hawa/Documents/Musescore/EoSD.mscz");
        if !path.exists() {
            eprintln!("skipping: EoSD.mscz not present in this environment");
            return;
        }
        let contents =
            crate::mscz::read_rootfile_contents(std::fs::File::open(path).unwrap()).unwrap();
        // All but one piece (U.N.オーエンは彼女なのか？, which starts partway down the previous one's page) already start a page there.
        let fixed = add_piece_page_breaks(&contents).unwrap();
        assert_eq!(page_breaks(&fixed), page_breaks(&contents) + 1);
        assert_eq!(add_piece_page_breaks(&fixed), None);
        let stripped = contents.replace("<subtype>page</subtype>", "<subtype>line</subtype>");
        let out = add_piece_page_breaks(&stripped).unwrap();
        assert_eq!(
            page_breaks(&out),
            detect_pieces(&contents).unwrap().len() - 1
        );
    }
}

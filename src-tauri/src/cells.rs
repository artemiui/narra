//! A channel is a note file that holds cells: short Markdown notes in a fixed order, each
//! introduced by a marker comment that Markdown renderers hide.
//!
//! ```text
//! <!-- narra:cell id=k3j9x2pq created=2026-12-09T14:05:00+08:00 edited=2026-12-09T15:20:00+08:00 -->
//! The cell's Markdown.
//! ```
//!
//! `edited` appears once Narra has changed the cell's text; older markers lack it.
//!
//! A file without markers reads as one cell. Markers are written only when Narra writes
//! the file, so viewing a plain note never changes it.

use serde::{Deserialize, Serialize};

pub const MARK: &str = "<!-- narra:cell ";
const END: &str = "-->";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Cell {
    pub id: String,
    /// ISO-8601 with an offset, such as `2026-12-09T14:05:00+08:00`.
    pub created: String,
    /// When Narra last changed the body, in the same form as `created`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited: Option<String>,
    pub body: String,
    /// Zero-based line in the file where the body starts, for jumping to search results.
    #[serde(default)]
    pub line: u32,
}

/// How the file spells line breaks and whether it starts with a byte-order mark; writing
/// keeps both.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Style {
    pub crlf: bool,
    pub bom: bool,
}

pub fn style(text: &str) -> Style {
    Style {
        crlf: text.contains("\r\n"),
        bom: text.starts_with('\u{feff}'),
    }
}

/// Whether a line is a cell marker (outside any code block).
pub fn is_marker(line: &str) -> bool {
    marker(line).is_some()
}

/// What a marker line says about its cell.
#[derive(Default)]
struct Head {
    id: Option<String>,
    created: Option<String>,
    edited: Option<String>,
}

fn marker(line: &str) -> Option<Head> {
    let inner = line
        .trim_end()
        .strip_prefix(MARK)?
        .strip_suffix(END)?;
    let mut head = Head::default();
    for part in inner.split_whitespace() {
        if let Some(v) = part.strip_prefix("id=") {
            head.id = Some(v.to_owned());
        } else if let Some(v) = part.strip_prefix("created=") {
            head.created = Some(v.to_owned());
        } else if let Some(v) = part.strip_prefix("edited=") {
            head.edited = Some(v.to_owned());
        }
    }
    Some(head)
}

/// A timestamp as a marker can hold it: no spaces and nothing that ends the comment.
fn clean_time(t: &str) -> String {
    t.chars().filter(|c| !c.is_whitespace() && *c != '>').collect()
}

/// Tracks fenced code blocks line by line, as CommonMark does: up to three spaces, then
/// three or more backticks or tildes; the closing fence uses the same character, at least
/// as many times, and nothing else.
#[derive(Default)]
struct Fence(Option<(char, usize)>);
impl Fence {
    fn open(&self) -> bool {
        self.0.is_some()
    }
    fn step(&mut self, line: &str) {
        let indent = line.len() - line.trim_start_matches(' ').len();
        if indent > 3 {
            return;
        }
        let rest = &line[indent..];
        let Some(c) = rest.chars().next().filter(|c| *c == '`' || *c == '~') else {
            return;
        };
        let run = rest.len() - rest.trim_start_matches(c).len();
        if run < 3 {
            return;
        }
        match self.0 {
            None if !(c == '`' && rest[run..].contains('`')) => self.0 = Some((c, run)),
            Some((open, len)) if open == c && run >= len && rest[run..].trim().is_empty() => {
                self.0 = None
            }
            _ => {}
        }
    }
}

/// A short id: eight base-36 digits of a 64-bit FNV-1a hash.
fn hash_id(seed: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in seed.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    let mut out = String::new();
    for _ in 0..8 {
        out.push(char::from_digit((h % 36) as u32, 36).unwrap());
        h /= 36;
    }
    out
}

fn clean_id(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect()
}

/// Splits a note into cells. `fallback` dates cells without a marker (a plain note, or
/// text above the first marker); it is the file's modification time.
pub fn parse(text: &str, fallback: &str) -> Vec<Cell> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.replace("\r\n", "\n");
    let mut cells: Vec<Cell> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |head: Option<Head>, segment: &str, line: u32| {
        let lead = segment.len() - segment.trim_start_matches('\n').len();
        let body = segment[lead..].trim_end();
        if body.trim().is_empty() {
            return;
        }
        let Head { id, created, edited } = head.unwrap_or_default();
        let mut id = id.map(|i| clean_id(&i)).filter(|i| !i.is_empty());
        if id.as_ref().is_none_or(|i| seen.contains(i)) {
            let mut n = 0;
            id = loop {
                let candidate = hash_id(&format!("{n}:{}:{body}", id.as_deref().unwrap_or("")));
                if !seen.contains(&candidate) {
                    break Some(candidate);
                }
                n += 1;
            };
        }
        let id = id.unwrap();
        seen.insert(id.clone());
        cells.push(Cell {
            id,
            created: created.unwrap_or_else(|| fallback.to_owned()),
            edited,
            body: body.to_owned(),
            line: line + lead as u32,
        });
    };
    let mut fence = Fence::default();
    let (mut head, mut start, mut start_line) = (None, 0, 0u32);
    let (mut offset, mut number) = (0usize, 0u32);
    for line in text.split_inclusive('\n') {
        let bare = line.strip_suffix('\n').unwrap_or(line);
        if !fence.open() {
            if let Some(found) = marker(bare) {
                push(head.take(), &text[start..offset], start_line);
                head = Some(found);
                start = offset + line.len();
                start_line = number + 1;
                offset += line.len();
                number += 1;
                continue;
            }
        }
        fence.step(bare);
        offset += line.len();
        number += 1;
    }
    push(head, &text[start..], start_line);
    cells
}

/// Writes cells back as a note: each marker on its own line, then the body, with a blank
/// line between cells. Empty cells are left out.
pub fn serialize(cells: &[Cell], style: Style) -> String {
    let mut out = String::new();
    for cell in cells {
        let body = cell.body.replace("\r\n", "\n");
        let body = body.trim_start_matches('\n').trim_end();
        if body.trim().is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        let id = Some(clean_id(&cell.id))
            .filter(|i| !i.is_empty())
            .unwrap_or_else(|| hash_id(body));
        let created = clean_time(&cell.created);
        let edited = cell
            .edited
            .as_deref()
            .map(clean_time)
            .filter(|e| !e.is_empty())
            .map(|e| format!(" edited={e}"))
            .unwrap_or_default();
        out.push_str(&format!("{MARK}id={id} created={created}{edited} {END}\n"));
        let mut fence = Fence::default();
        for line in body.split('\n') {
            // A line that reads as a marker would split the cell when read back.
            if !fence.open() && is_marker(line) {
                out.push(' ');
            }
            fence.step(line);
            out.push_str(line);
            out.push('\n');
        }
        // An unclosed code block would swallow the cells after it; close it.
        if let Some((c, n)) = fence.0 {
            out.extend(std::iter::repeat_n(c, n));
            out.push('\n');
        }
    }
    if style.crlf {
        out = out.replace('\n', "\r\n");
    }
    if style.bom {
        out.insert(0, '\u{feff}');
    }
    out
}

/// Unix milliseconds as an ISO-8601 UTC timestamp, such as `2026-12-09T06:05:00Z`.
pub fn iso(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rest) = ((secs / 86400) as i64, secs % 86400);
    // Howard Hinnant's civil-from-days.
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-09T10:00:00Z";

    fn cell(id: &str, created: &str, body: &str) -> Cell {
        Cell {
            id: id.into(),
            created: created.into(),
            edited: None,
            body: body.into(),
            line: 0,
        }
    }
    fn bodies(cells: &[Cell]) -> Vec<&str> {
        cells.iter().map(|c| c.body.as_str()).collect()
    }

    #[test]
    fn round_trips_exactly() {
        let text = "<!-- narra:cell id=a1 created=2026-12-08T09:00:00+08:00 -->\n# Plan\n\n- one\n- two\n\n<!-- narra:cell id=b2 created=2026-12-09T14:05:00+08:00 -->\n$$\nx^2\n$$\n\n<!-- narra:cell id=c3 created=2026-12-09T14:06:00+08:00 -->\nlast\n";
        let cells = parse(text, NOW);
        assert_eq!(bodies(&cells), ["# Plan\n\n- one\n- two", "$$\nx^2\n$$", "last"]);
        assert_eq!(cells[1].id, "b2");
        assert_eq!(cells[1].created, "2026-12-09T14:05:00+08:00");
        assert_eq!(
            cells.iter().map(|c| c.line).collect::<Vec<_>>(),
            [1, 7, 12]
        );
        assert_eq!(serialize(&cells, style(text)), text);
        let again = parse(&serialize(&cells, Style::default()), NOW);
        assert_eq!(again, cells);
    }

    #[test]
    fn plain_note_is_one_cell_dated_by_fallback() {
        let text = "# Lecture 4\n\nEnergy is conserved.\n\n## Proof\n\n$E = mc^2$\n";
        let cells = parse(text, NOW);
        assert_eq!(cells.len(), 1);
        assert_eq!(cells[0].body, text.trim_end());
        assert_eq!(cells[0].created, NOW);
        assert_eq!(cells[0].line, 0);
        // The id is stable, so reloading the same file keeps the same cell.
        assert_eq!(parse(text, NOW)[0].id, cells[0].id);
        assert_eq!(cells[0].id.len(), 8);
        let written = serialize(&cells, style(text));
        assert!(written.starts_with(MARK));
        assert!(written.ends_with("$E = mc^2$\n"));
        assert_eq!(parse(&written, "other")[0].body, cells[0].body);
    }

    #[test]
    fn markers_inside_fenced_code_do_not_split() {
        let text = "<!-- narra:cell id=a created=x -->\nExample:\n\n```md\n<!-- narra:cell id=b created=y -->\nnot a cell\n```\n\n~~~~\n```\n<!-- narra:cell id=c created=z -->\n~~~~\n\n<!-- narra:cell id=d created=w -->\nreal\n";
        let cells = parse(text, NOW);
        assert_eq!(cells.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["a", "d"]);
        assert!(cells[0].body.contains("not a cell"));
        assert_eq!(serialize(&cells, style(text)), text);
    }

    #[test]
    fn crlf_and_bom_survive() {
        let text = "\u{feff}<!-- narra:cell id=a created=x -->\r\none\r\ntwo\r\n\r\n<!-- narra:cell id=b created=y -->\r\nthree\r\n";
        let cells = parse(text, NOW);
        assert_eq!(bodies(&cells), ["one\ntwo", "three"]);
        assert_eq!(serialize(&cells, style(text)), text);
    }

    #[test]
    fn empty_cells_are_dropped() {
        let text = "\n\n<!-- narra:cell id=a created=x -->\n\n  \n<!-- narra:cell id=b created=y -->\nkept\n<!-- narra:cell id=c created=z -->\n";
        let cells = parse(text, NOW);
        assert_eq!(bodies(&cells), ["kept"]);
        let written = serialize(
            &[cell("a", "x", "  \n"), cell("b", "y", "kept"), cell("c", "z", "")],
            Style::default(),
        );
        assert_eq!(written, "<!-- narra:cell id=b created=y -->\nkept\n");
        assert!(parse("", NOW).is_empty());
        assert!(serialize(&[], Style::default()).is_empty());
    }

    #[test]
    fn text_above_the_first_marker_becomes_a_cell() {
        let text = "Intro typed elsewhere\n\n<!-- narra:cell id=a created=x -->\nfirst\n";
        let cells = parse(text, NOW);
        assert_eq!(bodies(&cells), ["Intro typed elsewhere", "first"]);
        assert_eq!(cells[0].created, NOW);
    }

    #[test]
    fn writing_keeps_later_cells_intact() {
        // An unclosed fence is closed, and a marker typed into a body is defused.
        let cells = [
            cell("a", "x", "```\ncode"),
            cell("b", "y", "<!-- narra:cell id=z created=q -->"),
            cell("c", "z", "after"),
        ];
        let again = parse(&serialize(&cells, Style::default()), NOW);
        assert_eq!(bodies(&again), ["```\ncode\n```", " <!-- narra:cell id=z created=q -->", "after"]);
    }

    #[test]
    fn ids_are_cleaned_and_unique() {
        let text = "<!-- narra:cell id=a created=x -->\none\n\n<!-- narra:cell id=a created=y -->\ntwo\n\n<!-- narra:cell created=z -->\nthree\n";
        let cells = parse(text, NOW);
        assert_eq!(cells[0].id, "a");
        assert_ne!(cells[1].id, "a");
        assert_eq!(cells[2].created, "z");
        assert!(!cells[2].id.is_empty());
        let written = serialize(&[cell("a b-->", "2026 x", "body")], Style::default());
        assert_eq!(written, "<!-- narra:cell id=ab-- created=2026x -->\nbody\n");
    }

    #[test]
    fn edited_times_round_trip_and_old_markers_still_read() {
        let text = "<!-- narra:cell id=a created=2026-12-08T09:00:00+08:00 -->\nold\n\n<!-- narra:cell id=b created=2026-12-08T09:00:00+08:00 edited=2026-12-09T10:30:00+08:00 -->\nchanged\n";
        let cells = parse(text, NOW);
        assert_eq!(cells[0].edited, None);
        assert_eq!(cells[1].edited.as_deref(), Some("2026-12-09T10:30:00+08:00"));
        // Untouched cells come back byte for byte, with or without the field.
        assert_eq!(serialize(&cells, style(text)), text);
        // The order of fields in a marker doesn't matter when reading.
        let swapped = parse("<!-- narra:cell edited=e1 id=z created=c1 -->\nx\n", NOW);
        assert_eq!((swapped[0].id.as_str(), swapped[0].edited.as_deref()), ("z", Some("e1")));
        // Editing sets the field, cleaned like `created`.
        let mut edited = cells.clone();
        edited[0].body = "new".into();
        edited[0].edited = Some("2026-12-10T08:00:00 +08:00>".into());
        let written = serialize(&edited, Style::default());
        assert!(written.starts_with(
            "<!-- narra:cell id=a created=2026-12-08T09:00:00+08:00 edited=2026-12-10T08:00:00+08:00 -->\nnew\n"
        ));
        assert_eq!(parse(&written, NOW)[0].edited.as_deref(), Some("2026-12-10T08:00:00+08:00"));
        // The webview may leave the field out.
        let from_json: Cell = serde_json::from_str(r#"{"id":"a","created":"c","body":"b"}"#).unwrap();
        assert_eq!(from_json.edited, None);
        assert!(!serde_json::to_string(&from_json).unwrap().contains("edited"));
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(1_796_808_300_000), "2026-12-09T09:25:00Z");
        assert_eq!(iso(951_782_400_000), "2000-02-29T00:00:00Z");
    }
}

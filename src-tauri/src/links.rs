//! Wiki links: `[[target]]`, `[[target#heading]]`, `[[target|alias]]` and `![[embed]]`.
//!
//! A target is either a bare note name (`lecture-04`), resolved by file name anywhere in
//! the workspace, or a path from the workspace root (`physics/lecture-04`). Extensions are
//! optional and matching ignores case, like file names on Windows and macOS.

use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    /// Byte range of the target (the text before `#`, `|` or `]]`) within the note.
    pub start: usize,
    pub end: usize,
    /// Zero-based line number.
    pub line: u32,
}

/// Finds wiki links, skipping fenced code blocks and inline code spans.
pub fn parse(text: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let mut fence: Option<&str> = None;
    let mut offset = 0;
    for (number, line) in text.split_inclusive('\n').enumerate() {
        let start = offset;
        offset += line.len();
        let trimmed = line.trim_start();
        let marker = ["```", "~~~"].into_iter().find(|m| trimmed.starts_with(m));
        match (fence, marker) {
            (Some(open), Some(m)) if open == m => fence = None,
            (Some(_), _) => {}
            (None, Some(m)) => fence = Some(m),
            (None, None) => scan_line(line, start, number as u32, &mut links),
        }
    }
    links
}

fn scan_line(line: &str, base: usize, number: u32, links: &mut Vec<Link>) {
    let mut from = 0;
    while let Some(found) = line[from..].find("[[") {
        let open = from + found;
        let Some(len) = line[open + 2..].find("]]") else {
            return;
        };
        let inner = &line[open + 2..open + 2 + len];
        // "[[a [[b]]": restart at the innermost opener.
        if let Some(nested) = inner.rfind("[[") {
            from = open + 2 + nested;
            continue;
        }
        from = open + 2 + len + 2;
        let in_code = line[..open].matches('`').count() % 2 == 1;
        let target = inner.find(['|', '#']).map_or(inner, |i| &inner[..i]);
        if in_code || target.trim().is_empty() || target.contains('\n') {
            continue;
        }
        links.push(Link {
            start: base + open + 2,
            end: base + open + 2 + target.len(),
            line: number,
        });
    }
}

pub fn without_extension(rel: &str) -> &str {
    let lower = rel.to_ascii_lowercase();
    for ext in [".md", ".markdown"] {
        if lower.ends_with(ext) {
            return &rel[..rel.len() - ext.len()];
        }
    }
    rel
}

fn base(stem: &str) -> &str {
    &stem[stem.rfind('/').map_or(0, |i| i + 1)..]
}

fn folder(rel: &str) -> &str {
    &rel[..rel.rfind('/').unwrap_or(0)]
}

fn key(target: &str) -> String {
    let t = target.trim().replace('\\', "/");
    without_extension(t.trim_start_matches('/')).to_lowercase()
}

/// Lookup tables from link text to note paths.
#[derive(Default)]
pub struct Names {
    by_path: HashMap<String, String>,
    by_name: HashMap<String, Vec<String>>,
}

impl Names {
    /// Builds the tables from workspace-relative note paths given in sorted order.
    pub fn new<'a>(notes: impl IntoIterator<Item = &'a str>) -> Self {
        let mut names = Names::default();
        for rel in notes {
            let stem = without_extension(rel).to_lowercase();
            names
                .by_name
                .entry(base(&stem).to_owned())
                .or_default()
                .push(rel.to_owned());
            names.by_path.insert(stem, rel.to_owned());
        }
        names
    }

    /// The note a link in `from` points to. Bare names prefer a note in the same folder.
    pub fn resolve(&self, target: &str, from: &str) -> Option<&str> {
        let key = key(target);
        if key.contains('/') {
            let here = folder(from).to_lowercase();
            let relative = (!here.is_empty()).then(|| format!("{here}/{key}"));
            return self
                .by_path
                .get(&key)
                .or_else(|| relative.and_then(|r| self.by_path.get(&r)))
                .map(String::as_str);
        }
        let candidates = self.by_name.get(&key)?;
        candidates
            .iter()
            .find(|c| folder(c).eq_ignore_ascii_case(folder(from)))
            .or_else(|| candidates.first())
            .map(String::as_str)
    }

    /// The shortest link text that reliably resolves to `rel` from `from`: the bare name
    /// when it is unique or the note shares `from`'s folder, otherwise the root path.
    pub fn text_for(&self, rel: &str, from: &str) -> String {
        let stem = without_extension(rel);
        let name = base(stem);
        let unique = self
            .by_name
            .get(&name.to_lowercase())
            .is_some_and(|c| c.len() == 1);
        let nearby = folder(rel).eq_ignore_ascii_case(folder(from));
        if (unique || nearby) && self.resolve(name, from) == Some(rel) {
            name.to_owned()
        } else {
            stem.to_owned()
        }
    }
}

/// Rewrites the links in `text` (a note at `old_rel`, now at `new_rel`) so each still
/// points at the same note after notes move according to `moves`. Returns None when
/// nothing changes.
pub fn rewrite(
    text: &str,
    links: &[Link],
    old_rel: &str,
    new_rel: &str,
    before: &Names,
    after: &Names,
    moves: &HashMap<String, String>,
) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for link in links {
        let written = &text[link.start..link.end];
        let Some(target) = before.resolve(written, old_rel) else {
            continue;
        };
        let target = moves.get(target).map_or(target, String::as_str);
        if after.resolve(written, new_rel) == Some(target) {
            continue;
        }
        let replacement = if written.contains('/') {
            without_extension(target).to_owned()
        } else {
            after.text_for(target, new_rel)
        };
        out.push_str(&text[last..link.start]);
        out.push_str(&replacement);
        last = link.end;
    }
    (last > 0).then(|| {
        out.push_str(&text[last..]);
        out
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn targets(text: &str) -> Vec<&str> {
        parse(text).iter().map(|l| &text[l.start..l.end]).collect()
    }

    #[test]
    fn parses_links_outside_code() {
        let text = "See [[alpha]], [[beta#Intro|the intro]] and ![[gamma.md]].\n\
                    `[[not code]]` but [[delta|Δ]]\n\
                    ```\n[[fenced]]\n```\n\
                    [[a [[nested]] and [[#same note]] and [[unclosed";
        assert_eq!(
            targets(text),
            ["alpha", "beta", "gamma.md", "delta", "nested"]
        );
        assert_eq!(parse(text)[3].line, 1);
    }

    #[test]
    fn resolves_names_paths_and_ambiguity() {
        let names = Names::new([
            "inbox.md",
            "physics/lecture-04.md",
            "physics/notes.md",
            "math/notes.md",
        ]);
        assert_eq!(
            names.resolve("Lecture-04", "inbox.md"),
            Some("physics/lecture-04.md")
        );
        assert_eq!(
            names.resolve("physics/lecture-04.md", "inbox.md"),
            Some("physics/lecture-04.md")
        );
        assert_eq!(names.resolve("notes", "math/x.md"), Some("math/notes.md"));
        assert_eq!(
            names.resolve("notes", "physics/x.md"),
            Some("physics/notes.md")
        );
        assert_eq!(names.resolve("missing", "inbox.md"), None);
        assert_eq!(names.text_for("math/notes.md", "inbox.md"), "math/notes");
        assert_eq!(
            names.text_for("physics/lecture-04.md", "inbox.md"),
            "lecture-04"
        );
    }

    #[test]
    fn rewrites_links_keeping_headings_and_aliases() {
        let before = Names::new(["a.md", "physics/old.md"]);
        let after = Names::new(["a.md", "physics/new name.md"]);
        let moves = HashMap::from([(
            "physics/old.md".to_owned(),
            "physics/new name.md".to_owned(),
        )]);
        let text = "[[old]] [[old#Sec|alias]] [[physics/old]] [[a]] `[[old]]`";
        let out = rewrite(text, &parse(text), "a.md", "a.md", &before, &after, &moves).unwrap();
        assert_eq!(
            out,
            "[[new name]] [[new name#Sec|alias]] [[physics/new name]] [[a]] `[[old]]`"
        );
    }

    #[test]
    fn rewrites_to_a_path_when_the_new_name_is_taken() {
        let before = Names::new(["a.md", "x/old.md", "y/new.md"]);
        let after = Names::new(["a.md", "x/new.md", "y/new.md"]);
        let moves = HashMap::from([("x/old.md".to_owned(), "x/new.md".to_owned())]);
        let text = "[[old]] and [[new]]";
        let out = rewrite(text, &parse(text), "a.md", "a.md", &before, &after, &moves).unwrap();
        // [[new]] was y/new and must stay y/new even though x/new now shares its name.
        assert_eq!(out, "[[x/new]] and [[y/new]]");
    }

    #[test]
    fn leaves_untouched_text_alone() {
        let names = Names::new(["a.md", "b.md"]);
        let text = "[[b]] stays";
        assert_eq!(
            rewrite(
                text,
                &parse(text),
                "a.md",
                "a.md",
                &names,
                &names,
                &HashMap::new()
            ),
            None
        );
    }
}

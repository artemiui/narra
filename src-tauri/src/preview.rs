//! Link previews. A URL on a line of its own becomes a card: Rust fetches its metadata
//! once (oEmbed for YouTube, Vimeo, TikTok and X, OpenGraph tags for everything else), downloads
//! the thumbnail, and caches both under `~/.narra/cache/previews`. The webview only ever
//! shows local files, so nothing loads from remote sites while you write, and cards work
//! offline after the first fetch.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

/// Failed fetches are retried after a week; successful ones are kept until the cache is cleared.
const RETRY_FAILED_AFTER: u64 = 7 * 24 * 3600;
const PAGE_LIMIT: u64 = 1_500_000;
const IMAGE_LIMIT: u64 = 6_000_000;

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct Preview {
    pub url: String,
    /// "video", "reel" (a portrait short video), "post" or "page".
    pub kind: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub site: Option<String>,
    pub author: Option<String>,
    /// Absolute path of the cached thumbnail, served through the asset protocol.
    pub image: Option<PathBuf>,
    pub ok: bool,
    #[serde(default)]
    pub fetched: u64,
}

#[derive(Default)]
struct Meta {
    kind: &'static str,
    title: Option<String>,
    description: Option<String>,
    site: Option<String>,
    author: Option<String>,
    image: Option<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// FNV-1a: a stable file name for a URL across builds and platforms.
fn key(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Scheme and lowercase host of an http(s) URL.
pub fn host_of(url: &str) -> Option<String> {
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    let host = if host.starts_with('[') {
        host.split(']').next().map(|h| format!("{h}]"))?
    } else {
        host.split(':').next()?.to_owned()
    };
    (!host.is_empty()).then_some(host)
}

/// Lowercase path of an http(s) URL, without query or fragment.
fn path_of(url: &str) -> String {
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    rest.find('/').map_or(String::new(), |i| rest[i..].to_owned())
}

/// Portrait short videos: Instagram reels and posts, YouTube Shorts and TikTok videos.
pub fn is_reel(url: &str) -> bool {
    let Some(host) = host_of(url) else {
        return false;
    };
    let bare = host.trim_start_matches("www.").trim_start_matches("m.");
    let path = path_of(url);
    match bare {
        "instagram.com" => ["/reel/", "/reels/", "/p/"]
            .iter()
            .any(|p| path.contains(p)),
        "youtube.com" => path.starts_with("/shorts/"),
        "tiktok.com" => path.contains("/video/"),
        _ => false,
    }
}

/// Hosts that point into the local machine or network are never fetched automatically.
fn private(host: &str) -> bool {
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.starts_with('[')
    {
        return true;
    }
    match host.parse::<Ipv4Addr>() {
        Ok(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified(),
        Err(_) => !host.contains('.'),
    }
}

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(10)))
            .max_redirects(5)
            .user_agent("Mozilla/5.0 (compatible; NarraLinkPreview/1.0)")
            .build()
            .into()
    })
}

fn get(url: &str, limit: u64) -> Result<(Vec<u8>, String)> {
    let mut response = agent().get(url).call().map_err(|e| e.to_string())?;
    let mime = response
        .body()
        .mime_type()
        .unwrap_or("")
        .to_ascii_lowercase();
    let bytes = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| e.to_string())?;
    Ok((bytes, mime))
}

fn get_json(url: &str) -> Result<serde_json::Value> {
    let (bytes, _) = get(url, PAGE_LIMIT)?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Decodes the HTML entities that appear in titles and descriptions.
fn unescape(s: &str) -> String {
    static ENTITY: OnceLock<Regex> = OnceLock::new();
    let re = ENTITY.get_or_init(|| Regex::new(r"&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);").unwrap());
    let out = re.replace_all(s, |c: &regex::Captures| {
        let e = &c[1];
        let code = if let Some(hex) = e.strip_prefix("#x").or_else(|| e.strip_prefix("#X")) {
            u32::from_str_radix(hex, 16).ok()
        } else if let Some(dec) = e.strip_prefix('#') {
            dec.parse().ok()
        } else {
            None
        };
        if let Some(ch) = code.and_then(char::from_u32) {
            return ch.to_string();
        }
        match e {
            "amp" => "&",
            "lt" => "<",
            "gt" => ">",
            "quot" => "\"",
            "apos" => "'",
            "nbsp" => " ",
            "mdash" => "—",
            "ndash" => "–",
            "hellip" => "…",
            "rsquo" => "’",
            "lsquo" => "‘",
            "rdquo" => "”",
            "ldquo" => "“",
            _ => return c[0].to_owned(),
        }
        .to_owned()
    });
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(s: Option<String>, max: usize) -> Option<String> {
    s.map(|s| unescape(&s))
        .filter(|s| !s.is_empty())
        .map(|s| match s.char_indices().nth(max) {
            Some((i, _)) => format!("{}…", s[..i].trim_end()),
            None => s,
        })
}

/// Resolves a possibly relative URL found on `base`.
fn absolute(base: &str, href: &str) -> String {
    let href = href.trim();
    if href.starts_with("http://") || href.starts_with("https://") {
        return href.to_owned();
    }
    let scheme = if base.starts_with("https://") {
        "https:"
    } else {
        "http:"
    };
    if let Some(rest) = href.strip_prefix("//") {
        return format!("{scheme}//{rest}");
    }
    let after = &base[scheme.len() + 2..];
    let origin_end = scheme.len() + 2 + after.find(['/', '?', '#']).unwrap_or(after.len());
    let origin = &base[..origin_end];
    if href.starts_with('/') {
        return format!("{origin}{href}");
    }
    let path = &base[origin_end..];
    let dir = &path[..path.rfind('/').map_or(0, |i| i + 1)];
    format!("{origin}{}{href}", if dir.is_empty() { "/" } else { dir })
}

fn oembed(endpoint: &str, url: &str, kind: &'static str, site: &str) -> Result<Meta> {
    let v = get_json(&format!("{endpoint}{}", encode(url)))?;
    let text = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_owned);
    Ok(Meta {
        kind,
        title: text("title"),
        author: text("author_name"),
        site: Some(site.to_owned()),
        image: text("thumbnail_url"),
        description: None,
    })
}

/// X (Twitter) posts: the oEmbed HTML carries the post's text inside its first paragraph.
fn tweet(url: &str) -> Result<Meta> {
    let v = get_json(&format!(
        "https://publish.twitter.com/oembed?omit_script=1&dnt=true&url={}",
        encode(url)
    ))?;
    let html = v.get("html").and_then(|h| h.as_str()).unwrap_or("");
    let paragraph = Regex::new(r"(?is)<p[^>]*>(.*?)</p>")
        .unwrap()
        .captures(html)
        .map(|c| {
            Regex::new(r"(?s)<[^>]+>")
                .unwrap()
                .replace_all(&c[1], " ")
                .into_owned()
        });
    let handle = v
        .get("author_url")
        .and_then(|a| a.as_str())
        .and_then(|a| a.trim_end_matches('/').rsplit('/').next())
        .map(|h| format!("@{h}"));
    let name = v.get("author_name").and_then(|a| a.as_str());
    Ok(Meta {
        kind: "post",
        title: None,
        description: paragraph,
        author: match (name, handle) {
            (Some(n), Some(h)) => Some(format!("{n} {h}")),
            (n, h) => n.map(str::to_owned).or(h),
        },
        site: Some("X".into()),
        image: None,
    })
}

/// Reads OpenGraph and Twitter card tags, falling back to `<title>` and the description.
fn page(url: &str, host: &str) -> Result<Meta> {
    let (bytes, mime) = get(url, PAGE_LIMIT)?;
    if !mime.is_empty() && !mime.contains("html") {
        return Err(format!("Not a web page ({mime})"));
    }
    let text = String::from_utf8_lossy(&bytes);
    let head = match text.to_ascii_lowercase().find("</head>") {
        Some(end) => &text[..end],
        None => &text[..],
    };
    static META: OnceLock<Regex> = OnceLock::new();
    static ATTR: OnceLock<Regex> = OnceLock::new();
    let meta = META.get_or_init(|| Regex::new(r"(?is)<meta\s[^>]*>").unwrap());
    let attr = ATTR.get_or_init(|| {
        Regex::new(r#"(?i)([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#).unwrap()
    });
    let mut tags = std::collections::HashMap::new();
    for m in meta.find_iter(head) {
        let (mut name, mut content) = (None, None);
        for a in attr.captures_iter(m.as_str()) {
            let value = a
                .get(2)
                .or(a.get(3))
                .or(a.get(4))
                .map_or("", |v| v.as_str());
            match a[1].to_ascii_lowercase().as_str() {
                "property" | "name" | "itemprop" => name = Some(value.to_ascii_lowercase()),
                "content" => content = Some(value.to_owned()),
                _ => {}
            }
        }
        if let (Some(n), Some(c)) = (name, content) {
            tags.entry(n).or_insert(c);
        }
    }
    let pick = |keys: &[&str]| keys.iter().find_map(|k| tags.get(*k).cloned());
    let title = pick(&["og:title", "twitter:title"]).or_else(|| {
        Regex::new(r"(?is)<title[^>]*>(.*?)</title>")
            .unwrap()
            .captures(head)
            .map(|c| c[1].to_owned())
    });
    // A play badge needs an actual video, not just a "video.*" page type.
    let video = pick(&["og:type"]).is_some_and(|t| t.starts_with("video"))
        && pick(&["og:video", "og:video:url", "og:video:secure_url"]).is_some();
    Ok(Meta {
        kind: if video { "video" } else { "page" },
        title,
        description: pick(&["og:description", "twitter:description", "description"]),
        site: pick(&["og:site_name"]).or_else(|| Some(host.trim_start_matches("www.").to_owned())),
        author: pick(&["author", "article:author"]).filter(|a| !a.starts_with("http")),
        image: pick(&[
            "og:image:secure_url",
            "og:image",
            "twitter:image",
            "twitter:image:src",
        ])
        .map(|i| absolute(url, &unescape(&i))),
    })
}

fn fetch(url: &str, host: &str) -> Result<Meta> {
    let bare = host.trim_start_matches("www.").trim_start_matches("m.");
    if bare == "youtube.com" || bare == "music.youtube.com" || bare == "youtu.be" {
        return oembed(
            "https://www.youtube.com/oembed?format=json&url=",
            url,
            "video",
            "YouTube",
        );
    }
    if bare == "vimeo.com" {
        return oembed(
            "https://vimeo.com/api/oembed.json?url=",
            url,
            "video",
            "Vimeo",
        );
    }
    if bare == "tiktok.com" || bare == "vm.tiktok.com" {
        return oembed("https://www.tiktok.com/oembed?url=", url, "video", "TikTok");
    }
    if (bare == "twitter.com" || bare == "x.com") && url.contains("/status/") {
        return tweet(url);
    }
    page(url, host)
}

fn extension(mime: &str, bytes: &[u8]) -> Option<&'static str> {
    Some(match () {
        _ if bytes.starts_with(b"\x89PNG") => "png",
        _ if bytes.starts_with(&[0xFF, 0xD8]) => "jpg",
        _ if bytes.starts_with(b"GIF8") => "gif",
        _ if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" => "webp",
        _ if mime == "image/avif" => "avif",
        _ if mime == "image/svg+xml" => "svg",
        _ => return None,
    })
}

/// Downloads an image into the cache once and returns its local path.
pub fn image(cache: &Path, url: &str) -> Result<PathBuf> {
    let stem = key(url);
    if let Some(found) = fs::read_dir(cache)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_stem().is_some_and(|s| s == stem.as_str())
                && p.extension().is_some_and(|e| e != "json")
        })
    {
        return Ok(found);
    }
    let host = host_of(url).ok_or("Not a web address")?;
    if private(&host) {
        return Err("Local network addresses are not fetched automatically".into());
    }
    let (bytes, mime) = get(url, IMAGE_LIMIT)?;
    let ext = extension(&mime, &bytes).ok_or("Not an image")?;
    fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let path = cache.join(format!("{stem}.{ext}"));
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

/// The preview for `url`, from the cache when possible.
pub fn preview(cache: &Path, url: &str) -> Result<Preview> {
    let url = url.trim();
    let host = host_of(url).ok_or("Not a web address")?;
    let file = cache.join(format!("{}.json", key(url)));
    if let Some(mut cached) = fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Preview>(&b).ok())
    {
        if cached.ok || now().saturating_sub(cached.fetched) < RETRY_FAILED_AFTER {
            cached.image = cached.image.filter(|p| p.exists());
            if cached.ok && is_reel(url) {
                cached.kind = "reel".into();
            }
            return Ok(cached);
        }
    }
    let fallback = || Preview {
        url: url.to_owned(),
        kind: "page".into(),
        site: Some(host.trim_start_matches("www.").to_owned()),
        ..Default::default()
    };
    let mut result = if private(&host) {
        fallback()
    } else {
        match fetch(url, &host) {
            Ok(meta) => Preview {
                url: url.to_owned(),
                kind: if is_reel(url) { "reel" } else { meta.kind }.into(),
                title: clip(meta.title, 200),
                description: clip(meta.description, 420),
                site: clip(meta.site, 60),
                author: clip(meta.author, 80),
                image: meta.image.and_then(|i| image(cache, &i).ok()),
                ok: true,
                fetched: 0,
            },
            Err(_) => fallback(),
        }
    };
    result.ok = result.ok && (result.title.is_some() || result.description.is_some());
    result.fetched = now();
    fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let _ = fs::write(
        &file,
        serde_json::to_vec(&result).map_err(|e| e.to_string())?,
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_and_privacy() {
        assert_eq!(
            host_of("https://User@Example.com:8080/a?b").as_deref(),
            Some("example.com")
        );
        assert_eq!(host_of("http://youtu.be/xyz").as_deref(), Some("youtu.be"));
        assert_eq!(host_of("ftp://example.com"), None);
        for h in [
            "localhost",
            "192.168.1.1",
            "10.0.0.2",
            "127.0.0.1",
            "printer.local",
            "nas",
            "[::1]",
        ] {
            assert!(private(h), "{h}");
        }
        for h in ["example.com", "8.8.8.8", "www.youtube.com"] {
            assert!(!private(h), "{h}");
        }
    }

    #[test]
    fn classifies_reels() {
        for url in [
            "https://www.instagram.com/reel/C1a2b3/",
            "https://instagram.com/p/C1a2b3/?igsh=x",
            "https://www.instagram.com/someone/reel/C1a2b3/",
            "https://www.youtube.com/shorts/abc123",
            "https://m.youtube.com/shorts/abc123?feature=share",
            "https://www.tiktok.com/@user/video/7300000000000000000",
        ] {
            assert!(is_reel(url), "{url}");
        }
        for url in [
            "https://www.instagram.com/someone/",
            "https://www.youtube.com/watch?v=abc",
            "https://www.youtube.com/watch?v=x#/shorts/y",
            "https://www.tiktok.com/@user",
            "https://example.com/shorts/abc",
            "https://example.com/?u=https://www.youtube.com/shorts/abc",
            "not a url",
        ] {
            assert!(!is_reel(url), "{url}");
        }
        assert_eq!(path_of("https://A.com/B/c?d#e"), "/b/c");
        assert_eq!(path_of("https://a.com"), "");
    }

    #[test]
    fn resolves_relative_image_urls() {
        let base = "https://example.com/blog/post.html";
        assert_eq!(
            absolute(base, "/img/a.png"),
            "https://example.com/img/a.png"
        );
        assert_eq!(absolute(base, "a.png"), "https://example.com/blog/a.png");
        assert_eq!(
            absolute(base, "//cdn.example.com/a.png"),
            "https://cdn.example.com/a.png"
        );
        assert_eq!(
            absolute("https://example.com", "a.png"),
            "https://example.com/a.png"
        );
    }

    #[test]
    fn cleans_text() {
        assert_eq!(
            unescape("Tom &amp; Jerry&#39;s &#x2014; \n  show"),
            "Tom & Jerry's — show"
        );
        assert_eq!(clip(Some("abcdef".into()), 3).as_deref(), Some("abc…"));
    }

    #[test]
    fn private_links_get_a_plain_card_without_fetching() {
        let dir = tempfile::tempdir().unwrap();
        let p = preview(dir.path(), "http://192.168.1.1/admin").unwrap();
        assert!(!p.ok);
        assert_eq!(p.site.as_deref(), Some("192.168.1.1"));
        assert!(dir
            .path()
            .join(format!("{}.json", key("http://192.168.1.1/admin")))
            .exists());
    }
}

/// Fetches real pages. Run with: cargo test live_previews -- --ignored --nocapture
#[cfg(test)]
mod live {
    #[test]
    #[ignore]
    fn live_previews() {
        let dir = tempfile::tempdir().unwrap();
        for url in [
            "https://www.youtube.com/watch?v=jNQXAC9IVRw",
            "https://vimeo.com/76979871",
            "https://www.tiktok.com/@scout2015/video/6718335390845095173",
            "https://www.instagram.com/reel/C0000000000/",
            "https://twitter.com/jack/status/20",
            "https://github.com/tauri-apps/tauri",
            "https://en.wikipedia.org/wiki/Pterocarpus_indicus",
            "https://www.facebook.com/facebook",
        ] {
            let p = super::preview(dir.path(), url).unwrap();
            println!(
                "{url}\n  ok={} kind={} site={:?} author={:?}\n  title={:?}\n  desc={:?}\n  image={}",
                p.ok,
                p.kind,
                p.site,
                p.author,
                p.title,
                p.description.as_deref().map(|d| &d[..d.len().min(90)]),
                p.image.as_ref().map_or("none".into(), |i| format!("{} bytes", std::fs::metadata(i).map_or(0, |m| m.len())))
            );
        }
    }
}

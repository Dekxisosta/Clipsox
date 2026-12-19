//! Everything that knows yt-dlp's command line and output.

use base64::{engine::general_purpose::URL_SAFE, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::{Command, Stdio};
use tauri::Url;

/// The most videos read from one playlist or channel.
const MAX_LIST: usize = 500;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Found {
    Video(VideoInfo),
    List { title: String, items: Vec<Item> },
}

#[derive(Serialize)]
pub struct VideoInfo {
    url: String,
    title: String,
    channel: String,
    thumbnail: Option<String>,
    duration: Option<f64>,
    /// Available resolutions (the shorter side, so portrait videos work), best first.
    heights: Vec<u64>,
    chapters: usize,
    live: bool,
    /// yt-dlp couldn't get past YouTube's checks, so some resolutions may be missing.
    limited: bool,
}

/// One row of a search, playlist or channel.
#[derive(Serialize)]
pub struct Item {
    url: String,
    title: String,
    channel: String,
    thumbnail: Option<String>,
    duration: Option<f64>,
    views: Option<u64>,
    live: bool,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Filters {
    /// YouTube's own codes: length 1 short, 3 medium, 2 long; date 2 today to 5 this year.
    length: u8,
    date: u8,
    by_views: bool,
    /// Only streams that are on right now.
    live: bool,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Request {
    pub id: u64,
    pub url: String,
    pub folder: std::path::PathBuf,
    pub format: String,
    /// A resolution for video, a width for gif, a bitrate in kbps for mp3, otherwise unused.
    pub quality: u32,
    pub filename: String,
    /// Seconds. No end means "to the end of the video".
    pub start: Option<f64>,
    pub end: Option<f64>,
    /// "", "embed" or "file".
    pub subtitles: String,
    pub sub_lang: String,
    pub skip_sponsors: bool,
    pub split_chapters: bool,
    pub save_thumbnail: bool,
    pub save_description: bool,
    pub even_volume: bool,
    /// In kilobytes a second; 0 is as fast as possible.
    pub speed_limit: u32,
    pub live: bool,
    pub title: String,
    pub artist: String,
    pub album: String,
}

/// A command that never flashes a console window and prefers the tools that
/// ship next to Clipsox's own exe over the ones on PATH.
pub fn command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    cmd.stdin(Stdio::null());
    if let Some(dir) = std::env::current_exe().ok().as_deref().and_then(|p| p.parent()) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let dirs = std::iter::once(dir.to_path_buf()).chain(std::env::split_paths(&path));
        if let Ok(joined) = std::env::join_paths(dirs) {
            cmd.env("PATH", joined);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn ytdlp() -> Command {
    let mut cmd = command("yt-dlp");
    cmd.args([
        "--ignore-config",
        "--encoding",
        "utf-8",
        "--color",
        "never",
        "--socket-timeout",
        "20",
    ]);
    cmd
}

pub fn check_url(url: &str) -> Result<(), String> {
    if url.starts_with("https://") || url.starts_with("http://") {
        Ok(())
    } else {
        Err("Paste a full video link, starting with https://".into())
    }
}

/// The last "ERROR:" line yt-dlp printed, without its "[youtube] id:" prefix.
pub fn readable_error(stderr: &str) -> String {
    let line = stderr
        .lines()
        .rev()
        .find_map(|l| l.trim().strip_prefix("ERROR:"))
        .or_else(|| stderr.lines().rev().find(|l| !l.trim().is_empty()))
        .unwrap_or("yt-dlp stopped without giving a reason.")
        .trim();
    if line.starts_with('[') {
        if let Some((_, rest)) = line.split_once(": ") {
            return rest.to_string();
        }
    }
    line.to_string()
}

pub fn spawn_error(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        "yt-dlp is missing. Reinstall Clipsox to get it back.".into()
    } else {
        format!("Couldn't start yt-dlp: {e}")
    }
}

/// Runs yt-dlp for its JSON output. Also returns what it wrote to stderr.
fn read_json(args: &[&str], url: &str) -> Result<(Value, String), String> {
    let out = ytdlp()
        .args(["--flat-playlist", "-J"])
        .args(args)
        .args(["--", url])
        .output()
        .map_err(spawn_error)?;
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    if !out.status.success() {
        return Err(readable_error(&stderr));
    }
    let v = serde_json::from_slice(&out.stdout)
        .map_err(|_| "yt-dlp returned something unreadable.".to_string())?;
    Ok((v, stderr))
}

/// Looks up a link. `playlist` asks for the whole list when a link names both
/// a video and the playlist it belongs to.
pub fn find(url: &str, playlist: bool, limit: Option<usize>) -> Result<Found, String> {
    check_url(url)?;
    let range = format!("1:{}", limit.unwrap_or(MAX_LIST).min(MAX_LIST));
    let which = if playlist { "--yes-playlist" } else { "--no-playlist" };
    let (v, stderr) = read_json(&[which, "--playlist-items", &range], url)?;
    parse_found(&v, url, stderr.contains("challenge solving failed"))
}

pub fn search(query: &str, count: usize, filters: &Filters) -> Result<Vec<Item>, String> {
    let url = search_url(query, filters)?;
    // Ask for a few spares, because live streams are dropped from the results.
    let range = format!("1:{}", count + 20);
    let (v, _) = read_json(&["--playlist-items", &range], &url)?;
    let mut items = parse_items(&v, filters.live);
    items.truncate(count);
    Ok(items)
}

fn search_url(query: &str, f: &Filters) -> Result<String, String> {
    // YouTube keeps filters in a small protobuf message: 1 = sort order,
    // 2 = { 1: upload date, 2: type (1 is "video"), 3: length }.
    // Live streams use field 8 instead, and have no length or date to filter by.
    let mut inner = vec![];
    if f.live {
        return results_url(query, vec![0x12, 2, 0x40, 1]);
    }
    if f.date > 0 {
        inner.extend([0x08, f.date]);
    }
    inner.extend([0x10, 1]);
    if f.length > 0 {
        inner.extend([0x18, f.length]);
    }
    let mut message = vec![];
    if f.by_views {
        message.extend([0x08, 3]);
    }
    message.extend([0x12, inner.len() as u8]);
    message.extend(inner);
    results_url(query, message)
}

fn results_url(query: &str, message: Vec<u8>) -> Result<String, String> {
    let sp = URL_SAFE.encode(message);
    Url::parse_with_params(
        "https://www.youtube.com/results",
        [("search_query", query), ("sp", &sp)],
    )
    .map(String::from)
    .map_err(|e| e.to_string())
}

fn text(v: &Value, key: &str) -> Option<String> {
    v[key].as_str().map(str::to_string)
}

fn channel(v: &Value) -> String {
    text(v, "channel").or_else(|| text(v, "uploader")).unwrap_or_default()
}

fn parse_found(v: &Value, url: &str, limited: bool) -> Result<Found, String> {
    if v["_type"] == "playlist" {
        let items = parse_items(v, false);
        if items.is_empty() {
            return Err("There are no videos to download at that link.".into());
        }
        let title = text(v, "title").unwrap_or_else(|| "Playlist".into());
        return Ok(Found::List { title, items });
    }
    let mut heights: Vec<u64> = v["formats"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| f["vcodec"].as_str().is_some_and(|c| c != "none"))
        .filter_map(|f| {
            let h = f["height"].as_u64()?;
            Some(f["width"].as_u64().map_or(h, |w| w.min(h)))
        })
        .collect();
    heights.sort_unstable_by(|a, b| b.cmp(a));
    heights.dedup();

    Ok(Found::Video(VideoInfo {
        url: text(v, "webpage_url").unwrap_or_else(|| url.into()),
        title: text(v, "title").unwrap_or_else(|| "Untitled".into()),
        channel: channel(v),
        thumbnail: text(v, "thumbnail"),
        duration: v["duration"].as_f64(),
        heights,
        chapters: v["chapters"].as_array().map_or(0, Vec::len),
        live: v["is_live"] == true,
        limited,
    }))
}

/// Downloadable videos in a list, including lists inside it (a channel holds
/// one for its videos, one for its shorts and so on). Live streams are only
/// wanted when asked for, since recording one is a different thing.
fn parse_items(v: &Value, live: bool) -> Vec<Item> {
    let mut items = vec![];
    for e in v["entries"].as_array().into_iter().flatten() {
        if e["entries"].is_array() {
            items.extend(parse_items(e, live));
            continue;
        }
        let status = e["live_status"].as_str();
        if status == Some("is_upcoming") || (status == Some("is_live")) != live {
            continue;
        }
        let (Some(url), Some(title)) = (text(e, "url"), text(e, "title")) else { continue };
        if title == "[Private video]" || title == "[Deleted video]" {
            continue;
        }
        items.push(Item {
            url,
            title,
            channel: channel(e),
            thumbnail: e["thumbnails"]
                .as_array()
                .and_then(|t| t.last()?["url"].as_str())
                .map(str::to_string),
            duration: e["duration"].as_f64(),
            views: e["view_count"].as_u64(),
            live,
        });
    }
    items.truncate(MAX_LIST);
    items
}

/// yt-dlp arguments for one download, apart from where to put it.
pub fn download_args(r: &Request) -> Result<Vec<String>, String> {
    let q = r.quality;
    let mut args: Vec<String> = vec![];
    let mut add = |list: &[&str]| args.extend(list.iter().map(|s| s.to_string()));

    // A GIF starts as an MP4, and is turned into one once it's here.
    let gif = r.format == "gif";
    let container = if gif { "mp4" } else { r.format.as_str() };
    let is_video = matches!(container, "mp4" | "mkv" | "webm");
    if gif && r.end.is_some_and(|e| e - r.start.unwrap_or(0.0) > 60.0) {
        return Err("GIFs can be up to a minute long.".into());
    }
    match r.format.as_str() {
        // Closest resolution first, then H.264/AAC where it exists because it
        // plays everywhere. Above 1080p YouTube only offers VP9 or AV1.
        "mp4" | "gif" => add(&["-S", &format!("res:{q},fps,vcodec:h264,acodec:aac")]),
        "mkv" => add(&["-S", &format!("res:{q},fps")]),
        "webm" => add(&["-S", &format!("res:{q},fps"), "-f", "bv[ext=webm]+ba[ext=webm]/b[ext=webm]"]),
        "mp3" => add(&["-f", "ba/b", "--audio-quality", &format!("{q}K")]),
        // These exist on YouTube as they are, so nothing is lost converting.
        "m4a" => add(&["-f", "ba[ext=m4a]/ba/b"]),
        "opus" => add(&["-f", "ba[acodec=opus]/ba/b"]),
        "flac" | "wav" => add(&["-f", "ba/b"]),
        other => return Err(format!("Unknown format: {other}")),
    }
    if is_video {
        add(&["--merge-output-format", container, "--remux-video", container]);
    } else {
        add(&["-x", "--audio-format", &r.format]);
        if r.format != "wav" {
            add(&["--embed-thumbnail", "--convert-thumbnails", "jpg"]);
        }
    }

    if is_video && !gif && !r.subtitles.is_empty() {
        let lang = &r.sub_lang;
        if lang.is_empty() || !lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err("The subtitle language in Settings should be a code like en or pt-BR.".into());
        }
        // Takes en-GB but not en-de, which is YouTube's machine translation. yt-dlp
        // ignores case unless told otherwise.
        let langs = format!("{lang}(-(?-i:[A-Z]{{2}}))?");
        add(&["--write-subs", "--write-auto-subs", "--sub-langs", &langs]);
        match r.subtitles.as_str() {
            // Without the second option the subtitle files are left over as well.
            "embed" => add(&["--embed-subs", "--compat-options", "no-keep-subs"]),
            _ => add(&["--convert-subs", "srt"]),
        }
    }
    if r.skip_sponsors {
        add(&["--sponsorblock-remove", "sponsor,selfpromo"]);
    }
    if r.save_thumbnail {
        add(&["--write-thumbnail", "--convert-thumbnails", "jpg"]);
    }
    if r.save_description {
        add(&["--write-description"]);
    }
    if r.speed_limit > 0 {
        add(&["--limit-rate", &format!("{}K", r.speed_limit)]);
    }
    if r.split_chapters && !gif {
        add(&["--split-chapters"]);
    }

    let mut trimmed = String::new();
    if r.start.is_some() || r.end.is_some() {
        let start = r.start.unwrap_or(0.0);
        if start < 0.0 || r.end.is_some_and(|e| e <= start) {
            return Err("The end time has to be after the start time.".into());
        }
        let end = r.end.map_or("inf".into(), |e| e.to_string());
        add(&["--download-sections", &format!("*{start}-{end}"), "--force-keyframes-at-cuts"]);
        let until = r.end.map_or("end".into(), short_time);
        trimmed = format!(" ({}-{until})", short_time(start));
    }
    for (field, value) in [("title", &r.title), ("artist", &r.artist), ("album", &r.album)] {
        let value = value.trim();
        if !value.is_empty() {
            // The leading space stops yt-dlp reading a single word as a field name.
            let literal = value.replace('%', "%%").replace(':', "\\:");
            add(&["--parse-metadata", &format!(" {literal}: %(meta_{field})s")]);
        }
    }

    let title = "%(meta_title,title).150B";
    let quality = match r.format.as_str() {
        // The real size, since the video may not go as high as asked.
        "mp4" | "mkv" | "webm" => " %(resolution)s".to_string(),
        "mp3" => format!(" {q}k"),
        _ => String::new(),
    };
    let name = match r.filename.as_str() {
        "title" => title.to_string(),
        "quality" => format!("{title}{quality}"),
        "channel" => format!("%(channel,uploader|Unknown).60B - {title}"),
        "date" => format!("%(upload_date>%Y-%m-%d|Undated)s {title}"),
        _ => format!("{title} [%(id)s]{quality}"),
    };
    add(&["-o", &format!("{name}{trimmed}.%(ext)s")]);
    add(&["-o", "chapter:%(section_number)03d %(section_title).100B.%(ext)s"]);
    Ok(args)
}

/// 65 -> "1m05s", without the characters Windows forbids in file names.
fn short_time(seconds: f64) -> String {
    let s = seconds.round() as u64;
    format!("{}m{:02}s", s / 60, s % 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(r: Request) -> String {
        download_args(&r).unwrap().join(" ")
    }

    #[test]
    fn errors_lose_their_prefix() {
        let s = "WARNING: x\nERROR: [youtube] abc: Video unavailable\n";
        assert_eq!(readable_error(s), "Video unavailable");
        assert_eq!(readable_error("ERROR: no network"), "no network");
    }

    #[test]
    fn portrait_videos_use_the_short_side() {
        let v = json!({"title": "t", "chapters": [{}, {}], "formats": [
            {"vcodec": "avc1", "width": 1080, "height": 1920},
            {"vcodec": "vp9", "width": 1080, "height": 1920},
            {"vcodec": "avc1", "width": 720, "height": 1280},
            {"vcodec": "none", "height": 90}
        ]});
        match parse_found(&v, "u", false).unwrap() {
            Found::Video(i) => assert_eq!((i.heights, i.chapters), (vec![1080, 720], 2)),
            _ => panic!(),
        }
    }

    #[test]
    fn lists_are_flattened_and_skip_what_cannot_be_saved() {
        let v = json!({"_type": "playlist", "title": "Channel", "entries": [
            {"_type": "playlist", "entries": [
                {"url": "a", "title": "A", "thumbnails": [{"url": "small"}, {"url": "big"}]},
                {"url": "x", "title": "Live", "live_status": "is_live"},
                {"url": "y", "title": "[Private video]"}
            ]},
            {"_type": "playlist", "entries": [{"url": "b", "title": "B", "view_count": 7}]}
        ]});
        match parse_found(&v, "u", false).unwrap() {
            Found::List { items, .. } => {
                assert_eq!(items.iter().map(|i| i.url.as_str()).collect::<Vec<_>>(), ["a", "b"]);
                assert_eq!(items[0].thumbnail.as_deref(), Some("big"));
                assert_eq!(items[1].views, Some(7));
            }
            _ => panic!(),
        }
        assert!(parse_found(&json!({"_type": "playlist", "entries": []}), "u", false).is_err());
    }

    #[test]
    fn search_filters_match_youtubes_own_links() {
        let url = |f| search_url("a b&c", &f).unwrap();
        assert!(url(Filters::default()).ends_with("search_query=a+b%26c&sp=EgIQAQ%3D%3D"));
        assert!(url(Filters { by_views: true, ..Default::default() }).ends_with("sp=CAMSAhAB"));
        assert!(url(Filters { date: 3, ..Default::default() }).ends_with("sp=EgQIAxAB"));
        assert!(url(Filters { live: true, ..Default::default() }).ends_with("sp=EgJAAQ%3D%3D"));
        assert!(url(Filters { length: 2, ..Default::default() }).ends_with("sp=EgQQARgC"));
    }

    #[test]
    fn options_become_arguments() {
        let a = args(Request {
            format: "mp3".into(),
            quality: 192,
            start: Some(65.0),
            end: Some(130.0),
            artist: "AC: 100%".into(),
            filename: "title".into(),
            ..Default::default()
        });
        assert!(a.contains("--audio-quality 192K"));
        assert!(a.contains("*65-130"));
        assert!(a.contains(r"--parse-metadata  AC\: 100%%: %(meta_artist)s"));
        assert!(a.contains("%(meta_title,title).150B (1m05s-2m10s).%(ext)s"));
    }

    #[test]
    fn gifs_come_down_as_short_videos() {
        let gif = |end| Request { format: "gif".into(), quality: 480, start: Some(10.0), end: Some(end), split_chapters: true, ..Default::default() };
        let a = args(gif(20.0));
        assert!(a.contains("res:480") && a.contains("--remux-video mp4") && !a.contains("--split-chapters"));
        assert!(download_args(&gif(90.0)).is_err());
    }

    #[test]
    fn bad_options_are_refused() {
        let bad = |r: Request| download_args(&r).is_err();
        assert!(bad(Request { format: "exe".into(), ..Default::default() }));
        assert!(bad(Request {
            format: "mp4".into(),
            start: Some(9.0),
            end: Some(3.0),
            ..Default::default()
        }));
        assert!(bad(Request {
            format: "mp4".into(),
            subtitles: "embed".into(),
            sub_lang: ".*".into(),
            ..Default::default()
        }));
    }
}

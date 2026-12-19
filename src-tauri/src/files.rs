//! Looking after saved files: deleting, renaming, tags, and the text beside them.

use crate::media::{free_path, kind, safe_name, strings};
use crate::ytdlp::command;
use lofty::{
    config::WriteOptions,
    file::{TaggedFile, TaggedFileExt},
    tag::{Accessor, ItemKey, Tag, TagExt},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

const GONE: &str = "That file has been moved or deleted.";

fn check(path: &Path) -> Result<(), String> {
    if path.is_file() && kind(path).is_some() { Ok(()) } else { Err(GONE.into()) }
}

/// Lyrics and subtitles belonging to a file: "Song.lrc", "Video.en.srt".
fn companions(path: &Path) -> Vec<PathBuf> {
    let (Some(dir), Some(stem)) = (path.parent(), path.file_stem()) else { return vec![] };
    let start = format!("{}.", stem.to_string_lossy());
    let mut found: Vec<_> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().unwrap_or_default().to_string_lossy();
            let ext = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
            let Some(rest) = name.strip_prefix(&start) else { return false };
            // At most a language between the name and the ending.
            matches!(ext.as_str(), "lrc" | "srt" | "vtt") && rest.matches('.').count() <= 1
        })
        .collect();
    found.sort();
    found
}

/// Moves files to the Recycle Bin, with their lyrics and subtitles. Returns the
/// ones that are gone, so a failure partway is still reported truthfully.
pub fn recycle(paths: &[PathBuf]) -> (Vec<PathBuf>, Option<String>) {
    let mut gone = vec![];
    for path in paths {
        let extras = companions(path);
        let result = check(path).and_then(|_| trash::delete(path).map_err(|e| format!("Couldn't delete the file: {e}")));
        if let Err(e) = result {
            return (gone, Some(e));
        }
        for extra in extras {
            let _ = trash::delete(extra);
        }
        gone.push(path.clone());
    }
    (gone, None)
}

/// Gives a file a new name, keeping its ending and folder.
pub fn rename(path: &Path, name: &str) -> Result<PathBuf, String> {
    check(path)?;
    if name.trim().is_empty() {
        return Err("Type a name first.".into());
    }
    let stem = safe_name(name);
    let ext = path.extension().unwrap_or_default().to_string_lossy();
    let to = path.with_file_name(format!("{stem}.{ext}"));
    if to == path {
        return Ok(to);
    }
    // Changing only capitals is fine: Windows sees that as the same file.
    let same = to.to_string_lossy().to_lowercase() == path.to_string_lossy().to_lowercase();
    if to.exists() && !same {
        return Err("There's already a file with that name.".into());
    }
    let old = format!("{}.", path.file_stem().unwrap_or_default().to_string_lossy());
    let extras = companions(path);
    fs::rename(path, &to).map_err(|e| format!("Couldn't rename the file: {e}"))?;
    for extra in extras {
        let rest = extra.file_name().unwrap_or_default().to_string_lossy().replacen(&old, "", 1);
        let new = extra.with_file_name(format!("{stem}.{rest}"));
        if same || !new.exists() {
            let _ = fs::rename(&extra, new);
        }
    }
    Ok(to)
}

#[derive(Serialize, Deserialize, Default)]
pub struct Tags {
    title: String,
    artist: String,
    album: String,
}

fn open(path: &Path) -> Result<TaggedFile, String> {
    check(path)?;
    lofty::read_from_path(path).map_err(|_| "This kind of file can't hold song details.".into())
}

pub fn tags(path: &Path) -> Result<Tags, String> {
    let file = open(path)?;
    let Some(tag) = file.primary_tag().or(file.first_tag()) else { return Ok(Tags::default()) };
    let text = |v: Option<std::borrow::Cow<str>>| v.unwrap_or_default().into_owned();
    Ok(Tags { title: text(tag.title()), artist: text(tag.artist()), album: text(tag.album()) })
}

pub fn set_tags(path: &Path, new: Tags) -> Result<(), String> {
    let mut file = open(path)?;
    if file.primary_tag().is_none() {
        file.insert_tag(Tag::new(file.primary_tag_type()));
    }
    let tag = file.primary_tag_mut().ok_or("This kind of file can't hold song details.")?;
    for (key, value) in [
        (ItemKey::TrackTitle, new.title),
        (ItemKey::TrackArtist, new.artist),
        (ItemKey::AlbumTitle, new.album),
    ] {
        match value.trim() {
            "" => tag.remove_key(&key),
            text => drop(tag.insert_text(key, text.into())),
        }
    }
    tag.save_to_path(path, WriteOptions::default()).map_err(|e| e.to_string())
}

#[derive(Serialize, Default)]
pub struct Words {
    /// Timed lyrics, in LRC form.
    timed: String,
    plain: String,
    /// The text of each subtitle file, with its language.
    subtitles: Vec<(String, String)>,
}

/// The lyrics and subtitles the player can show with a file.
pub fn words(path: &Path) -> Result<Words, String> {
    check(path)?;
    let mut words = Words::default();
    for extra in companions(path) {
        if fs::metadata(&extra).map_or(true, |m| m.len() > 5_000_000) {
            continue;
        }
        let text = String::from_utf8_lossy(&fs::read(&extra).unwrap_or_default()).into_owned();
        if extra.extension().is_some_and(|e| e.eq_ignore_ascii_case("lrc")) {
            words.timed = text;
        } else {
            let own = path.file_stem().unwrap_or_default().len();
            let name = extra.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            words.subtitles.push((name.get(own + 1..).unwrap_or("").to_string(), text));
        }
    }
    if let Ok(file) = lofty::read_from_path(path) {
        let tag = file.primary_tag().or(file.first_tag());
        words.plain = tag.and_then(|t| t.get_string(&ItemKey::Lyrics)).unwrap_or_default().to_string();
    }
    Ok(words)
}

/// Saves the picture a video shows at `time`, next to the video.
pub fn frame(path: &Path, time: f64) -> Result<PathBuf, String> {
    check(path)?;
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let at = time.max(0.0);
    let label = format!("{stem} {}m{:02}s", at as u64 / 60, at as u64 % 60);
    let out = free_path(path.parent().unwrap_or(Path::new(".")), &label, "png");
    let done = command("ffmpeg")
        .args(["-v", "error", "-nostdin", "-y", "-ss", &at.to_string(), "-i"])
        .arg(path)
        .args(strings(&["-an", "-frames:v", "1"]))
        .arg(&out)
        .output()
        .map_err(|e| format!("Couldn't start ffmpeg: {e}"))?;
    if done.status.success() && out.exists() { Ok(out) } else { Err("That picture couldn't be saved.".into()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renaming_takes_lyrics_along_and_never_overwrites() {
        let dir = std::env::temp_dir().join(format!("clipsox-rename-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.mp3", "a.lrc", "a.en.srt", "a.b.c.srt", "ab.lrc", "taken.mp3"] {
            fs::write(dir.join(name), name).unwrap();
        }
        assert!(rename(&dir.join("a.mp3"), "taken").is_err());
        assert!(rename(&dir.join("a.mp3"), "  ").is_err());
        assert_eq!(rename(&dir.join("a.mp3"), "new/name").unwrap(), dir.join("newname.mp3"));
        for name in ["newname.mp3", "newname.lrc", "newname.en.srt", "a.b.c.srt", "ab.lrc", "taken.mp3"] {
            assert!(dir.join(name).exists(), "{name}");
        }
        assert_eq!(rename(&dir.join("newname.mp3"), "NewName").unwrap(), dir.join("NewName.mp3"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_media_can_be_deleted() {
        let file = std::env::temp_dir().join(format!("clipsox-keep-{}.txt", std::process::id()));
        fs::write(&file, "x").unwrap();
        let (gone, error) = recycle(std::slice::from_ref(&file));
        assert!(gone.is_empty() && error.is_some() && file.exists());
        fs::remove_file(file).unwrap();
    }
}

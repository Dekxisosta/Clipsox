//! Work on files already on this PC, done by ffmpeg.

use crate::ytdlp::command;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

pub const VIDEO: [&str; 7] = ["mp4", "mkv", "webm", "mov", "avi", "m4v", "gif"];
pub const AUDIO: [&str; 8] = ["mp3", "m4a", "opus", "flac", "wav", "ogg", "aac", "wma"];

/// Running ffmpeg work that can be cancelled: task id -> process id.
#[derive(Default)]
pub struct Tasks(Mutex<HashMap<u64, Option<u32>>>);

#[derive(Serialize, Clone)]
struct TaskProgress {
    id: u64,
    percent: f64,
}

// ---- Looking at files ----

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// Milliseconds since 1970. Created is when the file landed on this PC.
    pub created: u64,
    pub modified: u64,
    pub duration: f64,
    pub width: u64,
    pub height: u64,
    pub video: Option<String>,
    pub audio: Option<String>,
}

fn file_facts(path: &Path) -> Option<MediaInfo> {
    let meta = fs::metadata(path).ok().filter(|m| m.is_file())?;
    let ms = |t: std::io::Result<SystemTime>| {
        t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64)
    };
    let modified = ms(meta.modified()).unwrap_or(0);
    Some(MediaInfo {
        path: path.to_string_lossy().into_owned(),
        name: path.file_name()?.to_string_lossy().into_owned(),
        size: meta.len(),
        created: ms(meta.created()).unwrap_or(modified),
        modified,
        ..Default::default()
    })
}

pub fn info(path: &Path) -> Result<MediaInfo, String> {
    let mut info = file_facts(path).ok_or("That file has been moved or deleted.")?;
    let out = command("ffprobe")
        .args(["-v", "error", "-show_streams", "-show_format", "-of", "json"])
        .arg(path)
        .output()
        .map_err(|e| format!("Couldn't start ffprobe: {e}"))?;
    let v: Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
    info.duration = v["format"]["duration"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0.0);
    for s in v["streams"].as_array().into_iter().flatten() {
        let codec = s["codec_name"].as_str().unwrap_or_default().to_string();
        match s["codec_type"].as_str() {
            // Cover art counts as a video stream too, but isn't one.
            Some("video") if s["disposition"]["attached_pic"] != 1 && info.video.is_none() => {
                info.width = s["width"].as_u64().unwrap_or(0);
                info.height = s["height"].as_u64().unwrap_or(0);
                info.video = Some(codec);
            }
            Some("audio") if info.audio.is_none() => info.audio = Some(codec),
            _ => {}
        }
    }
    if info.video.is_none() && info.audio.is_none() {
        return Err(format!("{} isn't a video or audio file.", info.name));
    }
    Ok(info)
}

/// Details of each file, a few at a time. Files that can't be read are left out.
pub fn infos(paths: Vec<PathBuf>) -> Vec<MediaInfo> {
    let mut all = vec![];
    for some in paths.chunks(6) {
        let found: Vec<_> = thread::scope(|s| {
            let jobs: Vec<_> = some.iter().map(|p| s.spawn(move || info(p).ok())).collect();
            jobs.into_iter().filter_map(|j| j.join().ok().flatten()).collect()
        });
        all.extend(found);
    }
    all
}

/// Video and audio files in these folders and one level below, newest first.
pub fn scan(folders: Vec<PathBuf>) -> Vec<MediaInfo> {
    fn add(dir: &Path, deeper: bool, found: &mut Vec<MediaInfo>) {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                if deeper {
                    add(&path, false, found);
                }
            } else if kind(&path).is_some() {
                found.extend(file_facts(&path));
            }
        }
    }
    let mut found = vec![];
    for folder in folders {
        add(&folder, true, &mut found);
    }
    found.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.path.cmp(&b.path)));
    found.dedup_by(|a, b| a.path == b.path);
    found
}

/// "video", "audio" or nothing, going by the file's ending.
pub fn kind(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    if VIDEO.contains(&ext.as_str()) {
        Some("video")
    } else if AUDIO.contains(&ext.as_str()) {
        Some("audio")
    } else {
        None
    }
}

/// Names something kept in the cache for a file. It changes whenever the file does.
fn cache_key(path: &Path) -> Result<String, String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let facts = file_facts(path).ok_or("That file has been moved or deleted.")?;
    let mut h = DefaultHasher::new();
    (&facts.path, facts.modified, facts.size).hash(&mut h);
    Ok(format!("{:x}", h.finish()))
}

pub fn is_gif(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("gif"))
}

/// H.264 can't have an odd width or height, but GIFs often do.
const EVEN_SIZE: &str = "scale=trunc(iw/2)*2:trunc(ih/2)*2";

/// The file the player should open. A GIF can't be paused or searched through
/// in a web page, so it gets a hidden video copy.
pub fn playable(app: &AppHandle, path: &Path) -> Result<PathBuf, String> {
    const KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    if !is_gif(path) {
        return Ok(path.to_path_buf());
    }
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("gifs");
    let out = dir.join(format!("{}.mp4", cache_key(path)?));
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if out.exists() {
        return Ok(out);
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for old in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let age = old.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if age.is_some_and(|a| a > KEEP) {
            let _ = fs::remove_file(old.path());
        }
    }
    finish(&out, |temp| {
        let made = command("ffmpeg")
            .args(["-v", "error", "-nostdin", "-y", "-i"])
            .arg(path)
            .args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p"])
            .args(["-vf", EVEN_SIZE, "-movflags", "+faststart"])
            .arg(temp)
            .output()
            .map_err(|e| format!("Couldn't start ffmpeg: {e}"))?;
        if made.status.success() { Ok(()) } else { Err("That GIF couldn't be opened.".into()) }
    })
}

/// A small picture for a file: its cover art, or a frame from near the start.
pub fn thumbnail(app: &AppHandle, path: &Path) -> Result<PathBuf, String> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("thumbs");
    let out = dir.join(format!("{}.jpg", cache_key(path)?));
    if !out.exists() {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        // Asking to start at 0 would skip cover art, so only seek when there's a reason to.
        let grab = |seek: &[&str]| {
            let _ = command("ffmpeg")
                .args(["-v", "error", "-nostdin", "-y"])
                .args(seek)
                .arg("-i")
                .arg(path)
                .args(["-an", "-frames:v", "1", "-vf", "scale=320:-2"])
                .arg(&out)
                .output();
        };
        if kind(path) == Some("video") {
            grab(&["-ss", "2"]);
        }
        if !out.exists() {
            grab(&[]); // a song, or a video shorter than two seconds
        }
    }
    if out.exists() { Ok(out) } else { Err("No picture".into()) }
}

#[derive(Serialize)]
pub struct Wave {
    peaks: Vec<f32>,
    duration: f64,
}

/// The loudest sample in each of `buckets` equal slices of the file.
pub fn waveform(path: &Path, buckets: usize) -> Result<Wave, String> {
    let duration = info(path)?.duration;
    if duration <= 0.0 {
        return Err("No audio found in that file".into());
    }
    let buckets = buckets.clamp(50, 6000);
    const RATE: f64 = 16000.0;
    let mut child = command("ffmpeg")
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(path)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Couldn't start ffmpeg: {e}"))?;
    let mut reader = BufReader::with_capacity(1 << 16, child.stdout.take().unwrap());
    let mut peaks = vec![0f32; buckets];
    let per_sample = buckets as f64 / (duration * RATE);
    let mut sample = [0u8; 4];
    let mut n = 0u64;
    while reader.read_exact(&mut sample).is_ok() {
        let i = ((n as f64 * per_sample) as usize).min(buckets - 1);
        peaks[i] = peaks[i].max(f32::from_le_bytes(sample).abs());
        n += 1;
    }
    let _ = child.wait();
    if n == 0 {
        return Err("No audio found in that file".into());
    }
    Ok(Wave { peaks, duration })
}

// ---- Running ffmpeg ----

/// Runs one piece of work that `cancel` can stop, forgetting it afterwards.
pub fn task<T>(app: &AppHandle, id: u64, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let tasks = app.state::<Tasks>();
    tasks.0.lock().unwrap().insert(id, None);
    let result = work();
    // Cancelling removes the entry, so a missing one means it was stopped.
    let finished = tasks.0.lock().unwrap().remove(&id).is_some();
    if finished { result } else { Err("Cancelled".into()) }
}

pub fn cancel(app: &AppHandle, id: u64) {
    if let Some(Some(pid)) = app.state::<Tasks>().0.lock().unwrap().remove(&id) {
        crate::jobs::kill_tree(pid);
    }
}

pub fn stop_all(app: &AppHandle) {
    for (_, pid) in app.state::<Tasks>().0.lock().unwrap().drain() {
        if let Some(pid) = pid {
            crate::jobs::kill_tree(pid);
        }
    }
}

/// Runs ffmpeg inside a task. `part` is the share of the progress bar this run
/// covers, for work that takes several runs.
pub fn ffmpeg(
    app: &AppHandle,
    id: u64,
    args: &[String],
    dir: &Path,
    duration: f64,
    part: (f64, f64),
) -> Result<(), String> {
    let mut child = {
        let tasks = app.state::<Tasks>();
        let mut map = tasks.0.lock().unwrap();
        if !map.contains_key(&id) {
            return Err("Cancelled".into());
        }
        let child = command("ffmpeg")
            .args(["-hide_banner", "-v", "error", "-nostdin", "-y", "-progress", "pipe:1", "-nostats"])
            .args(args)
            .current_dir(dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Couldn't start ffmpeg: {e}"))?;
        map.insert(id, Some(child.id()));
        child
    };
    let mut stderr = child.stderr.take().unwrap();
    let errors = thread::spawn(move || {
        let mut text = Vec::new();
        let _ = stderr.read_to_end(&mut text);
        String::from_utf8_lossy(&text).into_owned()
    });
    for line in BufReader::new(child.stdout.take().unwrap()).lines().map_while(Result::ok) {
        let Some(us) = line.strip_prefix("out_time_us=").and_then(|t| t.parse::<f64>().ok()) else {
            continue;
        };
        if duration > 0.0 {
            let done = (us / 1e6 / duration).clamp(0.0, 1.0);
            let percent = (part.0 + (part.1 - part.0) * done) * 100.0;
            let _ = app.emit("task", TaskProgress { id, percent });
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let errors = errors.join().unwrap_or_default();
    let tasks = app.state::<Tasks>();
    if let Some(pid) = tasks.0.lock().unwrap().get_mut(&id) {
        *pid = None; // it has ended, so there's nothing left to kill
    }
    if status.success() {
        Ok(())
    } else {
        let line = errors.lines().rev().find(|l| !l.trim().is_empty());
        Err(line.unwrap_or("ffmpeg stopped without giving a reason.").trim().to_string())
    }
}

pub fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

/// Makes a name Windows accepts.
pub fn safe_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| !r#"\/:*?"<>|"#.contains(*c) && !c.is_control())
        .take(150)
        .collect();
    let clean = clean.trim().trim_end_matches(['.', ' ']);
    if clean.is_empty() { "untitled".into() } else { clean.into() }
}

/// A path that doesn't exist yet: "Name.mp3", then "Name (2).mp3" and so on.
pub fn free_path(folder: &Path, stem: &str, ext: &str) -> PathBuf {
    let stem = safe_name(stem);
    let mut path = folder.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while path.exists() {
        path = folder.join(format!("{stem} ({n}).{ext}"));
        n += 1;
    }
    path
}

/// Encoding settings for each format. `quality` is the bitrate for mp3.
pub fn encoder(format: &str, quality: u32) -> Result<Vec<String>, String> {
    let kbps = format!("{}k", if quality > 0 { quality } else { 320 });
    Ok(match format {
        "mp4" => strings(&[
            "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac",
            "-b:a", "192k", "-movflags", "+faststart",
        ]),
        "mkv" => strings(&[
            "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac",
            "-b:a", "192k",
        ]),
        "webm" => strings(&[
            "-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-row-mt", "1", "-deadline", "realtime",
            "-cpu-used", "5", "-c:a", "libopus", "-b:a", "160k",
        ]),
        "mp3" => strings(&["-c:a", "libmp3lame", "-b:a", &kbps, "-id3v2_version", "3"]),
        "m4a" => strings(&["-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"]),
        "opus" => strings(&["-c:a", "libopus", "-b:a", "160k"]),
        "flac" => strings(&["-c:a", "flac"]),
        "wav" => strings(&["-c:a", "pcm_s16le"]),
        other => return Err(format!("Unknown format: {other}")),
    })
}

/// The loudness music services aim for, so songs sit level with each other.
const EVEN_VOLUME: &str = "loudnorm=I=-14:TP=-1.5:LRA=11";

/// Writes to a temporary name first, so a half-made file is never left looking finished.
fn finish<T>(
    out: &Path,
    make: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<PathBuf, String> {
    let ext = out.extension().and_then(|e| e.to_str()).unwrap_or("tmp");
    let temp = out.with_extension(format!("part.{ext}"));
    let result = make(&temp).and_then(|_| fs::rename(&temp, out).map_err(|e| e.to_string()));
    if let Err(e) = result {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    Ok(out.to_path_buf())
}

// ---- Tools ----

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Convert {
    path: PathBuf,
    folder: PathBuf,
    format: String,
    quality: u32,
    even_volume: bool,
    start: Option<f64>,
    end: Option<f64>,
}

pub fn convert(app: &AppHandle, id: u64, c: &Convert) -> Result<PathBuf, String> {
    let info = info(&c.path)?;
    let to_video = VIDEO.contains(&c.format.as_str());
    if to_video && info.video.is_none() {
        return Err("That file has no picture, so it can only become audio.".into());
    }
    if !to_video && info.audio.is_none() {
        return Err("That file has no sound.".into());
    }
    let start = c.start.unwrap_or(0.0).max(0.0);
    let end = c.end.unwrap_or(info.duration).min(info.duration);
    if end <= start {
        return Err("The end time has to be after the start time.".into());
    }
    let trimmed = start > 0.0 || end < info.duration;
    let stem = c.path.file_stem().unwrap_or_default().to_string_lossy();
    let stem = if trimmed { format!("{stem} (cut)") } else { stem.into_owned() };
    let out = free_path(&c.folder, &stem, &c.format);
    if c.format == "gif" {
        // A GIF keeps its size. A video is far bigger than a GIF should be.
        let (width, fps) = if is_gif(&c.path) { (1280, 25) } else { (480, 15) };
        return write_gif(app, id, &c.path, (start, end - start), width, fps, &out);
    }

    let mut args = vec!["-ss".into(), start.to_string(), "-t".into(), (end - start).to_string()];
    args.extend(["-i".into(), c.path.to_string_lossy().into_owned()]);
    args.extend(encoder(&c.format, c.quality)?);
    if !to_video {
        args.push("-vn".into());
    } else if is_gif(&c.path) {
        args.extend(strings(&["-vf", EVEN_SIZE]));
    } else if !trimmed && (c.format == "mkv" || (c.format == "mp4" && info.video.as_deref() == Some("h264"))) {
        args.extend(strings(&["-c:v", "copy"])); // already fits, so keep it untouched
    }
    if c.even_volume && info.audio.is_some() {
        args.extend(strings(&["-af", EVEN_VOLUME, "-ar", "48000"]));
    }
    finish(&out, |temp| {
        args.push(temp.to_string_lossy().into_owned());
        ffmpeg(app, id, &args, &c.folder, end - start, (0.0, 1.0))
    })
}

/// Evens out the volume of a finished download in place.
pub fn even_volume(app: &AppHandle, id: u64, path: &Path) -> Result<(), String> {
    let info = info(path)?;
    let Some(audio) = info.audio else { return Ok(()) };
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or_default();
    let codec = match audio.as_str() {
        "mp3" => strings(&["-c:a", "libmp3lame", "-b:a", "320k"]),
        "opus" | "vorbis" => strings(&["-c:a", "libopus", "-b:a", "160k"]),
        "flac" => strings(&["-c:a", "flac"]),
        "pcm_s16le" => strings(&["-c:a", "pcm_s16le"]),
        _ => strings(&["-c:a", "aac", "-b:a", "192k"]),
    };
    let mut args = vec!["-i".into(), path.to_string_lossy().into_owned()];
    // Ogg files can't take their cover art back this way, so only keep the sound.
    args.extend(if ext == "opus" { strings(&["-map", "0:a"]) } else { strings(&["-map", "0"]) });
    args.extend(strings(&["-c", "copy"]));
    args.extend(codec);
    args.extend(strings(&["-af", EVEN_VOLUME, "-ar", "48000"]));
    let temp = path.with_extension(format!("even.{ext}"));
    args.push(temp.to_string_lossy().into_owned());
    let dir = path.parent().unwrap_or(Path::new("."));
    let done = ffmpeg(app, id, &args, dir, info.duration, (0.0, 1.0))
        .and_then(|_| fs::rename(&temp, path).map_err(|e| e.to_string()));
    if done.is_err() {
        let _ = fs::remove_file(&temp);
    }
    done
}

/// Video and audio bitrates, and the height to shrink to, that fit `bytes`.
fn fit(bytes: f64, duration: f64, height: u64) -> Option<(u32, u32, u64)> {
    let total = bytes * 8.0 / duration / 1000.0 * 0.96; // leave room for the container
    let audio = if total > 600.0 { 128.0 } else if total > 250.0 { 64.0 } else { 32.0 };
    let video = total - audio;
    if video < 60.0 {
        return None;
    }
    let wanted = match video as u32 {
        0..=250 => 240,
        251..=600 => 360,
        601..=1200 => 480,
        1201..=3000 => 720,
        _ => 1080,
    };
    Some((video as u32, audio as u32, wanted.min(height)))
}

pub fn compress(app: &AppHandle, id: u64, path: &Path, folder: &Path, mb: f64) -> Result<PathBuf, String> {
    let info = info(path)?;
    let bytes = mb * 1_000_000.0;
    if info.size as f64 <= bytes {
        return Err(format!("That file is already under {mb} MB."));
    }
    let stem = format!("{} ({mb} MB)", path.file_stem().unwrap_or_default().to_string_lossy());
    let input = path.to_string_lossy().into_owned();
    let too_long = format!("It's too long to fit in {mb} MB. Pick a bigger size or cut it first.");

    if info.video.is_none() {
        let kbps = (bytes * 8.0 / info.duration / 1000.0 * 0.96) as u32;
        if kbps < 16 {
            return Err(too_long);
        }
        let rate = format!("{}k", kbps.min(320));
        let out = free_path(folder, &stem, "mp3");
        return finish(&out, |temp| {
            let args = strings(&["-i", &input, "-vn", "-c:a", "libmp3lame", "-b:a", &rate, &temp.to_string_lossy()]);
            ffmpeg(app, id, &args, folder, info.duration, (0.0, 1.0))
        });
    }

    if is_gif(path) {
        return shrink_gif(app, id, path, &info, bytes, &free_path(folder, &stem, "gif"));
    }
    let out = free_path(folder, &stem, "mp4");
    let log = std::env::temp_dir().join(format!("clipsox-pass-{id}"));
    let result = finish(&out, |temp| {
        // The encoder can overshoot a little, so aim lower if the first try doesn't fit.
        for (attempt, aim) in [1.0, 0.9, 0.8].into_iter().enumerate() {
            let (video, audio, height) = fit(bytes * aim, info.duration, info.height).ok_or(&too_long)?;
            let base = strings(&[
                "-i", &input, "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "medium",
                "-pix_fmt", "yuv420p", "-b:v", &format!("{video}k"),
                "-vf", &format!("scale=-2:{}", height & !1),
                "-passlogfile", &log.to_string_lossy(),
            ]);
            let from = if attempt == 0 { 0.0 } else { 0.5 };
            let first = [base.clone(), strings(&["-pass", "1", "-an", "-f", "null", "-"])].concat();
            ffmpeg(app, id, &first, folder, info.duration, (from, from + 0.2))?;
            let second = strings(&[
                "-pass", "2", "-c:a", "aac", "-b:a", &format!("{audio}k"), "-movflags", "+faststart",
                &temp.to_string_lossy(),
            ]);
            ffmpeg(app, id, &[base, second].concat(), folder, info.duration, (from + 0.2, 1.0))?;
            if fs::metadata(temp).is_ok_and(|m| m.len() as f64 <= bytes) {
                return Ok(());
            }
        }
        Err(too_long.clone())
    });
    for end in ["-0.log", "-0.log.mbtree"] {
        let _ = fs::remove_file(format!("{}{end}", log.display()));
    }
    result
}

/// Makes a GIF smaller until it fits, by shrinking its picture.
fn shrink_gif(app: &AppHandle, id: u64, path: &Path, info: &MediaInfo, bytes: f64, out: &Path) -> Result<PathBuf, String> {
    let mut width = info.width as f64;
    let mut size = info.size as f64;
    finish(out, |temp| {
        for attempt in 0..5 {
            // The size follows the picture's area, so the width goes by its square root.
            width *= (bytes / size).sqrt().min(1.0) * 0.95;
            if width < 80.0 {
                break;
            }
            let from = attempt as f64 / 5.0;
            let args = gif_args(path, (0.0, info.duration), width as u32, 15, temp);
            ffmpeg(app, id, &args, out.parent().unwrap_or(Path::new(".")), info.duration, (from, from + 0.2))?;
            size = fs::metadata(temp).map_err(|e| e.to_string())?.len() as f64;
            if size <= bytes {
                return Ok(());
            }
        }
        Err("It's too long to fit. Pick a bigger size, cut it first, or convert it to MP4.".into())
    })
}

#[derive(Deserialize)]
pub struct Gif {
    path: PathBuf,
    folder: PathBuf,
    start: f64,
    end: f64,
    width: u32,
    fps: u32,
}

pub fn gif(app: &AppHandle, id: u64, g: &Gif) -> Result<PathBuf, String> {
    let info = info(&g.path)?;
    if info.video.is_none() {
        return Err("That file has no picture to make a GIF from.".into());
    }
    let length = g.end.min(info.duration) - g.start;
    if length <= 0.0 {
        return Err("The end time has to be after the start time.".into());
    }
    let stem = g.path.file_stem().unwrap_or_default().to_string_lossy();
    let out = free_path(&g.folder, &stem, "gif");
    write_gif(app, id, &g.path, (g.start, length), g.width, g.fps, &out)
}

/// Turns a finished download into a GIF, leaving only that behind.
pub fn become_gif(app: &AppHandle, id: u64, path: &Path, width: u32) -> Result<PathBuf, String> {
    let length = info(path)?.duration;
    let out = write_gif(app, id, path, (0.0, length), width, 15, &path.with_extension("gif"))?;
    fs::remove_file(path).map_err(|e| e.to_string())?;
    Ok(out)
}

/// `part` is where to start and how long to go on for, in seconds.
fn write_gif(app: &AppHandle, id: u64, path: &Path, part: (f64, f64), width: u32, fps: u32, out: &Path) -> Result<PathBuf, String> {
    // A little over, because cuts land on the nearest frame. A GIF may be any length already.
    if part.1 > 61.0 && !is_gif(path) {
        return Err("GIFs get enormous, so keep it under a minute.".into());
    }
    finish(out, |temp| {
        let args = gif_args(path, part, width, fps, temp);
        ffmpeg(app, id, &args, out.parent().unwrap_or(Path::new(".")), part.1, (0.0, 1.0))
    })
}

fn gif_args(path: &Path, (start, length): (f64, f64), width: u32, fps: u32, out: &Path) -> Vec<String> {
    let filter = format!(
        "fps={},scale='min({},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
        fps.clamp(5, 30),
        width.clamp(80, 1280)
    );
    strings(&[
        "-ss", &start.to_string(), "-t", &length.to_string(), "-i", &path.to_string_lossy(),
        "-an", "-filter_complex", &filter, &out.to_string_lossy(),
    ])
}

/// Adds lyrics to a song's tags, and beside it as .lrc when they're timed.
pub fn add_lyrics(path: &Path, plain: &str, timed: &str) -> Result<(), String> {
    use lofty::{
        config::WriteOptions,
        file::TaggedFileExt,
        tag::{ItemKey, Tag, TagExt},
    };
    if !timed.is_empty() {
        fs::write(path.with_extension("lrc"), timed).map_err(|e| e.to_string())?;
    }
    let mut file = lofty::read_from_path(path).map_err(|e| e.to_string())?;
    let kind = file.primary_tag_type();
    if file.primary_tag().is_none() {
        file.insert_tag(Tag::new(kind));
    }
    let tag = file.primary_tag_mut().ok_or("This format can't hold lyrics.")?;
    tag.insert_text(ItemKey::Lyrics, plain.into());
    tag.save_to_path(path, WriteOptions::default()).map_err(|e| e.to_string())
}

// ---- Joining ----

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct JoinItem {
    path: PathBuf,
    label: String,
    duration: f64,
    volume: f64,
    /// Semitones.
    pitch: f64,
    start: f64,
    end: f64,
    fade_in: f64,
    fade_out: f64,
}

#[derive(Serialize)]
pub struct Joined {
    path: PathBuf,
    total: f64,
    /// How many were re-encoded. The rest were joined exactly as they are.
    edited: usize,
    tracks: Vec<JoinedTrack>,
}

#[derive(Serialize)]
struct JoinedTrack {
    start: f64,
    duration: f64,
}

impl JoinItem {
    /// No edits, so its MP3 frames can be copied without losing quality.
    fn is_plain(&self) -> bool {
        self.path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mp3"))
            && (self.volume - 1.0).abs() < 1e-3
            && self.pitch.abs() < 1e-3
            && self.start <= 0.001
            && self.end >= self.duration - 0.05
            && self.fade_in <= 0.0
            && self.fade_out <= 0.0
    }

    fn filters(&self) -> String {
        let length = self.end - self.start;
        let mut f = vec![];
        if self.pitch.abs() > 1e-3 {
            f.push(format!("rubberband=pitch={}", 2f64.powf(self.pitch / 12.0)));
        }
        if self.fade_in > 0.0 {
            f.push(format!("afade=t=in:d={}", self.fade_in));
        }
        if self.fade_out > 0.0 {
            f.push(format!("afade=t=out:st={}:d={}", (length - self.fade_out).max(0.0), self.fade_out));
        }
        f.push(format!("volume={}", self.volume));
        f.join(",")
    }
}

/// Joins songs into one MP3. Unedited MP3s are copied frame by frame.
pub fn join(app: &AppHandle, id: u64, items: &[JoinItem], kbps: u32) -> Result<Joined, String> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("joined");
    let _ = fs::remove_dir_all(&dir); // the previous join
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    // Mixing sample rates in one file plays at the wrong speed in some players,
    // so everything follows the first untouched song.
    let mut rate = None;
    let mut frames = vec![];
    let mut tracks = vec![];
    let (mut total, mut edited) = (0.0, 0);
    for (i, item) in items.iter().enumerate() {
        let part = (i as f64 / items.len() as f64, (i + 1) as f64 / items.len() as f64);
        let mut data = vec![];
        if item.is_plain() {
            data = fs::read(&item.path).map_err(|e| format!("Couldn't read {}: {e}", item.label))?;
            let this = sample_rate(audio_frames(&data));
            if this.is_none() || *rate.get_or_insert(this.unwrap_or(44100)) != this.unwrap_or(0) {
                data.clear();
            }
        }
        if data.is_empty() {
            if item.end - item.start < 0.05 {
                return Err(format!("The cut on “{}” leaves nothing to hear.", item.label));
            }
            edited += 1;
            let temp = dir.join(format!("{i}.mp3"));
            let args = strings(&[
                "-ss", &item.start.to_string(), "-t", &(item.end - item.start).to_string(),
                "-i", &item.path.to_string_lossy(), "-vn", "-map_metadata", "-1",
                "-af", &item.filters(), "-ar", &rate.unwrap_or(44100).to_string(), "-ac", "2",
                "-c:a", "libmp3lame", "-b:a", &format!("{kbps}k"), &temp.to_string_lossy(),
            ]);
            ffmpeg(app, id, &args, &dir, item.end - item.start, part)
                .map_err(|e| format!("{}: {e}", item.label))?;
            data = fs::read(&temp).map_err(|e| e.to_string())?;
            let _ = fs::remove_file(&temp);
        }
        let audio = audio_frames(&data);
        let duration = duration(audio);
        if duration <= 0.0 {
            return Err(format!("{} doesn't look like a valid audio file.", item.label));
        }
        frames.extend_from_slice(audio);
        tracks.push(JoinedTrack { start: total, duration });
        total += duration;
        let _ = app.emit("task", TaskProgress { id, percent: part.1 * 100.0 });
    }

    // A last pass, still without re-encoding, writes the header that tells
    // players the true length.
    let raw = dir.join("raw.mp3");
    fs::write(&raw, frames).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let path = dir.join(format!("joined-{stamp}.mp3"));
    let args = strings(&["-f", "mp3", "-i", &raw.to_string_lossy(), "-c", "copy", &path.to_string_lossy()]);
    ffmpeg(app, id, &args, &dir, 0.0, (1.0, 1.0))?;
    let _ = fs::remove_file(raw);
    Ok(Joined { path, total, edited, tracks })
}

struct Frame {
    len: usize,
    samples: u32,
    sample_rate: u32,
    xing_off: usize,
}

/// Parses an MPEG Layer III frame header at the start of `d`.
fn parse_header(d: &[u8]) -> Option<Frame> {
    if d.len() < 4 || d[0] != 0xFF || d[1] & 0xE0 != 0xE0 {
        return None;
    }
    let version = (d[1] >> 3) & 3; // 0 = 2.5, 2 = v2, 3 = v1
    let layer = (d[1] >> 1) & 3; // 1 = Layer III
    let (br, sr) = ((d[2] >> 4) as usize, ((d[2] >> 2) & 3) as usize);
    if version == 1 || layer != 1 || br == 0 || br == 15 || sr == 3 {
        return None;
    }
    let pad = ((d[2] >> 1) & 1) as usize;
    let mono = (d[3] >> 6) == 3;
    let v1 = version == 3;

    const BR1: [u32; 15] = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const BR2: [u32; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const SR: [u32; 3] = [44100, 48000, 32000];
    let bitrate = (if v1 { BR1[br] } else { BR2[br] }) * 1000;
    let sample_rate = match version {
        3 => SR[sr],
        2 => SR[sr] / 2,
        _ => SR[sr] / 4,
    };
    let side = match (v1, mono) {
        (true, true) | (false, false) => 17,
        (true, false) => 32,
        (false, true) => 9,
    };
    Some(Frame {
        len: ((if v1 { 144 } else { 72 }) * bitrate / sample_rate) as usize + pad,
        samples: if v1 { 1152 } else { 576 },
        sample_rate,
        xing_off: 4 + side,
    })
}

/// Only the audio frames: no tags, and no Xing/Info frame, which would
/// otherwise describe the wrong length in the middle of a joined file.
fn audio_frames(d: &[u8]) -> &[u8] {
    let mut start = 0;
    if d.len() > 10 && &d[0..3] == b"ID3" {
        let size = d[6..10].iter().fold(0usize, |n, b| n << 7 | (b & 0x7F) as usize);
        start = 10 + size + if d[5] & 0x10 != 0 { 10 } else { 0 };
    }
    let mut end = d.len();
    if end >= 128 && &d[end - 128..end - 125] == b"TAG" {
        end -= 128;
    }
    if start >= end {
        return &[];
    }
    let a = &d[start..end];
    // The first frame that's followed by another valid one.
    for p in 0..a.len().min(64 * 1024) {
        let Some(f) = parse_header(&a[p..]) else { continue };
        let next = p + f.len;
        if next < a.len() && parse_header(&a[next..]).is_none() {
            continue;
        }
        let tag = a.get(p + f.xing_off..p + f.xing_off + 4);
        if tag == Some(b"Xing") || tag == Some(b"Info") {
            return &a[next.min(a.len())..];
        }
        return &a[p..];
    }
    &[]
}

fn sample_rate(frames: &[u8]) -> Option<u32> {
    parse_header(frames).map(|f| f.sample_rate)
}

/// Exact length, found by walking every frame.
fn duration(s: &[u8]) -> f64 {
    let (mut p, mut t) = (0, 0.0);
    while p + 4 <= s.len() {
        match parse_header(&s[p..]) {
            Some(f) => {
                t += f.samples as f64 / f.sample_rate as f64;
                p += f.len.max(1);
            }
            None => p += 1,
        }
    }
    t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_pick_sensible_bitrates() {
        // 60 seconds in 10 MB leaves about 1.28 Mbps.
        let (video, audio, height) = fit(10e6, 60.0, 1080).unwrap();
        assert!((1100..1200).contains(&video) && audio == 128 && height == 480);
        // An hour in 10 MB can't work.
        assert!(fit(10e6, 3600.0, 1080).is_none());
        // Never enlarge.
        assert_eq!(fit(50e6, 30.0, 240).unwrap().2, 240);
    }

    #[test]
    fn mp3_frames_are_found_past_tags_and_info() {
        // 128 kbps, 44.1 kHz, stereo: 417-byte frames.
        let frame = |tag: &[u8]| {
            let mut f = vec![0u8; 417];
            f[..4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
            f[36..36 + tag.len()].copy_from_slice(tag);
            f
        };
        let mut file = b"ID3\x04\x00\x00\x00\x00\x00\x05hello".to_vec();
        file.extend(frame(b"Info"));
        file.extend(frame(b""));
        file.extend(frame(b""));
        let frames = audio_frames(&file);
        assert_eq!(frames.len(), 834);
        assert_eq!(sample_rate(frames), Some(44100));
        assert!((duration(frames) - 2.0 * 1152.0 / 44100.0).abs() < 1e-9);
    }

    #[test]
    fn names_are_safe_for_windows() {
        assert_eq!(safe_name("AC/DC: live? "), "ACDC live");
        assert_eq!(safe_name("..."), "untitled");
    }
}

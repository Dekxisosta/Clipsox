//! Running, pausing and finishing downloads.

use crate::{
    media::{self, encoder, strings},
    ytdlp::{check_url, command, download_args, readable_error, spawn_error, ytdlp, Request},
};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
struct Job {
    /// Nothing while a recording is still being set up.
    pid: Option<u32>,
    stopped: bool,
    /// Keep the unfinished files so the download can carry on later.
    keep: bool,
    /// Only for recordings: writing "q" here ends them tidily.
    recorder: Option<ChildStdin>,
}

/// Downloads that are running, keyed by the id the interface gave them.
#[derive(Default)]
pub struct Jobs(Mutex<HashMap<u64, Job>>);

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Update {
    Title {
        id: u64,
        title: String,
    },
    Progress {
        id: u64,
        stream: &'static str,
        percent: Option<f64>,
        speed: Option<f64>,
        eta: Option<f64>,
    },
    Recording {
        id: u64,
        seconds: f64,
        bytes: f64,
    },
    Processing {
        id: u64,
    },
    Done {
        id: u64,
        path: PathBuf,
    },
    Failed {
        id: u64,
        message: String,
    },
    Stopped {
        id: u64,
    },
}

/// Each download works in its own folder here until it's finished.
fn jobs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    Ok(cache.join("jobs"))
}

pub fn start(app: AppHandle, request: Request) -> Result<(), String> {
    check_url(&request.url)?;
    if !request.folder.is_dir() {
        return Err("The save folder no longer exists. Choose another one and download again.".into());
    }
    let id = request.id;
    let temp = jobs_dir(&app)?.join(id.to_string());
    if request.live {
        return start_recording(app, request, temp);
    }

    let mut cmd = ytdlp();
    cmd.args(["--no-playlist", "--playlist-items", "1"])
        .args(download_args(&request)?)
        .args([
            "--embed-metadata",
            "--windows-filenames",
            "--progress",
            "--newline",
            "--progress-template",
            "download:PROG|%(info.vcodec)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
            "--progress-template",
            "postprocess:POST|",
            "--print",
            "before_dl:TITLE|%(title)s",
            "--print",
            "after_move:DONE|%(filepath)s",
        ])
        .arg("-P")
        .arg(format!("home:{}", temp.join("out").display()))
        .arg("-P")
        .arg(format!("temp:{}", temp.join("parts").display()))
        .args(["--", &request.url])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let child = {
        let jobs = app.state::<Jobs>();
        let mut map = jobs.0.lock().unwrap();
        if map.contains_key(&id) {
            return Err("That download is already running.".into());
        }
        let child = cmd.spawn().map_err(spawn_error)?;
        map.insert(id, Job { pid: Some(child.id()), ..Default::default() });
        child
    };
    thread::spawn(move || run(app, request, child, temp));
    Ok(())
}

fn parse_progress(id: u64, line: &str) -> Option<Update> {
    let parts: Vec<&str> = line.strip_prefix("PROG|")?.split('|').collect();
    let num = |i: usize| parts.get(i).and_then(|s| s.trim().parse::<f64>().ok());
    let percent = match (num(1), num(2).or_else(|| num(3))) {
        (Some(done), Some(total)) if total > 0.0 => Some((done / total * 100.0).min(100.0)),
        _ => None,
    };
    Some(Update::Progress {
        id,
        stream: if parts[0] == "none" { "audio" } else { "video" },
        percent,
        speed: num(4),
        eta: num(5),
    })
}

/// Calls `f` for each line, tolerating bytes that aren't valid UTF-8.
fn each_line(source: impl Read, mut f: impl FnMut(&str)) {
    let mut reader = BufReader::new(source);
    let mut buf = Vec::new();
    while matches!(reader.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
        f(String::from_utf8_lossy(&buf).trim());
        buf.clear();
    }
}

fn run(app: AppHandle, request: Request, mut child: Child, temp: PathBuf) {
    let id = request.id;
    let send = |u: Update| {
        let _ = app.emit("download", u);
    };

    // stderr gets its own thread so neither pipe can fill up and stall yt-dlp.
    // Post-processing progress arrives there, mixed in with warnings and errors.
    let stderr = child.stderr.take().unwrap();
    let handle = app.clone();
    let errors = thread::spawn(move || {
        let mut text = String::new();
        each_line(stderr, |line| {
            if line.starts_with("POST|") {
                let _ = handle.emit("download", Update::Processing { id });
            } else {
                text.push_str(line);
                text.push('\n');
            }
        });
        text
    });

    let mut main_file = None;
    each_line(child.stdout.take().unwrap(), |line| {
        if let Some(p) = line.strip_prefix("DONE|") {
            main_file = Some(PathBuf::from(p));
        } else if let Some(title) = line.strip_prefix("TITLE|") {
            send(Update::Title { id, title: title.into() });
        } else if let Some(update) = parse_progress(id, line) {
            send(update);
        }
    });

    let ok = child.wait().is_ok_and(|s| s.success());
    let errors = errors.join().unwrap_or_default();
    // Forget the pid before `child` is dropped, so it can't be reused and killed.
    let job = app.state::<Jobs>().0.lock().unwrap().remove(&id);

    let update = match (main_file, job) {
        (Some(main), _) if ok => complete(&app, &request, &main, &temp),
        (_, Some(job)) if job.stopped => {
            if !job.keep {
                remove(&temp);
            }
            Update::Stopped { id }
        }
        _ => Update::Failed { id, message: readable_error(&errors) },
    };
    send(update);
}

/// The last steps once everything is downloaded.
fn complete(app: &AppHandle, request: &Request, main: &Path, temp: &Path) -> Update {
    let id = request.id;
    let out = temp.join("out");
    let mut main = main.to_path_buf();
    if request.format == "gif" {
        let _ = app.emit("download", Update::Processing { id });
        match media::task(app, id, || media::become_gif(app, id, &main, request.quality)) {
            Ok(gif) => main = gif,
            Err(e) if e == "Cancelled" => {
                remove(temp);
                return Update::Stopped { id };
            }
            Err(e) => return Update::Failed { id, message: format!("Couldn't make the GIF: {e}") },
        }
    } else if request.even_volume {
        let _ = app.emit("download", Update::Processing { id });
        let evened = media::task(app, id, || {
            for file in fs::read_dir(&out).map_err(|e| e.to_string())?.flatten() {
                if matches!(media::kind(&file.path()), Some(_)) {
                    media::even_volume(app, id, &file.path())?;
                }
            }
            Ok(())
        });
        match evened {
            Err(e) if e == "Cancelled" => {
                remove(temp);
                return Update::Stopped { id };
            }
            Err(e) => return Update::Failed { id, message: format!("Couldn't even out the volume: {e}") },
            Ok(()) => {}
        }
    }
    match deliver(&out, &main, &request.folder, request.split_chapters) {
        Ok(path) => {
            remove(temp);
            Update::Done { id, path }
        }
        Err(e) => Update::Failed { id, message: format!("Couldn't save the file: {e}") },
    }
}

// ---- Recording live streams ----

fn start_recording(app: AppHandle, request: Request, temp: PathBuf) -> Result<(), String> {
    let id = request.id;
    if app.state::<Jobs>().0.lock().unwrap().insert(id, Job::default()).is_some() {
        return Err("That recording is already running.".into());
    }
    thread::spawn(move || {
        let recorded = record(&app, &request, &temp);
        let stopped = app.state::<Jobs>().0.lock().unwrap().get(&id).is_some_and(|j| j.stopped);
        let update = match recorded {
            _ if stopped => {
                remove(&temp);
                Update::Stopped { id }
            }
            Ok(file) => complete(&app, &request, &file, &temp),
            Err(message) => Update::Failed { id, message },
        };
        // Only now, so that quitting waits for the file to be saved.
        app.state::<Jobs>().0.lock().unwrap().remove(&id);
        let _ = app.emit("download", update);
    });
    Ok(())
}

/// Records until the stream ends or `finish_recording` is called, and returns
/// the finished file.
fn record(app: &AppHandle, request: &Request, temp: &Path) -> Result<PathBuf, String> {
    let id = request.id;
    let q = request.quality;
    let is_video = matches!(request.format.as_str(), "mp4" | "mkv" | "webm");
    let pick = if is_video {
        format!("b[height<={q}]/bv[height<={q}]+ba/b/bv+ba")
    } else {
        "ba/wb/b".into()
    };
    let found = ytdlp()
        .args(["--no-playlist", "-f", &pick, "--print", "title", "--print", "urls", "--", &request.url])
        .output()
        .map_err(spawn_error)?;
    if !found.status.success() {
        return Err(readable_error(&String::from_utf8_lossy(&found.stderr)));
    }
    let text = String::from_utf8_lossy(&found.stdout).into_owned();
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let title = lines.next().unwrap_or("Live stream").to_string();
    let _ = app.emit("download", Update::Title { id, title: title.clone() });

    let out = temp.join("out");
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    // Matroska stays readable even if the recording is cut off.
    let raw = temp.join("live.mkv");
    let mut cmd = command("ffmpeg");
    cmd.args(["-hide_banner", "-v", "error", "-y", "-progress", "pipe:1", "-nostats"]);
    for url in lines {
        cmd.args(["-i", url]);
    }
    if !is_video {
        cmd.arg("-vn");
    }
    cmd.args(["-c", "copy"]).arg(&raw);
    let mut child = {
        let jobs = app.state::<Jobs>();
        let mut map = jobs.0.lock().unwrap();
        let job = map.get_mut(&id).filter(|j| !j.stopped).ok_or("Cancelled")?;
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Couldn't start ffmpeg: {e}"))?;
        job.pid = Some(child.id());
        job.recorder = child.stdin.take();
        child
    };
    let stderr = child.stderr.take().unwrap();
    let errors = thread::spawn(move || {
        let mut last = String::new();
        each_line(stderr, |l| last = l.to_string());
        last
    });
    let mut bytes = 0.0;
    each_line(child.stdout.take().unwrap(), |line| {
        if let Some(size) = line.strip_prefix("total_size=") {
            bytes = size.parse().unwrap_or(bytes);
        } else if let Some(us) = line.strip_prefix("out_time_us=").and_then(|t| t.parse::<f64>().ok()) {
            let _ = app.emit("download", Update::Recording { id, seconds: us / 1e6, bytes });
        }
    });
    let _ = child.wait();
    let last_error = errors.join().unwrap_or_default();
    {
        let jobs = app.state::<Jobs>();
        let mut map = jobs.0.lock().unwrap();
        let job = map.get_mut(&id).filter(|j| !j.stopped).ok_or("Cancelled")?;
        job.pid = None;
        job.recorder = None;
    }
    if !fs::metadata(&raw).is_ok_and(|m| m.len() > 10_000) {
        return Err(if last_error.is_empty() { "Nothing could be recorded.".into() } else { last_error });
    }

    let _ = app.emit("download", Update::Processing { id });
    // Streams are already in a form MP4 and MKV can hold. WebM can't, so use MKV.
    let format = if request.format == "webm" { "mkv" } else { &request.format };
    let file = out.join(format!("{}.{format}", media::safe_name(&title)));
    let codec = if is_video { strings(&["-c", "copy"]) } else { encoder(format, q)? };
    let done = command("ffmpeg")
        .args(["-v", "error", "-nostdin", "-y", "-i"])
        .arg(&raw)
        .args(codec)
        .args(["-metadata", &format!("title={title}")])
        .arg(&file)
        .output()
        .map_err(|e| e.to_string())?;
    if !done.status.success() {
        return Err(String::from_utf8_lossy(&done.stderr).lines().last().unwrap_or("Couldn't finish the recording.").into());
    }
    Ok(file)
}

/// Ends a recording and keeps what was recorded.
pub fn finish_recording(app: &AppHandle, id: u64) {
    if let Some(recorder) = app.state::<Jobs>().0.lock().unwrap().get_mut(&id).and_then(|j| j.recorder.as_mut()) {
        let _ = recorder.write_all(b"q").and_then(|_| recorder.flush());
    }
}

/// Moves finished files to the save folder without replacing anything there,
/// and returns where the main one ended up. Chapters get a folder of their own.
fn deliver(out: &Path, main: &Path, folder: &Path, split: bool) -> io::Result<PathBuf> {
    let files: Vec<String> = fs::read_dir(out)?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .collect();
    let missing = || io::Error::new(io::ErrorKind::NotFound, "yt-dlp left no file behind");
    let main_name = main.file_name().and_then(|n| n.to_str()).ok_or_else(missing)?;
    let stem = main.file_stem().and_then(|n| n.to_str()).ok_or_else(missing)?;
    if !files.iter().any(|f| f == main_name) {
        return Err(missing());
    }

    let own_folder = split && files.len() > 1;
    let mut n = 1;
    loop {
        // "Name (2)" and so on, applied to every file of this download so that
        // subtitles keep matching their video.
        let suffix = if n > 1 { format!(" ({n})") } else { String::new() };
        let target = if own_folder {
            folder.join(format!("{}{suffix}", stem.trim_end_matches(['.', ' '])))
        } else {
            folder.to_path_buf()
        };
        let renamed = |name: &str| {
            let name = match name.strip_prefix(stem) {
                Some(rest) if !own_folder => format!("{stem}{suffix}{rest}"),
                _ => name.to_string(),
            };
            // yt-dlp's own ending for these doesn't open in anything.
            name.strip_suffix(".description").map(|n| format!("{n}.txt")).unwrap_or(name)
        };
        let taken = if own_folder {
            target.exists()
        } else {
            files.iter().any(|f| target.join(renamed(f)).exists())
        };
        if !taken {
            fs::create_dir_all(&target)?;
            for f in &files {
                move_file(&out.join(f), &target.join(renamed(f)))?;
            }
            return Ok(target.join(renamed(main_name)));
        }
        n += 1;
    }
}

fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    // Renaming only works within one drive.
    if fs::rename(from, to).is_err() {
        if let Err(e) = fs::copy(from, to) {
            let _ = fs::remove_file(to);
            return Err(e);
        }
        fs::remove_file(from)?;
    }
    Ok(())
}

/// Windows can hold files open for a moment after their process is killed.
fn remove(dir: &Path) {
    for _ in 0..10 {
        if !dir.exists() || fs::remove_dir_all(dir).is_ok() {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// Kills yt-dlp and everything it started (its own worker process, ffmpeg).
pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    let _ = command("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .output();
    #[cfg(not(windows))]
    let _ = command("kill").arg(pid.to_string()).output();
}

/// Stops a download, or throws away the leftovers of one that isn't running.
pub fn stop(app: &AppHandle, id: u64, keep: bool) -> Result<(), String> {
    if let Some(job) = app.state::<Jobs>().0.lock().unwrap().get_mut(&id) {
        job.stopped = true;
        job.keep = keep;
        if let Some(pid) = job.pid {
            kill_tree(pid);
        }
        return Ok(());
    }
    media::cancel(app, id); // it may be evening out the volume
    if !keep {
        remove(&jobs_dir(app)?.join(id.to_string()));
    }
    Ok(())
}

/// Deletes leftovers of every download except those the interface still lists.
pub fn clean(app: &AppHandle, keep: &[u64]) -> Result<(), String> {
    let Ok(dirs) = fs::read_dir(jobs_dir(app)?) else {
        return Ok(());
    };
    for dir in dirs.flatten() {
        let id: Option<u64> = dir.file_name().to_str().and_then(|n| n.parse().ok());
        let running = |id| app.state::<Jobs>().0.lock().unwrap().contains_key(&id);
        if !id.is_some_and(|id| keep.contains(&id) || running(id)) {
            remove(&dir.path());
        }
    }
    Ok(())
}

/// Stops running downloads on quit, keeping what they have so far.
pub fn stop_all(app: &AppHandle) {
    let jobs = app.state::<Jobs>();
    let mut patience = 3;
    for job in jobs.0.lock().unwrap().values_mut() {
        // Recordings can't be resumed, so finish and save them instead.
        if let Some(recorder) = &mut job.recorder {
            let _ = recorder.write_all(b"q").and_then(|_| recorder.flush());
            patience = 20;
            continue;
        }
        job.stopped = true;
        job.keep = true;
        if let Some(pid) = job.pid {
            kill_tree(pid);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(patience);
    while !jobs.0.lock().unwrap().is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_falls_back_to_the_estimate() {
        match parse_progress(1, "PROG|none|50|NA|200|1000.5|NA") {
            Some(Update::Progress { stream, percent, eta, .. }) => {
                assert_eq!((stream, percent, eta), ("audio", Some(25.0), None));
            }
            _ => panic!(),
        }
        assert!(parse_progress(1, "something else").is_none());
    }

    #[test]
    fn delivering_never_replaces_files() {
        let root = std::env::temp_dir().join(format!("clipsox-test-{}", std::process::id()));
        let (out, folder) = (root.join("out"), root.join("saved"));
        fs::create_dir_all(&folder).unwrap();
        let fill = |names: &[&str]| {
            fs::create_dir_all(&out).unwrap();
            names.iter().for_each(|n| fs::write(out.join(n), n).unwrap());
        };

        for expected in ["v.mp4", "v (2).mp4"] {
            fill(&["v.mp4", "v.en.srt"]);
            let path = deliver(&out, &out.join("v.mp4"), &folder, false).unwrap();
            assert_eq!(path, folder.join(expected));
        }
        assert!(folder.join("v (2).en.srt").exists());

        for expected in ["v", "v (2)"] {
            fill(&["v.mp4", "001 Intro.mp4"]);
            deliver(&out, &out.join("v.mp4"), &folder, true).unwrap();
            assert!(folder.join(expected).join("001 Intro.mp4").exists());
        }
        fs::remove_dir_all(root).unwrap();
    }
}

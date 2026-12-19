//! Sound behind the multitrack editor. Everything it uses is kept as a 48 kHz
//! stereo WAV named by number, so edits never touch the original files.

use crate::{
    media::{encoder, ffmpeg, info, safe_name, strings},
    ytdlp::command,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    f64::consts::FRAC_PI_2,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const RATE: u32 = 48000;
const BYTES_PER_SECOND: f64 = RATE as f64 * 4.0;

#[derive(Serialize)]
pub struct Sound {
    id: u64,
    duration: f64,
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("studio");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Based on the time, so numbers from a project made elsewhere won't clash.
fn new_id() -> u64 {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    LAST.fetch_max(now, Ordering::SeqCst);
    LAST.fetch_add(1, Ordering::SeqCst)
}

/// The samples inside a WAV file.
fn samples(wav: &[u8]) -> Option<&[u8]> {
    let mut p = 12;
    while p + 8 <= wav.len() {
        let size = u32::from_le_bytes(wav[p + 4..p + 8].try_into().ok()?) as usize;
        let start = p + 8;
        if &wav[p..p + 4] == b"data" {
            return Some(&wav[start..(start + size).min(wav.len())]);
        }
        p = start + size + (size & 1);
    }
    None
}

fn wav(data: &[u8]) -> Vec<u8> {
    let mut w = Vec::with_capacity(44 + data.len());
    let mut add = |b: &[u8]| w.extend_from_slice(b);
    add(b"RIFF");
    add(&(36 + data.len() as u32).to_le_bytes());
    add(b"WAVEfmt \x10\x00\x00\x00\x01\x00\x02\x00");
    add(&RATE.to_le_bytes());
    add(&(RATE * 4).to_le_bytes());
    add(b"\x04\x00\x10\x00data");
    add(&(data.len() as u32).to_le_bytes());
    add(data);
    w
}

/// Runs ffmpeg with `input` options before the file, and keeps the result as a new sound.
fn render(app: &AppHandle, source: &Path, input: &[String], filter: Option<&str>) -> Result<Sound, String> {
    let dir = dir(app)?;
    let id = new_id();
    let path = dir.join(format!("{id}.wav"));
    let mut cmd = command("ffmpeg");
    cmd.args(["-v", "error", "-nostdin", "-y"]).args(input).arg("-i").arg(source).arg("-vn");
    if let Some(f) = filter {
        cmd.args(["-af", f]);
    }
    let out = cmd
        .args(["-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le"])
        .arg(&path)
        .output()
        .map_err(|e| format!("Couldn't start ffmpeg: {e}"))?;
    let duration = fs::metadata(&path).map_or(0.0, |m| m.len().saturating_sub(44) as f64 / BYTES_PER_SECOND);
    if !out.status.success() || duration < 0.005 {
        let _ = fs::remove_file(&path);
        let errors = String::from_utf8_lossy(&out.stderr);
        let reason = errors.lines().last().unwrap_or("there's no sound in it").to_string();
        return Err(format!("That didn't work: {reason}"));
    }
    Ok(Sound { id, duration })
}

pub fn import(app: &AppHandle, path: &Path) -> Result<Sound, String> {
    // The editor holds its sounds in memory, about 23 MB a minute.
    if info(path)?.duration > 30.0 * 60.0 {
        return Err("That's longer than 30 minutes, which is too long for the editor. Cut it in Tools first.".into());
    }
    render(app, path, &[], None)
}

pub fn read(app: &AppHandle, id: u64) -> Result<Vec<u8>, String> {
    let file = fs::read(dir(app)?.join(format!("{id}.wav"))).map_err(|_| "A sound in this project is missing.")?;
    samples(&file).map(<[u8]>::to_vec).ok_or_else(|| "A sound in this project is damaged.".into())
}

/// Keeps a recording: raw 16-bit stereo samples.
pub fn store(app: &AppHandle, data: &[u8]) -> Result<Sound, String> {
    if data.len() < 1000 {
        return Err("Nothing was recorded.".into());
    }
    let id = new_id();
    fs::write(dir(app)?.join(format!("{id}.wav")), wav(data)).map_err(|e| e.to_string())?;
    Ok(Sound { id, duration: data.len() as f64 / BYTES_PER_SECOND })
}

fn effect_filter(effect: &str, amount: f64) -> Result<String, String> {
    let a = amount;
    Ok(match effect {
        "pitch" => format!("rubberband=pitch={}", 2f64.powf(a.clamp(-24.0, 24.0) / 12.0)),
        "speed" => format!("atempo={}", (a / 100.0).clamp(0.5, 4.0)),
        "reverse" => "areverse".into(),
        "noise" => format!("afftdn=nr={}:nf=-35:tn=1", a.clamp(1.0, 60.0)),
        "echo" => format!("aecho=0.8:0.7:{}:0.45", a.clamp(20.0, 2000.0)),
        "reverb" => {
            let d = a.clamp(1.0, 100.0) / 100.0;
            format!("aecho=0.8:0.85:37|53|79|113|167:{}|{}|{}|{}|{}", 0.5 * d, 0.45 * d, 0.4 * d, 0.3 * d, 0.2 * d)
        }
        "bass" => format!("bass=g={}", a.clamp(-20.0, 20.0)),
        "treble" => format!("treble=g={}", a.clamp(-20.0, 20.0)),
        "compressor" => format!("acompressor=threshold=-20dB:ratio={}:attack=10:release=150:makeup=2", a.clamp(1.0, 20.0)),
        "silence" => format!("silenceremove=stop_periods=-1:stop_duration=0.5:stop_threshold={}dB", a.clamp(-80.0, -10.0)),
        other => return Err(format!("Unknown effect: {other}")),
    })
}

/// Applies an effect to part of a sound, giving a new one.
pub fn effect(app: &AppHandle, id: u64, offset: f64, duration: f64, effect: &str, amount: f64) -> Result<Sound, String> {
    let source = dir(app)?.join(format!("{id}.wav"));
    let input = strings(&["-ss", &offset.to_string(), "-t", &duration.to_string()]);
    render(app, &source, &input, Some(&effect_filter(effect, amount)?))
}

// ---- Saving the mix ----

#[derive(Deserialize)]
pub struct Track {
    gain: f64,
    /// -1 is left, 1 is right.
    pan: f64,
    clips: Vec<Clip>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Clip {
    sound: u64,
    start: f64,
    offset: f64,
    duration: f64,
    gain: f64,
    fade_in: f64,
    fade_out: f64,
}

/// The same balance Web Audio's StereoPannerNode gives, so the file matches playback.
fn pan_filter(pan: f64) -> String {
    let p = pan.clamp(-1.0, 1.0);
    if p <= 0.0 {
        let x = (p + 1.0) * FRAC_PI_2;
        format!("pan=stereo|c0=c0+{:.6}*c1|c1={:.6}*c1", x.cos(), x.sin())
    } else {
        let x = p * FRAC_PI_2;
        format!("pan=stereo|c0={:.6}*c0|c1={:.6}*c0+c1", x.cos(), x.sin())
    }
}

/// ffmpeg's inputs, its filter graph and the length of the mix.
fn mix_graph(tracks: &[Track]) -> (Vec<String>, String, f64) {
    let (mut inputs, mut graph, mut mixed) = (vec![], String::new(), String::new());
    let (mut n, mut length) = (0, 0f64);
    for track in tracks {
        for c in track.clips.iter().filter(|c| c.duration > 0.0) {
            inputs.extend(strings(&[
                "-ss", &format!("{:.6}", c.offset), "-t", &format!("{:.6}", c.duration), "-i", &format!("{}.wav", c.sound),
            ]));
            graph += &format!("[{n}]");
            if c.fade_in > 0.0 {
                graph += &format!("afade=t=in:d={:.6},", c.fade_in);
            }
            if c.fade_out > 0.0 {
                graph += &format!("afade=t=out:st={:.6}:d={:.6},", (c.duration - c.fade_out).max(0.0), c.fade_out);
            }
            let samples = (c.start.max(0.0) * RATE as f64).round() as u64;
            graph += &format!(
                "aformat=sample_fmts=fltp,volume={:.6},{},adelay={samples}S:all=1[c{n}];\n",
                c.gain * track.gain,
                pan_filter(track.pan)
            );
            mixed += &format!("[c{n}]");
            length = length.max(c.start + c.duration);
            n += 1;
        }
    }
    graph += &format!("{mixed}amix=inputs={n}:duration=longest:normalize=0[out]");
    (inputs, graph, length)
}

pub fn mix(app: &AppHandle, task: u64, tracks: &[Track], format: &str, quality: u32, out: &Path) -> Result<PathBuf, String> {
    let dir = dir(app)?;
    let (mut args, graph, length) = mix_graph(tracks);
    if args.is_empty() {
        return Err("There's nothing to save yet.".into());
    }
    // From a file, because a big project's graph is too long for a command line.
    let script = dir.join(format!("mix-{task}.txt"));
    fs::write(&script, graph).map_err(|e| e.to_string())?;
    let temp = out.with_extension(format!("part.{format}"));
    args.extend(strings(&["-/filter_complex", &script.to_string_lossy(), "-map", "[out]", "-ar", "48000"]));
    args.extend(encoder(format, quality)?);
    args.push(temp.to_string_lossy().into_owned());
    let done = ffmpeg(app, task, &args, &dir, length, (0.0, 1.0))
        .and_then(|_| fs::rename(&temp, out).map_err(|e| e.to_string()));
    let _ = fs::remove_file(script);
    if let Err(e) = done {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    Ok(out.to_path_buf())
}

// ---- Projects ----

/// Every sound number a project mentions.
fn sounds_in(project: &Value) -> Vec<u64> {
    project["sounds"].as_array().into_iter().flatten().filter_map(|s| s["id"].as_u64()).collect()
}

fn sounds_folder(project: &Path) -> PathBuf {
    let stem = project.file_stem().unwrap_or_default().to_string_lossy();
    project.with_file_name(format!("{} sounds", safe_name(&stem)))
}

/// Writes a project file, with its sounds in a folder beside it.
pub fn save_project(app: &AppHandle, path: &Path, project: &Value) -> Result<(), String> {
    let (from, to) = (dir(app)?, sounds_folder(path));
    fs::create_dir_all(&to).map_err(|e| e.to_string())?;
    for id in sounds_in(project) {
        let name = format!("{id}.wav");
        if !to.join(&name).exists() {
            fs::copy(from.join(&name), to.join(&name)).map_err(|e| format!("Couldn't save a sound: {e}"))?;
        }
    }
    let text = serde_json::to_string_pretty(project).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

pub fn open_project(app: &AppHandle, path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let project: Value = serde_json::from_str(&text).map_err(|_| "That isn't a Clipsox project.")?;
    let (from, to) = (sounds_folder(path), dir(app)?);
    for id in sounds_in(&project) {
        let name = format!("{id}.wav");
        if !to.join(&name).exists() {
            fs::copy(from.join(&name), to.join(&name)).map_err(|_| {
                format!("The folder “{}” has to stay next to the project file.", from.file_name().unwrap_or_default().to_string_lossy())
            })?;
        }
    }
    Ok(project)
}

/// Deletes sounds the open project no longer uses. Only run at startup, since
/// undo can bring sounds back until then.
pub fn clean(app: &AppHandle, keep: &[u64]) -> Result<(), String> {
    for entry in fs::read_dir(dir(app)?).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let id = path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse::<u64>().ok());
        if !id.is_some_and(|id| keep.contains(&id)) {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_files_round_trip() {
        let data = [1u8, 2, 3, 4, 5, 6, 7, 8];
        assert_eq!(samples(&wav(&data)), Some(&data[..]));
        assert_eq!(wav(&data).len(), 52);
    }

    #[test]
    fn mix_places_every_clip() {
        let track = |pan, start| Track {
            gain: 0.5,
            pan,
            clips: vec![Clip { sound: 7, start, offset: 1.0, duration: 2.0, gain: 2.0, fade_in: 0.5, fade_out: 0.0 }],
        };
        let (inputs, graph, length) = mix_graph(&[track(0.0, 0.0), track(-1.0, 3.0)]);
        assert_eq!(inputs.iter().filter(|a| *a == "7.wav").count(), 2);
        assert!(graph.contains("volume=1.000000"));
        assert!(graph.contains("adelay=144000S:all=1[c1]"));
        assert!(graph.ends_with("[c0][c1]amix=inputs=2:duration=longest:normalize=0[out]"));
        assert_eq!(length, 5.0);
    }

    #[test]
    fn panning_fully_left_silences_the_right() {
        assert_eq!(pan_filter(-1.0), "pan=stereo|c0=c0+1.000000*c1|c1=0.000000*c1");
        assert_eq!(pan_filter(0.0), "pan=stereo|c0=c0+0.000000*c1|c1=1.000000*c1");
    }
}

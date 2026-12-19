#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod jobs;
mod media;
mod studio;
mod ytdlp;

use files::{Tags, Words};
use media::{Convert, Gif, JoinItem, Joined, MediaInfo, Wave};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use studio::{Sound, Track};
use tauri::{
    ipc::{InvokeBody, Response},
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, RunEvent, Theme, Url, WebviewWindow,
    WindowEvent,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;
use ytdlp::{Filters, Found, Item, Request};

#[derive(Default)]
struct Window {
    /// Closing hides the window instead of quitting.
    to_tray: AtomicBool,
    /// Size, position and whether it was maximized, from before the mini player.
    before_mini: Mutex<Option<(PhysicalSize<u32>, PhysicalPosition<i32>, bool)>>,
}

// ---- Downloading ----

#[derive(Serialize)]
struct Tools {
    ytdlp: Option<String>,
    ffmpeg: bool,
}

#[tauri::command(async)]
fn check_tools() -> Tools {
    let ytdlp = ytdlp::command("yt-dlp")
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let ffmpeg = ytdlp::command("ffmpeg")
        .arg("-version")
        .output()
        .is_ok_and(|o| o.status.success());
    Tools { ytdlp, ffmpeg }
}

/// Has yt-dlp replace itself with the latest official release.
#[tauri::command(async)]
fn update_ytdlp() -> Result<(), String> {
    let out = ytdlp::ytdlp().arg("-U").output().map_err(ytdlp::spawn_error)?;
    if out.status.success() {
        Ok(())
    } else {
        Err(ytdlp::readable_error(&String::from_utf8_lossy(&out.stderr)))
    }
}

#[tauri::command(async)]
fn find(url: String, playlist: bool, limit: Option<usize>) -> Result<Found, String> {
    ytdlp::find(&url, playlist, limit)
}

#[tauri::command(async)]
fn search(query: String, count: usize, filters: Filters) -> Result<Vec<Item>, String> {
    ytdlp::search(&query, count, &filters)
}

#[tauri::command(async)]
fn start_download(app: AppHandle, request: Request) -> Result<(), String> {
    jobs::start(app, request)
}

#[tauri::command(async)]
fn stop_download(app: AppHandle, id: u64, keep: bool) -> Result<(), String> {
    jobs::stop(&app, id, keep)
}

#[tauri::command(async)]
fn finish_recording(app: AppHandle, id: u64) {
    jobs::finish_recording(&app, id);
}

#[tauri::command(async)]
fn clean_leftovers(app: AppHandle, keep: Vec<u64>) -> Result<(), String> {
    jobs::clean(&app, &keep)
}

// ---- Files ----

#[tauri::command]
fn default_folder(app: AppHandle) -> Result<PathBuf, String> {
    app.path().download_dir().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn pick_folder(app: AppHandle, current: PathBuf) -> Option<PathBuf> {
    app.dialog()
        .file()
        .set_directory(current)
        .blocking_pick_folder()
        .and_then(|f| f.into_path().ok())
}

/// `kind` is "audio", "media" or "project".
#[tauri::command(async)]
fn pick_files(app: AppHandle, kind: String) -> Vec<PathBuf> {
    let media = [&media::AUDIO[..], &media::VIDEO[..]].concat();
    let dialog = app.dialog().file();
    let picked = if kind == "project" {
        dialog.add_filter("Clipsox project", &["clipsox"]).blocking_pick_file().map(|f| vec![f])
    } else {
        // Video is allowed for "audio" too, since its sound can be used.
        let name = if kind == "audio" { "Audio, or video with sound" } else { "Video, audio and GIFs" };
        dialog.add_filter(name, &media).blocking_pick_files()
    };
    picked.into_iter().flatten().filter_map(|f| f.into_path().ok()).collect()
}

#[tauri::command(async)]
fn pick_save(app: AppHandle, folder: PathBuf, name: String, ext: String) -> Option<PathBuf> {
    let path = app
        .dialog()
        .file()
        .set_directory(folder)
        .set_file_name(format!("{}.{ext}", media::safe_name(&name)))
        .add_filter(ext.to_uppercase(), &[&ext])
        .blocking_save_file()?
        .into_path()
        .ok()?;
    let right = path.extension().is_some_and(|e| e.eq_ignore_ascii_case(&ext));
    Some(if right { path } else { PathBuf::from(format!("{}.{ext}", path.display())) })
}

const GONE: &str = "That file has been moved or deleted.";

#[tauri::command]
fn reveal(app: AppHandle, path: PathBuf) -> Result<(), String> {
    if !path.exists() {
        return Err(GONE.into());
    }
    app.opener().reveal_item_in_dir(path).map_err(|e| e.to_string())
}

/// Opens a video or audio file in whatever Windows uses for it.
#[tauri::command]
fn open_media(app: AppHandle, path: PathBuf) -> Result<(), String> {
    if !path.exists() || media::kind(&path).is_none() {
        return Err(GONE.into());
    }
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

/// Lets the interface play one file, and says which file to open for it.
/// Nothing is readable until it's been through here.
#[tauri::command(async)]
fn allow_media(app: AppHandle, path: PathBuf) -> Result<PathBuf, String> {
    if !path.exists() || media::kind(&path).is_none() {
        return Err(GONE.into());
    }
    let file = media::playable(&app, &path)?;
    app.asset_protocol_scope().allow_file(&file).map_err(|e| e.to_string())?;
    Ok(file)
}

#[tauri::command(async)]
fn copy_file(from: PathBuf, to: PathBuf) -> Result<(), String> {
    std::fs::copy(from, to).map(drop).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn media_infos(paths: Vec<PathBuf>) -> Vec<MediaInfo> {
    media::infos(paths)
}

#[tauri::command(async)]
fn scan_media(folders: Vec<PathBuf>) -> Vec<MediaInfo> {
    media::scan(folders)
}

#[tauri::command(async)]
fn media_thumb(app: AppHandle, path: PathBuf) -> Result<PathBuf, String> {
    let thumb = media::thumbnail(&app, &path)?;
    app.asset_protocol_scope().allow_file(&thumb).map_err(|e| e.to_string())?;
    Ok(thumb)
}

#[tauri::command(async)]
fn waveform(path: PathBuf, buckets: usize) -> Result<Wave, String> {
    media::waveform(&path, buckets)
}

#[derive(Serialize)]
struct Deleted {
    gone: Vec<PathBuf>,
    error: Option<String>,
}

/// Only ever to the Recycle Bin, so it can be undone there.
#[tauri::command(async)]
fn delete_media(paths: Vec<PathBuf>) -> Deleted {
    let (gone, error) = files::recycle(&paths);
    Deleted { gone, error }
}

#[tauri::command(async)]
fn rename_media(path: PathBuf, name: String) -> Result<PathBuf, String> {
    files::rename(&path, &name)
}

#[tauri::command(async)]
fn read_tags(path: PathBuf) -> Result<Tags, String> {
    files::tags(&path)
}

#[tauri::command(async)]
fn write_tags(path: PathBuf, tags: Tags) -> Result<(), String> {
    files::set_tags(&path, tags)
}

#[tauri::command(async)]
fn media_words(path: PathBuf) -> Result<Words, String> {
    files::words(&path)
}

#[tauri::command(async)]
fn save_frame(path: PathBuf, time: f64) -> Result<PathBuf, String> {
    files::frame(&path, time)
}

/// Asks where to put a backup and writes it. False if the user backed out.
#[tauri::command(async)]
fn export_backup(app: AppHandle, data: String) -> Result<bool, String> {
    let picked = app.dialog().file().set_file_name("Clipsox backup.json").add_filter("Clipsox backup", &["json"]).blocking_save_file();
    let Some(path) = picked.and_then(|f| f.into_path().ok()) else { return Ok(false) };
    std::fs::write(path, data).map(|_| true).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn import_backup(app: AppHandle) -> Result<Option<String>, String> {
    let picked = app.dialog().file().add_filter("Clipsox backup", &["json"]).blocking_pick_file();
    let Some(path) = picked.and_then(|f| f.into_path().ok()) else { return Ok(None) };
    std::fs::read_to_string(path).map(Some).map_err(|_| "That file couldn't be read.".into())
}

// ---- Tools ----

#[tauri::command(async)]
fn convert(app: AppHandle, task: u64, options: Convert) -> Result<PathBuf, String> {
    media::task(&app, task, || media::convert(&app, task, &options))
}

#[tauri::command(async)]
fn compress(app: AppHandle, task: u64, path: PathBuf, folder: PathBuf, mb: f64) -> Result<PathBuf, String> {
    media::task(&app, task, || media::compress(&app, task, &path, &folder, mb))
}

#[tauri::command(async)]
fn make_gif(app: AppHandle, task: u64, options: Gif) -> Result<PathBuf, String> {
    media::task(&app, task, || media::gif(&app, task, &options))
}

#[tauri::command(async)]
fn join(app: AppHandle, task: u64, items: Vec<JoinItem>, kbps: u32) -> Result<Joined, String> {
    media::task(&app, task, || media::join(&app, task, &items, kbps))
}

#[tauri::command(async)]
fn cancel_task(app: AppHandle, task: u64) {
    media::cancel(&app, task);
}

#[tauri::command(async)]
fn add_lyrics(path: PathBuf, plain: String, timed: String) -> Result<(), String> {
    media::add_lyrics(&path, &plain, &timed)
}

// ---- Editor ----

#[tauri::command(async)]
fn studio_import(app: AppHandle, path: PathBuf) -> Result<Sound, String> {
    studio::import(&app, &path)
}

#[tauri::command(async)]
fn studio_read(app: AppHandle, id: u64) -> Result<Response, String> {
    studio::read(&app, id).map(Response::new)
}

/// Takes the samples as the raw request body, since JSON would be far slower.
#[tauri::command(async)]
fn studio_store(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<Sound, String> {
    match request.body() {
        InvokeBody::Raw(data) => studio::store(&app, data),
        _ => Err("Expected sound data.".into()),
    }
}

#[tauri::command(async)]
fn studio_effect(
    app: AppHandle,
    id: u64,
    offset: f64,
    duration: f64,
    effect: String,
    amount: f64,
) -> Result<Sound, String> {
    studio::effect(&app, id, offset, duration, &effect, amount)
}

#[tauri::command(async)]
fn studio_mix(
    app: AppHandle,
    task: u64,
    tracks: Vec<Track>,
    format: String,
    quality: u32,
    path: PathBuf,
) -> Result<PathBuf, String> {
    media::task(&app, task, || studio::mix(&app, task, &tracks, &format, quality, &path))
}

#[tauri::command(async)]
fn studio_save(app: AppHandle, path: PathBuf, project: Value) -> Result<(), String> {
    studio::save_project(&app, &path, &project)
}

#[tauri::command(async)]
fn studio_open(app: AppHandle, path: PathBuf) -> Result<Value, String> {
    studio::open_project(&app, &path)
}

#[tauri::command(async)]
fn studio_clean(app: AppHandle, keep: Vec<u64>) -> Result<(), String> {
    studio::clean(&app, &keep)
}

// ---- Links from outside ----

/// The copied text, but only if it's a YouTube link. Nothing else is passed on.
#[tauri::command(async)]
fn copied_link(app: AppHandle) -> Option<String> {
    let text = app.clipboard().read_text().ok()?;
    let text = text.trim();
    let host = Url::parse(text).ok()?.host_str()?.to_string();
    let youtube = host == "youtu.be" || host == "youtube.com" || host.ends_with(".youtube.com");
    youtube.then(|| text.to_string())
}

/// The video link inside clipsox://open?url=… Any website can send these, so
/// they only ever fill in the search box; downloading still takes a click.
fn linked_video(link: &Url) -> Option<String> {
    if link.scheme() != "clipsox" {
        return None;
    }
    let (_, url) = link.query_pairs().find(|(k, _)| k == "url")?;
    ytdlp::check_url(&url).ok()?;
    Some(url.into_owned())
}

/// The link Clipsox was started with, if any.
#[tauri::command]
fn startup_link(app: AppHandle) -> Option<String> {
    app.deep_link().get_current().ok()??.iter().find_map(linked_video)
}

#[tauri::command]
fn show_extension(app: AppHandle) -> Result<(), String> {
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?.join("extension");
    app.opener().reveal_item_in_dir(dir.join("manifest.json")).map_err(|e| e.to_string())
}

// ---- The app itself ----

#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

/// Matches the title bar to the theme. Anything but light or dark follows Windows.
#[tauri::command]
fn set_theme(window: WebviewWindow, theme: String) -> Result<(), String> {
    let theme = match theme.as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    window.set_theme(theme).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_to_tray(app: AppHandle, on: bool) {
    app.state::<Window>().to_tray.store(on, Ordering::Relaxed);
}

/// Shrinks the window to a small player that stays on top, and back again.
#[tauri::command]
fn set_mini(window: WebviewWindow, on: bool, video: bool) -> tauri::Result<()> {
    let state = window.state::<Window>();
    let mut before = state.before_mini.lock().unwrap();
    if on && before.is_none() {
        *before = Some((window.inner_size()?, window.outer_position()?, window.is_maximized()?));
        window.unmaximize()?;
        window.set_size(LogicalSize::new(440.0, if video { 310.0 } else { 200.0 }))?;
        window.set_always_on_top(true)?;
    } else if !on {
        if let Some((size, position, maximized)) = before.take() {
            window.set_always_on_top(false)?;
            window.set_size(size)?;
            window.set_position(position)?;
            if maximized {
                window.maximize()?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn set_fullscreen(window: WebviewWindow, on: bool) -> tauri::Result<()> {
    window.set_fullscreen(on)
}

/// Where updates come from and the key they're signed with. Both are given when
/// the app is built (see the README), so a plain build has no updates.
const UPDATE_URL: Option<&str> = option_env!("CLIPSOX_UPDATE_URL");
const UPDATE_KEY: Option<&str> = option_env!("CLIPSOX_UPDATE_KEY");

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateState {
    version: String,
    /// Whether this build knows where to look for updates.
    ready: bool,
    available: Option<String>,
}

async fn newer(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let (Some(url), Some(key)) = (UPDATE_URL, UPDATE_KEY) else { return Ok(None) };
    let url = Url::parse(url).map_err(|e| e.to_string())?;
    app.updater_builder()
        .pubkey(key)
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<UpdateState, String> {
    Ok(UpdateState {
        version: app.package_info().version.to_string(),
        ready: UPDATE_URL.is_some() && UPDATE_KEY.is_some(),
        available: newer(&app).await?.map(|u| u.version),
    })
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    let update = newer(&app).await?.ok_or("There's no newer version.")?;
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    app.restart();
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn set_up_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Clipsox", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let mut tray = TrayIconBuilder::new()
        .tooltip("Clipsox")
        .menu(&Menu::with_items(app, &[&open, &quit])?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show(app),
            _ => app.exit(0),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // Two copies would share, and fight over, the same unfinished files.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(jobs::Jobs::default())
        .manage(media::Tasks::default())
        .manage(Window::default())
        .setup(|app| {
            set_up_tray(app.handle())?;
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().iter().find_map(linked_video) {
                    show(&handle);
                    let _ = handle.emit("open-link", url);
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<Window>().to_tray.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            check_tools,
            update_ytdlp,
            find,
            search,
            start_download,
            stop_download,
            finish_recording,
            clean_leftovers,
            default_folder,
            pick_folder,
            pick_files,
            pick_save,
            reveal,
            open_media,
            allow_media,
            copy_file,
            media_infos,
            scan_media,
            media_thumb,
            waveform,
            delete_media,
            rename_media,
            read_tags,
            write_tags,
            media_words,
            save_frame,
            export_backup,
            import_backup,
            convert,
            compress,
            make_gif,
            join,
            cancel_task,
            add_lyrics,
            studio_import,
            studio_read,
            studio_store,
            studio_effect,
            studio_mix,
            studio_save,
            studio_open,
            studio_clean,
            copied_link,
            startup_link,
            show_extension,
            notify,
            set_theme,
            set_to_tray,
            set_mini,
            set_fullscreen,
            check_update,
            install_update
        ])
        .build(tauri::generate_context!())
        .expect("failed to start Clipsox")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                media::stop_all(app);
                jobs::stop_all(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn only_web_links_come_in_from_outside() {
        let open = |s: &str| linked_video(&Url::parse(s).unwrap());
        let video = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
        assert_eq!(open(&format!("clipsox://open?url={}", video.replace('&', "%26"))).as_deref(), Some(video));
        assert_eq!(open("clipsox://open?url=file:///C:/x"), None);
        assert_eq!(open("clipsox://open?url=--exec"), None);
        assert_eq!(open("https://x.test/?url=https://a.test"), None);
    }

    #[test]
    fn files_are_recognised_by_their_ending() {
        assert_eq!(media::kind(Path::new("a.MP3")), Some("audio"));
        assert_eq!(media::kind(Path::new("a.exe")), None);
    }
}

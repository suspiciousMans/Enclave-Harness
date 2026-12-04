//! Desktop shell: launches the bundled `enclave-engine` sidecar (the TypeScript core,
//! compiled to one binary) on a random localhost port with a random token, and hands
//! both to the web UI. All agent logic lives in the engine, shared with the CLI.

mod cli_install;

use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

struct Engine {
    port: Mutex<Option<u16>>,
    error: Mutex<Option<String>>,
    token: String,
    child: Mutex<Option<CommandChild>>,
    quitting: std::sync::atomic::AtomicBool,
}

#[tauri::command]
async fn engine_info(state: State<'_, Engine>) -> Result<(u16, String), String> {
    for _ in 0..200 {
        if let Some(p) = *state.port.lock().unwrap() {
            return Ok((p, state.token.clone()));
        }
        if let Some(e) = state.error.lock().unwrap().clone() {
            return Err(e);
        }
        tokio_sleep(Duration::from_millis(100)).await;
    }
    Err("engine did not start within 20 seconds".into())
}

async fn tokio_sleep(d: Duration) {
    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await.ok();
}

/// Template baked in at build time for client builds: ENCLAVE_TEMPLATE=acme cargo tauri build
const BAKED_TEMPLATE: Option<&str> = option_env!("ENCLAVE_TEMPLATE");

fn start_engine(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<Engine>();
    let templates = app
        .path()
        .resource_dir()
        .map(|d| d.join("templates"))
        .map_err(|e| e.to_string())?;
    let home = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));

    let mut args: Vec<String> = vec!["serve".into(), "--port".into(), "0".into()];
    if let Some(t) = BAKED_TEMPLATE {
        args.push("--template".into());
        args.push(t.into());
    }

    let (mut rx, child) = app
        .shell()
        .sidecar("enclave-engine")
        .map_err(|e| e.to_string())?
        .args(args)
        .env("ENCLAVE_ENGINE_TOKEN", &state.token)
        .env("ENCLAVE_TEMPLATES", templates.to_string_lossy().to_string())
        .current_dir(home)
        .spawn()
        .map_err(|e| e.to_string())?;
    *state.child.lock().unwrap() = Some(child);

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut stderr = String::new();
        while let Some(event) = rx.recv().await {
            let st = handle.state::<Engine>();
            match event {
                CommandEvent::Stdout(line) => {
                    let line = String::from_utf8_lossy(&line);
                    if let Some(rest) = line.trim().strip_prefix("ENCLAVE_ENGINE_READY port=") {
                        if let Ok(p) = rest.parse::<u16>() {
                            *st.port.lock().unwrap() = Some(p);
                        }
                    }
                }
                CommandEvent::Stderr(line) => {
                    let l = String::from_utf8_lossy(&line).to_string();
                    eprintln!("[engine] {l}");
                    stderr.push_str(&l);
                }
                CommandEvent::Terminated(t) => {
                    *st.port.lock().unwrap() = None;
                    *st.error.lock().unwrap() = Some(format!("engine exited ({:?}): {}", t.code, stderr.trim()));
                }
                _ => {}
            }
        }
    });
    Ok(())
}

/// Set by release builds that are signed for auto-update (see SIGNING.md). Unsigned builds leave the
/// updater out entirely, so they never check for or install updates.
const UPDATER_ENABLED: Option<&str> = option_env!("ENCLAVE_UPDATER");

#[tauri::command]
fn updater_enabled() -> bool {
    UPDATER_ENABLED.is_some()
}

/// Opens a web link (a release page, a help page) in the person's browser. Only https links.
#[tauri::command]
#[allow(deprecated)]
fn open_link(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://") || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("only https links can be opened".into());
    }
    app.shell().open(url, None).map_err(|e| e.to_string())
}

/// Brings the window to the front; `quick` also starts a new chat with the composer focused.
fn show_main(app: &tauri::AppHandle, quick: bool) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        if quick {
            let _ = w.emit("quick-entry", ());
        }
    }
}

/// Tray icon: the app keeps running there when its window is closed, so scheduled tasks still run.
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open", true, None::<&str>)?;
    let new_chat = MenuItem::with_id(app, "new", "New chat", true, Some("CmdOrCtrl+Shift+Space"))?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &new_chat, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Enclave")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "open" => show_main(app, false),
            "new" => show_main(app, true),
            "quit" => {
                app.state::<Engine>().quitting.store(true, std::sync::atomic::Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                show_main(tray.app_handle(), false);
            }
        });
    // macOS: the plain Enclave mark as a template image, so the menu bar tints it for light and dark.
    // Elsewhere: the app icon (white mark on an ink tile), which reads on light and dark taskbars.
    if cfg!(target_os = "macos") {
        tray = tray.icon_templated(tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?);
    } else if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Voice input records in the web view. macOS asks once (Info.plist explains why) and WebView2 on
/// Windows asks itself; WebKitGTK on Linux has capture off and no prompt, so turn it on and allow
/// microphone-only requests from the app's own page.
#[cfg(target_os = "linux")]
fn enable_microphone(app: &tauri::App) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.with_webview(|wv| {
            use webkit2gtk::glib::prelude::*;
            use webkit2gtk::{PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, UserMediaPermissionRequestExt, WebViewExt};
            let view = wv.inner();
            if let Some(settings) = WebViewExt::settings(&view) {
                settings.set_enable_media_stream(true);
            }
            view.connect_permission_request(|_, req| {
                if let Some(m) = req.downcast_ref::<UserMediaPermissionRequest>() {
                    if m.is_for_audio_device() && !m.is_for_video_device() {
                        req.allow();
                        return true;
                    }
                }
                false
            });
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn enable_microphone(_app: &tauri::App) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            // Ctrl/Cmd+Shift+Space from anywhere: bring the app up with a new chat.
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        show_main(app, true);
                    }
                })
                .build(),
        );
    if UPDATER_ENABLED.is_some() {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    let app = builder
        .manage(Engine {
            port: Mutex::new(None),
            error: Mutex::new(None),
            token: uuid::Uuid::new_v4().to_string(),
            child: Mutex::new(None),
            quitting: std::sync::atomic::AtomicBool::new(false),
        })
        .invoke_handler(tauri::generate_handler![engine_info, updater_enabled, open_link])
        .setup(|app| {
            if let Err(e) = start_engine(app.handle()) {
                *app.state::<Engine>().error.lock().unwrap() = Some(e);
            }
            // Tray and shortcut are conveniences: if the desktop has no tray or the key is taken, carry on.
            if let Err(e) = setup_tray(app) {
                eprintln!("tray unavailable: {e}");
            }
            enable_microphone(app);
            // Put the `enclave` command on the PATH; best effort and off the startup path.
            std::thread::spawn(cli_install::ensure_cli);
            let mods = if cfg!(target_os = "macos") { Modifiers::SUPER | Modifiers::SHIFT } else { Modifiers::CONTROL | Modifiers::SHIFT };
            if let Err(e) = app.global_shortcut().register(Shortcut::new(Some(mods), Code::Space)) {
                eprintln!("quick-open shortcut unavailable: {e}");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Enclave");

    app.run(|handle, event| {
        // Closing the window hides it to the tray; Quit in the tray menu ends the app.
        if let RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { api, .. }, .. } = &event {
            let st = handle.state::<Engine>();
            if label == "main" && !st.quitting.load(std::sync::atomic::Ordering::SeqCst) && handle.tray_by_id("main").is_some() {
                api.prevent_close();
                if let Some(w) = handle.get_webview_window(label) {
                    let _ = w.hide();
                }
            }
        }
        if let RunEvent::Exit = event {
            if let Some(child) = handle.state::<Engine>().child.lock().unwrap().take() {
                let _ = child.kill();
            }
        }
    });
}

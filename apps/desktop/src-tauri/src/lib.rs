//! Desktop shell: launches the bundled `enclave-engine` sidecar (the TypeScript core,
//! compiled to one binary) on a random localhost port with a random token, and hands
//! both to the web UI. All agent logic lives in the engine, shared with the CLI.

use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent, State};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

struct Engine {
    port: Mutex<Option<u16>>,
    error: Mutex<Option<String>>,
    token: String,
    child: Mutex<Option<CommandChild>>,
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init());
    if UPDATER_ENABLED.is_some() {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    let app = builder
        .manage(Engine {
            port: Mutex::new(None),
            error: Mutex::new(None),
            token: uuid::Uuid::new_v4().to_string(),
            child: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![engine_info, updater_enabled])
        .setup(|app| {
            if let Err(e) = start_engine(app.handle()) {
                *app.state::<Engine>().error.lock().unwrap() = Some(e);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Enclave");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(child) = handle.state::<Engine>().child.lock().unwrap().take() {
                let _ = child.kill();
            }
        }
    });
}

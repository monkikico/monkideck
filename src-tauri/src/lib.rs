//! Thin Tauri adapter over `monkideck-core`.
//!
//! # Invariant
//!
//! **No logic lives here.** Every `#[tauri::command]` in this crate maps
//! arguments, calls into `monkideck_core`, and converts errors. If a command
//! body grows a branch that is about to make a decision, that decision belongs
//! in `core` where it can be tested without a webview.
//!
//! The capability-gated transport commands (`http_request`, `secrets_*`,
//! `store_*`) arrive in plan task 7, along with a narrowed ACL. Right now this
//! exposes exactly one command, whose only job is to prove the
//! `webview -> IPC -> adapter -> core` path works.

use monkideck_core::Health;

/// Report core's health to the webview.
///
/// Thin by construction: one call, no mapping, no decisions.
#[tauri::command]
fn core_health() -> Health {
    monkideck_core::health()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![core_health])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

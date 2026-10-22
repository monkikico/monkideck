//! Thin Tauri adapter over `monkideck-core`.
//!
//! # Invariant
//!
//! **No logic lives here.** Every `#[tauri::command]` in this crate maps
//! arguments, calls into `monkideck_core`, and returns. If a command body grows
//! a branch that is about to make a decision, that decision belongs in `core`
//! where it can be tested without a webview.
//!
//! The only thing this file does that `core` cannot is resolve the platform's
//! application-data directory — which is precisely a shell concern, and precisely
//! why `StoreTransport::new` takes a root rather than finding one.

mod commands;

use tauri::Manager;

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

            // The one shell-specific value core needs and cannot obtain itself.
            let store_root = app.path().app_data_dir()?;
            app.manage(monkideck_core::Runtime::new(store_root)?);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::core_health,
            commands::acl_grant,
            commands::acl_seal,
            commands::acl_revoke,
            commands::acl_is_sealed,
            commands::http_request,
            commands::secret_get,
            commands::secret_set,
            commands::secret_delete,
            commands::store_get,
            commands::store_set,
            commands::store_delete,
            commands::store_entries,
            commands::acl_grant_host,
            commands::host_store_get,
            commands::host_store_set,
            commands::host_store_delete,
            commands::host_store_entries,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

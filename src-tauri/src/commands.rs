//! Every `#[tauri::command]` in the app.
//!
//! # The rule for this file
//!
//! **No decisions.** Each function below maps arguments, calls one method on
//! `monkideck_core::Runtime`, and returns. If a body ever grows a branch, that
//! branch belongs in `core`, where it can be tested without a webview — which is
//! the entire reason for the `core`/`src-tauri` split.
//!
//! Error conversion is free: `CoreError` already serialises to the exact shape
//! the TypeScript side expects (see `core/tests/fixtures/error-taxonomy.json`), so
//! there is no mapping layer here to get wrong. A command returning
//! `Result<T, CoreError>` rejects the JS promise with that object.
//!
//! # No command takes a plugin id
//!
//! The transport commands take an opaque `token`. That is the whole answer to
//! plan task 7's risk — with `store_get(pluginId, key)` as the signature, a
//! plugin sharing the webview realm could read another plugin's state by typing
//! its name. See `monkideck_core::runtime` for what the token does and does not
//! achieve.
//!
//! `acl_grant` and `acl_seal` are the exceptions, and they are the host's, not a
//! plugin's: the host grants every allowlist from validated manifests and then
//! seals, all before any plugin module is imported. After sealing, `acl_grant`
//! refuses.

use std::collections::BTreeMap;

use monkideck_core::runtime::CapabilityToken;
use monkideck_core::transport::http::{HttpRequest, HttpResponse};
use monkideck_core::{CoreResult, Health, HostRule, Runtime};
use serde_json::Value;
use tauri::State;

/// Prove the `webview -> IPC -> adapter -> core` path. Needs no capability.
#[tauri::command]
pub fn core_health() -> Health {
    monkideck_core::health()
}

/* -------------------------------------------------------------------------- */
/* Capability table — host only, and only before sealing                      */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub fn acl_grant(
    runtime: State<'_, Runtime>,
    plugin_id: String,
    rules: Vec<HostRule>,
) -> CoreResult<CapabilityToken> {
    runtime.grant(&plugin_id, &rules)
}

#[tauri::command]
pub fn acl_seal(runtime: State<'_, Runtime>) {
    runtime.seal();
}

/// Withdraw a plugin's identity. Needed because the host grants allowlists in a
/// first pass and may still refuse a plugin in the second, for a code reason.
#[tauri::command]
pub fn acl_revoke(runtime: State<'_, Runtime>, plugin_id: String) {
    runtime.revoke(&plugin_id);
}

#[tauri::command]
pub fn acl_is_sealed(runtime: State<'_, Runtime>) -> bool {
    runtime.is_sealed()
}

/* -------------------------------------------------------------------------- */
/* Transports — token addressed                                               */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn http_request(
    runtime: State<'_, Runtime>,
    token: String,
    request: HttpRequest,
) -> CoreResult<HttpResponse> {
    runtime.http_request(&token, &request).await
}

#[tauri::command]
pub fn secret_get(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
) -> CoreResult<Option<String>> {
    runtime.secret_get(&token, &key)
}

#[tauri::command]
pub fn secret_set(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
    value: String,
) -> CoreResult<()> {
    runtime.secret_set(&token, &key, &value)
}

#[tauri::command]
pub fn secret_delete(runtime: State<'_, Runtime>, token: String, key: String) -> CoreResult<()> {
    runtime.secret_delete(&token, &key)
}

#[tauri::command]
pub fn store_get(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
) -> CoreResult<Option<Value>> {
    runtime.store_get(&token, &key)
}

#[tauri::command]
pub fn store_set(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
    value: Value,
) -> CoreResult<()> {
    runtime.store_set(&token, &key, value)
}

#[tauri::command]
pub fn store_delete(runtime: State<'_, Runtime>, token: String, key: String) -> CoreResult<()> {
    runtime.store_delete(&token, &key)
}

/// One plugin's whole namespace, so the host can hydrate on launch without a
/// round-trip per key.
#[tauri::command]
pub fn store_entries(
    runtime: State<'_, Runtime>,
    token: String,
) -> CoreResult<BTreeMap<String, Value>> {
    runtime.store_entries(&token)
}

/* -------------------------------------------------------------------------- */
/* The host namespace                                                         */
/* -------------------------------------------------------------------------- */

/// Mint the host's own token, for the namespace that belongs to no plugin.
///
/// Called once at startup, before `acl_seal`, and the returned token is held in
/// a closure by the TypeScript transport exactly as a plugin's is. Without it a
/// plugin could call the commands below and rewrite the user's connections —
/// everything shares one webview realm in v0.
#[tauri::command]
pub fn acl_grant_host(runtime: State<'_, Runtime>) -> CoreResult<String> {
    runtime.grant_host().map(|token| token.as_str().to_owned())
}

#[tauri::command]
pub fn host_store_get(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
) -> CoreResult<Option<Value>> {
    runtime.host_store_get(&token, &key)
}

#[tauri::command]
pub fn host_store_set(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
    value: Value,
) -> CoreResult<()> {
    runtime.host_store_set(&token, &key, value)
}

#[tauri::command]
pub fn host_store_delete(
    runtime: State<'_, Runtime>,
    token: String,
    key: String,
) -> CoreResult<()> {
    runtime.host_store_delete(&token, &key)
}

/// The host's whole namespace, so a launch reads its connections in one call.
#[tauri::command]
pub fn host_store_entries(
    runtime: State<'_, Runtime>,
    token: String,
) -> CoreResult<BTreeMap<String, Value>> {
    runtime.host_store_entries(&token)
}

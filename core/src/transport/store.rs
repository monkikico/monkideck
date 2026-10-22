//! Namespaced JSON persistence for non-secret plugin state.
//!
//! A bridge's IP, a recorded bridge ID, a device nickname. Never a credential —
//! that is what [`super::secrets`] is for.
//!
//! # Keys never touch the filesystem
//!
//! This is the structural decision in the module, and it is worth stating
//! plainly because it removes an entire class of bug.
//!
//! The obvious layout is a file per key: `{root}/{plugin_id}/{key}.json`. Then a
//! key of `../../elgato/token` is a path traversal, and correctness depends
//! entirely on a validator being right — forever, against every encoding trick
//! (`%2e%2e`, `..\\`, Unicode normalisation, NTFS alternate data streams).
//!
//! Instead there is **one file per plugin**, holding a JSON object, and keys are
//! object keys inside it. A key is a string in a map. `../../etc/passwd` cannot
//! escape anything because it never becomes a path component. The only value
//! that becomes a filename is `plugin_id`, whose alphabet is
//! `[a-z0-9][a-z0-9-]*` — no dots, no separators, so `..` is unspellable.
//!
//! The key validator still runs, as defence in depth and to keep the key space
//! sane. But it is no longer the only thing between a plugin and the filesystem.
//!
//! # Writes are atomic
//!
//! This file holds the user's connections. A crash or power loss halfway through
//! a rewrite would otherwise leave truncated JSON, and the next launch would find
//! every device gone. Writes go to a temporary file in the same directory and are
//! then renamed over the target, which is atomic on both NTFS and POSIX
//! filesystems.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::error::{CoreError, CoreResult};
use crate::naming::{validate_key, validate_plugin_id};

/// Ceiling on one stored value, serialised.
///
/// Plugin state is addresses and identifiers. A cap means a buggy driver writing
/// in a loop degrades into a clear error rather than filling the user's disk.
pub const MAX_VALUE_BYTES: usize = 256 * 1024;

/// Ceiling on one plugin's whole file.
pub const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;

/// How a plugin namespace is named in an error message.
fn describe(plugin_id: &str) -> String {
    format!("plugin {plugin_id:?}")
}

/// How the host namespace is named in an error message.
const HOST: &str = "the host";

pub struct StoreTransport {
    root: PathBuf,
}

impl StoreTransport {
    /// `root` is supplied by the shell adapter, because resolving the platform's
    /// application-data directory is a Tauri concern and this crate must not
    /// depend on Tauri. Tests pass a temporary directory.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `{root}/plugins/{plugin_id}.json`.
    ///
    /// Takes a validated id. `plugin_id` is the only caller-influenced value that
    /// ever becomes a path component.
    fn path_for(&self, plugin_id: &str) -> PathBuf {
        self.root.join("plugins").join(format!("{plugin_id}.json"))
    }

    /// `{root}/host.json` — the host's own state, beside the `plugins/`
    /// directory rather than inside it.
    ///
    /// This is what holds the user's connections, and it must never be reachable
    /// through a plugin's namespace. It is not, **by construction**: every
    /// plugin file is `{root}/plugins/{id}.json`, so nothing a plugin can name
    /// resolves to a sibling of that directory. No reserved-name list to keep,
    /// and no validator whose correctness the separation depends on — the same
    /// discipline as keys never becoming path components.
    fn host_path(&self) -> PathBuf {
        self.root.join("host.json")
    }

    fn read_object(&self, path: &Path, whose: &str) -> CoreResult<Map<String, Value>> {
        let text = match fs::read_to_string(path) {
            Ok(text) => text,
            // A plugin that has never stored anything is the normal first-run
            // state, not an error.
            Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Map::new());
            }
            Err(cause) => {
                return Err(CoreError::transport_permanent(format!(
                    "could not read the store for {whose}: {cause}"
                )));
            }
        };

        if text.len() > MAX_FILE_BYTES {
            return Err(CoreError::transport_permanent(format!(
                "the store for {whose} is larger than {MAX_FILE_BYTES} bytes"
            )));
        }

        match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(object)) => Ok(object),
            // Surfaced rather than silently reset. Quietly discarding the file
            // would delete every connection the user configured, and they would
            // have no way to know why.
            Ok(_) => Err(CoreError::transport_permanent(format!(
                "the store for {whose} is not a JSON object"
            ))),
            Err(cause) => Err(CoreError::transport_permanent(format!(
                "the store for {whose} is corrupt: {cause}"
            ))),
        }
    }

    fn write_object(
        &self,
        path: &Path,
        whose: &str,
        object: &Map<String, Value>,
    ) -> CoreResult<()> {
        let directory = path.parent().expect("a store path always has a parent");
        fs::create_dir_all(directory).map_err(|cause| {
            CoreError::transport_permanent(format!("could not create the store directory: {cause}"))
        })?;

        let serialised = serde_json::to_vec_pretty(object).map_err(|cause| {
            CoreError::contract(format!("state for {whose} is not serialisable: {cause}"))
        })?;
        if serialised.len() > MAX_FILE_BYTES {
            return Err(CoreError::contract(format!(
                "{whose} would exceed the {MAX_FILE_BYTES} byte store limit"
            )));
        }

        // Same directory as the target, so the rename stays on one filesystem and
        // is therefore atomic.
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, &serialised).map_err(|cause| {
            CoreError::transport_permanent(format!("could not write the store: {cause}"))
        })?;
        fs::rename(&temporary, path).map_err(|cause| {
            // Leave the temporary file rather than compounding one failure with
            // another; the next successful write overwrites it.
            CoreError::transport_permanent(format!("could not replace the store: {cause}"))
        })
    }

    /// Refuse an oversized value before it reaches the file.
    fn check_value_size(key: &str, value: &Value) -> CoreResult<()> {
        let size = serde_json::to_vec(value)
            .map_err(|cause| CoreError::contract(format!("value is not serialisable: {cause}")))?
            .len();
        if size > MAX_VALUE_BYTES {
            return Err(CoreError::contract(format!(
                "value for {key:?} is {size} bytes and the limit is {MAX_VALUE_BYTES}"
            )));
        }
        Ok(())
    }

    /* ---------------------------------------------------------------------- */
    /* Plugin namespaces                                                      */
    /* ---------------------------------------------------------------------- */

    pub fn get(&self, plugin_id: &str, key: &str) -> CoreResult<Option<Value>> {
        validate_plugin_id(plugin_id)?;
        validate_key("store", key)?;
        Ok(self
            .read_object(&self.path_for(plugin_id), &describe(plugin_id))?
            .get(key)
            .cloned())
    }

    pub fn set(&self, plugin_id: &str, key: &str, value: Value) -> CoreResult<()> {
        validate_plugin_id(plugin_id)?;
        validate_key("store", key)?;
        Self::check_value_size(key, &value)?;

        let path = self.path_for(plugin_id);
        let whose = describe(plugin_id);
        let mut object = self.read_object(&path, &whose)?;
        object.insert(key.to_owned(), value);
        self.write_object(&path, &whose, &object)
    }

    pub fn delete(&self, plugin_id: &str, key: &str) -> CoreResult<()> {
        validate_plugin_id(plugin_id)?;
        validate_key("store", key)?;

        let path = self.path_for(plugin_id);
        let whose = describe(plugin_id);
        let mut object = self.read_object(&path, &whose)?;
        if object.remove(key).is_none() {
            // Nothing to do, and not an error: teardown paths delete keys that
            // may never have been written.
            return Ok(());
        }
        self.write_object(&path, &whose, &object)
    }

    /// Every key one plugin has stored. Used by the adapter to hydrate state on
    /// launch without a round-trip per key.
    pub fn keys(&self, plugin_id: &str) -> CoreResult<Vec<String>> {
        validate_plugin_id(plugin_id)?;
        Ok(self
            .read_object(&self.path_for(plugin_id), &describe(plugin_id))?
            .keys()
            .cloned()
            .collect())
    }

    /// One plugin's whole namespace, for the same reason as [`Self::keys`].
    pub fn entries(&self, plugin_id: &str) -> CoreResult<BTreeMap<String, Value>> {
        validate_plugin_id(plugin_id)?;
        Ok(self
            .read_object(&self.path_for(plugin_id), &describe(plugin_id))?
            .into_iter()
            .collect())
    }

    /* ---------------------------------------------------------------------- */
    /* The host namespace                                                     */
    /* ---------------------------------------------------------------------- */

    /// The host's own state: the list of connections the user has registered.
    ///
    /// Deliberately the same machinery as a plugin namespace — one JSON object,
    /// keys that never become path components, atomic replace, the same caps.
    /// Only the path differs, and it differs in a way no plugin can name.
    ///
    /// There is no `plugin_id` here because there is nothing to scope to. The
    /// authority question is answered a layer up, in `Runtime`, by requiring the
    /// host's own capability token.
    pub fn host_get(&self, key: &str) -> CoreResult<Option<Value>> {
        validate_key("store", key)?;
        Ok(self.read_object(&self.host_path(), HOST)?.get(key).cloned())
    }

    pub fn host_set(&self, key: &str, value: Value) -> CoreResult<()> {
        validate_key("store", key)?;
        Self::check_value_size(key, &value)?;

        let path = self.host_path();
        let mut object = self.read_object(&path, HOST)?;
        object.insert(key.to_owned(), value);
        self.write_object(&path, HOST, &object)
    }

    pub fn host_delete(&self, key: &str) -> CoreResult<()> {
        validate_key("store", key)?;

        let path = self.host_path();
        let mut object = self.read_object(&path, HOST)?;
        if object.remove(key).is_none() {
            return Ok(());
        }
        self.write_object(&path, HOST, &object)
    }

    /// The host's whole namespace, so a launch reads its connections in one call.
    pub fn host_entries(&self) -> CoreResult<BTreeMap<String, Value>> {
        Ok(self
            .read_object(&self.host_path(), HOST)?
            .into_iter()
            .collect())
    }
}

//! Store behaviour, against a real temporary directory.
//!
//! The central claim of `store.rs` is structural rather than defensive: **a key
//! never becomes a path component**, so traversal is not filtered but impossible.
//! Several tests below assert that by inspecting what actually appears on disk,
//! not by checking that the validator said no — a validator can be wrong, but a
//! filesystem either has the file or it does not.

use std::fs;
use std::path::{Path, PathBuf};

use monkideck_core::error::ErrorKind;
use monkideck_core::transport::store::{MAX_VALUE_BYTES, StoreTransport};
use serde_json::json;
use tempfile::TempDir;

fn store() -> (TempDir, StoreTransport) {
    let directory = TempDir::new().expect("temp dir");
    let transport = StoreTransport::new(directory.path());
    (directory, transport)
}

/// Every file under `root`, relative and slash-normalised, sorted.
fn tree(root: &Path) -> Vec<String> {
    fn walk(directory: &Path, into: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(directory) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, into);
            } else {
                into.push(path);
            }
        }
    }
    let mut found = Vec::new();
    walk(root, &mut found);
    let mut relative: Vec<String> = found
        .iter()
        .map(|path| {
            path.strip_prefix(root)
                .expect("under root")
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect();
    relative.sort();
    relative
}

#[test]
fn round_trips_a_value() {
    let (_directory, store) = store();
    assert_eq!(store.get("hue", "bridge-ip").expect("get"), None);

    store
        .set("hue", "bridge-ip", json!("192.168.1.9"))
        .expect("set");
    assert_eq!(
        store.get("hue", "bridge-ip").expect("get"),
        Some(json!("192.168.1.9"))
    );

    store.delete("hue", "bridge-ip").expect("delete");
    assert_eq!(store.get("hue", "bridge-ip").expect("get"), None);
}

#[test]
fn stores_every_json_shape() {
    let (_directory, store) = store();
    for (key, value) in [
        ("null", json!(null)),
        ("bool", json!(true)),
        ("number", json!(0.5)),
        ("string", json!("x")),
        ("array", json!([1, "two", null])),
        ("object", json!({"a": {"b": [1]}})),
    ] {
        store.set("hue", key, value.clone()).expect("set");
        assert_eq!(store.get("hue", key).expect("get"), Some(value), "{key}");
    }
}

#[test]
fn survives_a_new_transport_over_the_same_root() {
    let directory = TempDir::new().expect("temp dir");
    StoreTransport::new(directory.path())
        .set("hue", "bridge-id", json!("ABC123"))
        .expect("set");

    // A fresh instance, as a restart would produce.
    assert_eq!(
        StoreTransport::new(directory.path())
            .get("hue", "bridge-id")
            .expect("get"),
        Some(json!("ABC123"))
    );
}

/* -------------------------------------------------------------------------- */
/* Namespacing                                                                */
/* -------------------------------------------------------------------------- */

#[test]
fn one_plugin_cannot_read_another_plugins_value() {
    let (directory, store) = store();
    store
        .set("hue", "token-ish", json!("hue-value"))
        .expect("set");
    store
        .set("elgato", "token-ish", json!("elgato-value"))
        .expect("set");

    assert_eq!(
        store.get("hue", "token-ish").expect("get"),
        Some(json!("hue-value"))
    );
    assert_eq!(
        store.get("elgato", "token-ish").expect("get"),
        Some(json!("elgato-value"))
    );
    // Separate files, not separate keys in one file.
    assert_eq!(
        tree(directory.path()),
        vec!["plugins/elgato.json", "plugins/hue.json"]
    );
}

#[test]
fn deleting_one_plugins_value_leaves_the_others_alone() {
    let (_directory, store) = store();
    store.set("hue", "k", json!(1)).expect("set");
    store.set("elgato", "k", json!(2)).expect("set");
    store.delete("hue", "k").expect("delete");
    assert_eq!(store.get("hue", "k").expect("get"), None);
    assert_eq!(store.get("elgato", "k").expect("get"), Some(json!(2)));
}

#[test]
fn several_keys_share_one_file_per_plugin() {
    let (directory, store) = store();
    store.set("hue", "a", json!(1)).expect("set");
    store.set("hue", "b", json!(2)).expect("set");
    store.set("hue", "c", json!(3)).expect("set");

    assert_eq!(tree(directory.path()), vec!["plugins/hue.json"]);
    let mut keys = store.keys("hue").expect("keys");
    keys.sort();
    assert_eq!(keys, vec!["a", "b", "c"]);
    assert_eq!(store.entries("hue").expect("entries").len(), 3);
}

/* -------------------------------------------------------------------------- */
/* Keys never touch the filesystem                                            */
/* -------------------------------------------------------------------------- */

/// The structural claim, asserted on disk. A hierarchical key looks like a path
/// and creates no directory, because it is an object key inside one file.
#[test]
fn a_hierarchical_key_creates_no_directories() {
    let (directory, store) = store();
    store
        .set(
            "fake",
            "connection/fake-1/states",
            json!({"dimmer": {"on": true}}),
        )
        .expect("set");

    assert_eq!(tree(directory.path()), vec!["plugins/fake.json"]);

    // And it really is stored under the literal key, slashes included.
    let text =
        fs::read_to_string(directory.path().join("plugins").join("fake.json")).expect("read");
    let parsed: serde_json::Value = serde_json::from_str(&text).expect("parse");
    assert!(
        parsed.get("connection/fake-1/states").is_some(),
        "expected the literal key in the file: {text}"
    );
}

#[test]
fn traversal_in_a_key_is_denied_and_writes_nothing() {
    let (directory, store) = store();
    for key in [
        "../elgato/token",
        "..",
        "/etc/passwd",
        "connection/../../escape",
        "connection\\..\\escape",
        "connection/.hidden",
        "connection//states",
        "connection/",
    ] {
        let error = store
            .set("hue", key, json!("value"))
            .expect_err(&format!("{key} should be denied"));
        assert_eq!(
            error.kind,
            ErrorKind::CapabilityDenied,
            "{key} produced the wrong kind"
        );
    }
    // Nothing was created at all — not even an empty plugin file.
    assert!(
        tree(directory.path()).is_empty(),
        "a denied write touched the disk: {:?}",
        tree(directory.path())
    );
}

#[test]
fn an_invalid_plugin_id_is_denied_and_writes_nothing() {
    let (directory, store) = store();
    for plugin_id in ["../hue", "Hue", "hue/../elgato", "", "hue.json", "hue:1"] {
        assert!(
            store.set(plugin_id, "k", json!(1)).is_err(),
            "{plugin_id:?} should be denied"
        );
        assert!(store.get(plugin_id, "k").is_err());
        assert!(store.delete(plugin_id, "k").is_err());
    }
    assert!(tree(directory.path()).is_empty());
}

/* -------------------------------------------------------------------------- */
/* Durability                                                                 */
/* -------------------------------------------------------------------------- */

/// The temporary file is a means, not an artefact. One left behind would be
/// harmless but is a sign the rename did not happen.
#[test]
fn a_successful_write_leaves_no_temporary_file() {
    let (directory, store) = store();
    store.set("hue", "a", json!(1)).expect("set");
    store.set("hue", "b", json!(2)).expect("set");
    assert_eq!(tree(directory.path()), vec!["plugins/hue.json"]);
}

/// Silently resetting a corrupt file would delete every connection the user
/// configured, and they would have no way to find out why.
#[test]
fn a_corrupt_file_is_reported_not_silently_reset() {
    let (directory, store) = store();
    store
        .set("hue", "bridge-ip", json!("192.168.1.9"))
        .expect("set");

    let path = directory.path().join("plugins").join("hue.json");
    fs::write(&path, "{ this is not json").expect("corrupt the file");

    let error = store.get("hue", "bridge-ip").expect_err("should report");
    assert!(
        error.message.contains("corrupt"),
        "message should say so: {}",
        error.message
    );
    // And the file is left alone, so it can be recovered by hand.
    assert_eq!(
        fs::read_to_string(&path).expect("read"),
        "{ this is not json"
    );
}

#[test]
fn a_file_that_is_valid_json_but_not_an_object_is_reported() {
    let (directory, store) = store();
    fs::create_dir_all(directory.path().join("plugins")).expect("mkdir");
    fs::write(
        directory.path().join("plugins").join("hue.json"),
        "[1, 2, 3]",
    )
    .expect("write");

    let error = store.get("hue", "k").expect_err("should report");
    assert!(
        error.message.contains("not a JSON object"),
        "{}",
        error.message
    );
}

#[test]
fn deleting_an_absent_key_succeeds_without_creating_a_file() {
    let (directory, store) = store();
    assert!(store.delete("hue", "never-written").is_ok());
    assert!(tree(directory.path()).is_empty());
}

#[test]
fn a_first_read_before_any_write_is_not_an_error() {
    let (directory, store) = store();
    assert_eq!(store.get("hue", "anything").expect("get"), None);
    assert_eq!(store.keys("hue").expect("keys"), Vec::<String>::new());
    assert!(tree(directory.path()).is_empty());
}

/* -------------------------------------------------------------------------- */
/* Limits                                                                     */
/* -------------------------------------------------------------------------- */

/// A buggy driver writing in a loop should degrade into a clear error rather than
/// filling the user's disk.
#[test]
fn an_oversized_value_is_refused() {
    let (_directory, store) = store();
    let oversized = json!("x".repeat(MAX_VALUE_BYTES + 1));
    let error = store
        .set("hue", "big", oversized)
        .expect_err("should refuse");
    assert_eq!(error.kind, ErrorKind::Contract);
    assert!(
        error.message.contains(&MAX_VALUE_BYTES.to_string()),
        "the message should name the limit: {}",
        error.message
    );
    assert_eq!(store.get("hue", "big").expect("get"), None);
}

#[test]
fn a_value_just_under_the_limit_is_accepted() {
    let (_directory, store) = store();
    // Minus the quotes and a little slack for JSON escaping.
    let value = json!("x".repeat(MAX_VALUE_BYTES - 16));
    store.set("hue", "big", value.clone()).expect("set");
    assert_eq!(store.get("hue", "big").expect("get"), Some(value));
}

#[test]
fn overwriting_a_key_replaces_rather_than_appends() {
    let (_directory, store) = store();
    store.set("hue", "k", json!("first")).expect("set");
    store.set("hue", "k", json!("second")).expect("set");
    assert_eq!(store.get("hue", "k").expect("get"), Some(json!("second")));
    assert_eq!(store.keys("hue").expect("keys").len(), 1);
}

/* -------------------------------------------------------------------------- */
/* The host namespace                                                         */
/* -------------------------------------------------------------------------- */

/// The claim is structural, so it is checked on disk rather than in the API:
/// host state is a **sibling of** the `plugins/` directory, so nothing a plugin
/// can name resolves to it. A plugin id's alphabet is `[a-z0-9][a-z0-9-]*` and
/// every plugin file is `plugins/{id}.json`, so there is no id that produces
/// `host.json` at the root — not because a list forbids it, but because the path
/// is built by joining `plugins` first.
#[test]
fn host_state_lives_beside_the_plugin_directory_not_inside_it() {
    let (directory, store) = store();

    store
        .host_set("connections", json!([{ "id": "a" }]))
        .expect("host set");
    store
        .set("hue", "paired-address/192.0.2.20", json!("AAAA"))
        .expect("set");

    assert_eq!(
        tree(directory.path()),
        vec!["host.json".to_owned(), "plugins/hue.json".to_owned()],
    );
}

#[test]
fn host_state_round_trips() {
    let (_directory, store) = store();

    assert_eq!(store.host_get("connections").expect("get"), None);
    store
        .host_set("connections", json!([{ "id": "a" }]))
        .expect("set");
    assert_eq!(
        store.host_get("connections").expect("get"),
        Some(json!([{ "id": "a" }])),
    );

    store.host_delete("connections").expect("delete");
    assert_eq!(store.host_get("connections").expect("get"), None);
}

#[test]
fn deleting_a_host_key_that_was_never_written_is_not_an_error() {
    // Teardown paths delete keys that may never have existed.
    let (_directory, store) = store();
    store.host_delete("never-written").expect("delete");
}

/// The separation runs both ways, and neither direction is obvious enough to
/// leave untested: a plugin writing `connections` must not touch host state, and
/// the host writing it must not touch any plugin's.
#[test]
fn the_host_and_a_plugin_can_hold_the_same_key_without_collision() {
    let (_directory, store) = store();

    store
        .host_set("connections", json!("host value"))
        .expect("host set");
    store
        .set("hue", "connections", json!("plugin value"))
        .expect("plugin set");

    assert_eq!(
        store.host_get("connections").expect("get"),
        Some(json!("host value"))
    );
    assert_eq!(
        store.get("hue", "connections").expect("get"),
        Some(json!("plugin value")),
    );

    // And deleting one leaves the other.
    store.host_delete("connections").expect("host delete");
    assert_eq!(
        store.get("hue", "connections").expect("get"),
        Some(json!("plugin value")),
    );
}

#[test]
fn host_entries_returns_the_whole_namespace_and_nothing_else() {
    // The launch path reads connections in one call rather than a round-trip per
    // key, so it must not accidentally see a plugin's namespace.
    let (_directory, store) = store();

    store.host_set("connections", json!([])).expect("set");
    store.host_set("schema-version", json!(1)).expect("set");
    store
        .set("hue", "paired-address/192.0.2.20", json!("AAAA"))
        .expect("set");

    let entries = store.host_entries().expect("entries");
    assert_eq!(
        entries.keys().cloned().collect::<Vec<_>>(),
        vec!["connections".to_owned(), "schema-version".to_owned()],
    );
}

#[test]
fn a_traversing_host_key_is_denied_and_writes_nothing() {
    // The key validator still runs on the host path, as defence in depth — and
    // as with plugins, the real defence is that the key never becomes a path
    // component at all.
    let (directory, store) = store();

    let error = store
        .host_set("../../escape", json!("x"))
        .expect_err("traversal denied");
    assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    assert_eq!(tree(directory.path()), Vec::<String>::new());
}

#[test]
fn an_oversized_host_value_is_refused() {
    let (_directory, store) = store();
    let huge = "x".repeat(MAX_VALUE_BYTES + 1);

    let error = store
        .host_set("connections", json!(huge))
        .expect_err("too big");
    assert_eq!(error.kind, ErrorKind::Contract);
}

#[test]
fn a_corrupt_host_file_is_surfaced_rather_than_silently_reset() {
    // This file holds every connection the user configured. Quietly discarding
    // it would look like the app forgetting their devices for no reason.
    let (directory, store) = store();
    store.host_set("connections", json!([])).expect("set");
    fs::write(directory.path().join("host.json"), "{ not json").expect("corrupt it");

    let error = store.host_get("connections").expect_err("corrupt");
    assert!(
        error.message.contains("corrupt"),
        "message should say what is wrong: {}",
        error.message,
    );
}

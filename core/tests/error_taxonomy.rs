//! The Rust half of the cross-language error contract.
//!
//! `fixtures/error-taxonomy.json` is asserted from both sides — here, that
//! `CoreError` serialises to exactly those objects; and in
//! `packages/host/src/__tests__/error-taxonomy.test.ts`, that each one parses
//! into a valid `PluginError` and that the kinds present are exactly the
//! `PluginErrorKind` union.
//!
//! # Why a committed fixture rather than one side generating it
//!
//! Generating the file from this test and consuming it in the TypeScript one
//! would make the check depend on run order across two toolchains, and would
//! quietly rewrite the expectation whenever Rust changed — which is precisely the
//! drift it is supposed to catch. A committed file that both sides *assert
//! against* fails on either side alone, and a deliberate change shows up as a
//! diff in review.

use std::path::PathBuf;

use monkideck_core::error::{CoreError, ErrorKind};
use serde_json::{Value, json};

fn fixture() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("error-taxonomy.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|cause| panic!("could not read {}: {cause}", path.display()));
    serde_json::from_str(&text).expect("fixture is valid JSON")
}

fn cases() -> Vec<Value> {
    fixture()
        .get("cases")
        .and_then(Value::as_array)
        .expect("fixture has a cases array")
        .clone()
}

fn case(name: &str) -> Value {
    cases()
        .into_iter()
        .find(|case| case.get("name").and_then(Value::as_str) == Some(name))
        .unwrap_or_else(|| panic!("no fixture case named {name:?}"))
        .get("error")
        .expect("case has an error")
        .clone()
}

/// Each constructor is asserted against the fixture rather than against a
/// hand-written expectation, so the two can only agree.
#[test]
fn constructors_serialise_exactly_as_the_fixture_says() {
    let expectations: Vec<(&str, CoreError)> = vec![
        (
            "transport, retryable by default",
            CoreError::transport("request timed out after 5000ms"),
        ),
        (
            "transport, permanent",
            CoreError::transport_permanent("response body is not valid UTF-8"),
        ),
        (
            "auth",
            CoreError::auth("the bridge rejected the application key"),
        ),
        (
            "device",
            CoreError::device("Fake Key Light has no colour channel"),
        ),
        (
            "capability-denied",
            // 192.0.2.0/24 is RFC 5737 TEST-NET-1, reserved for documentation. A real
            // private address here is blocked by the secret scanner inside a
            // fixture path — correctly, because task 10/11 will put *recorded device*
            // fixtures alongside this one and those must be scrubbed.
            CoreError::capability_denied("plugin \"hue\" is not allowed to reach 192.0.2.5:22"),
        ),
        (
            "contract",
            CoreError::contract(
                "hue/hue-lights.readState() threw instead of returning a Result: kaboom",
            ),
        ),
    ];

    for (name, error) in expectations {
        let actual = serde_json::to_value(&error).expect("serialise");
        assert_eq!(actual, case(name), "fixture case {name:?} does not match");
    }
}

#[test]
fn a_device_error_with_a_status_matches_the_fixture() {
    let error = CoreError::device("unknown device \"rgb\"").with_status(404);
    // `device()` asserts nothing about retryability, so the fixture's explicit
    // `false` has to come from somewhere — this case documents that a caller can
    // add it.
    let mut error = error;
    error.retryable = Some(false);
    assert_eq!(
        serde_json::to_value(&error).expect("serialise"),
        case("device, with a status")
    );
}

#[test]
fn a_fully_populated_error_matches_the_fixture() {
    let error = CoreError::transport("request timed out after 5000ms")
        .with_status(504)
        .with_detail(json!({ "elapsedMs": 5000, "attempt": 3 }));
    assert_eq!(
        serde_json::to_value(&error).expect("serialise"),
        case("every optional field populated")
    );
}

/// Every case must deserialise back into a `CoreError`, or the fixture describes
/// something this side cannot actually receive.
#[test]
fn every_case_round_trips_back_into_a_core_error() {
    for entry in cases() {
        let name = entry.get("name").and_then(Value::as_str).unwrap_or("?");
        let error_json = entry.get("error").expect("case has an error").clone();
        let parsed: CoreError = serde_json::from_value(error_json.clone())
            .unwrap_or_else(|cause| panic!("case {name:?} did not deserialise: {cause}"));
        assert_eq!(
            serde_json::to_value(&parsed).expect("re-serialise"),
            error_json,
            "case {name:?} did not survive a round trip"
        );
    }
}

/// The fixture must cover all five kinds. A taxonomy test that silently omits one
/// is worse than none, because it reads as complete.
#[test]
fn the_fixture_covers_every_kind() {
    let mut present: Vec<String> = cases()
        .iter()
        .filter_map(|case| case.get("error")?.get("kind")?.as_str().map(str::to_owned))
        .collect();
    present.sort();
    present.dedup();

    let mut expected: Vec<String> = [
        ErrorKind::Transport,
        ErrorKind::Auth,
        ErrorKind::Device,
        ErrorKind::CapabilityDenied,
        ErrorKind::Contract,
    ]
    .iter()
    .map(|kind| {
        serde_json::to_value(kind)
            .expect("serialise")
            .as_str()
            .expect("string")
            .to_owned()
    })
    .collect();
    expected.sort();

    assert_eq!(present, expected);
}

/// An unknown kind must be refused rather than accepted and passed along, or a
/// misspelling on either side would silently become a sixth category.
#[test]
fn an_unknown_kind_does_not_deserialise() {
    let result: Result<CoreError, _> =
        serde_json::from_value(json!({ "kind": "oops", "message": "x" }));
    assert!(result.is_err(), "an invented kind was accepted");
}

/// `exactOptionalPropertyTypes` on the TypeScript side means an absent optional
/// must be *absent*. A serialised `null` would fail the host's boundary walk.
#[test]
fn no_case_contains_an_explicit_null() {
    for entry in cases() {
        let error = entry.get("error").expect("case has an error");
        for (key, value) in error.as_object().expect("error is an object") {
            assert!(
                !value.is_null(),
                "case {:?} has an explicit null at {key:?}",
                entry.get("name")
            );
        }
    }
}

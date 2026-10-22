//! HTTP transport behaviour, tested against a real server on loopback.
//!
//! # Why a real socket rather than a mock
//!
//! The properties worth testing here are properties of `reqwest`'s
//! configuration, not of our own branching: that a 302 is *not followed*, that a
//! timeout fires, that an endless body is abandoned at the cap. A mocked
//! transport would only assert that the test's own stub behaves as the test
//! wrote it.
//!
//! So each test spawns a tiny raw-HTTP server bound to `127.0.0.1:0`. It is
//! hermetic — an ephemeral port on loopback, no external network, nothing
//! installed — and it can express things a mock cannot, such as accepting a
//! connection and then never answering.
//!
//! Every server counts its hits, which is what makes the negative assertions
//! meaningful: "the redirect was not followed" is only convincing if the redirect
//! target can report that nothing ever arrived.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use monkideck_core::acl::{Acl, HostRule};
use monkideck_core::error::ErrorKind;
use monkideck_core::transport::http::{HttpRequest, HttpTransport, MAX_BODY_BYTES};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/* -------------------------------------------------------------------------- */
/* Test server                                                                */
/* -------------------------------------------------------------------------- */

#[derive(Clone)]
enum Behaviour {
    /// Write this raw HTTP response.
    Respond(String),
    /// Accept the connection and never answer, so the client must time out.
    Silent,
    /// Answer with a body of this many bytes and no `Content-Length`.
    Flood(usize),
}

struct TestServer {
    port: u16,
    hits: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<String>>>,
}

impl TestServer {
    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    fn last_request(&self) -> String {
        self.requests
            .lock()
            .expect("requests poisoned")
            .last()
            .cloned()
            .unwrap_or_default()
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    /// An allowlist granting exactly this server and nothing else.
    fn acl(&self, plugin_id: &str) -> Acl {
        let mut acl = Acl::new();
        acl.grant(
            plugin_id,
            &[HostRule::strict(format!("127.0.0.1:{}", self.port))],
        )
        .expect("grant");
        acl
    }
}

async fn spawn(behaviour: Behaviour) -> TestServer {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let port = listener.local_addr().expect("local addr").port();
    let hits = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(Mutex::new(Vec::new()));

    let server_hits = Arc::clone(&hits);
    let server_requests = Arc::clone(&requests);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            server_hits.fetch_add(1, Ordering::SeqCst);

            let mut buffer = vec![0u8; 16 * 1024];
            let read = socket.read(&mut buffer).await.unwrap_or(0);
            server_requests
                .lock()
                .expect("requests poisoned")
                .push(String::from_utf8_lossy(&buffer[..read]).into_owned());

            match behaviour.clone() {
                Behaviour::Silent => {
                    // Hold the connection open past any test's timeout.
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
                Behaviour::Respond(response) => {
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.flush().await;
                }
                Behaviour::Flood(size) => {
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                        .await;
                    let chunk = vec![b'x'; 64 * 1024];
                    let mut written = 0;
                    while written < size {
                        if socket.write_all(&chunk).await.is_err() {
                            // The client hit the cap and dropped us. That is the
                            // pass condition, not a failure.
                            break;
                        }
                        written += chunk.len();
                    }
                }
            }
        }
    });

    TestServer {
        port,
        hits,
        requests,
    }
}

fn response(status_line: &str, headers: &[(&str, &str)], body: &str) -> Behaviour {
    let mut text = format!("HTTP/1.1 {status_line}\r\n");
    for (name, value) in headers {
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    text.push_str(&format!("Content-Length: {}\r\n\r\n{body}", body.len()));
    Behaviour::Respond(text)
}

fn get(url: &str) -> HttpRequest {
    HttpRequest {
        method: "GET".into(),
        url: url.to_owned(),
        headers: Default::default(),
        body: None,
        timeout_ms: Some(2_000),
    }
}

/* -------------------------------------------------------------------------- */
/* A completed round trip is Ok, whatever the status                          */
/* -------------------------------------------------------------------------- */

#[tokio::test]
async fn a_successful_response_returns_status_headers_and_body() {
    let server = spawn(response(
        "200 OK",
        &[("Content-Type", "application/json")],
        r#"{"on":true}"#,
    ))
    .await;
    let transport = HttpTransport::new().expect("transport");

    let result = transport
        .request(
            &server.acl("elgato"),
            "elgato",
            &get(&server.url("/elgato/lights")),
        )
        .await
        .expect("should succeed");

    assert_eq!(result.status, 200);
    assert_eq!(result.body, r#"{"on":true}"#);
    assert_eq!(
        result.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
}

/// The contract's rule: only a failure to *complete* is an error. A driver has to
/// see the status, because only it knows that Hue's 403 means "re-pair" while
/// Elgato's 404 means "unknown endpoint".
#[tokio::test]
async fn a_4xx_or_5xx_is_ok_not_an_error() {
    for status in [
        "401 Unauthorized",
        "403 Forbidden",
        "404 Not Found",
        "500 Oops",
    ] {
        let server = spawn(response(status, &[], "nope")).await;
        let transport = HttpTransport::new().expect("transport");
        let result = transport
            .request(&server.acl("hue"), "hue", &get(&server.url("/x")))
            .await
            .unwrap_or_else(|error| panic!("{status} should be Ok, got {error:?}"));
        assert_eq!(
            result.status,
            status[..3].parse::<u16>().expect("status prefix")
        );
        assert_eq!(result.body, "nope");
    }
}

#[tokio::test]
async fn the_method_and_body_reach_the_server() {
    let server = spawn(response("200 OK", &[], "{}")).await;
    let transport = HttpTransport::new().expect("transport");

    transport
        .request(
            &server.acl("elgato"),
            "elgato",
            &HttpRequest {
                method: "PUT".into(),
                url: server.url("/elgato/lights"),
                headers: [("Content-Type".to_owned(), "application/json".to_owned())]
                    .into_iter()
                    .collect(),
                body: Some(r#"{"lights":[{"on":1}]}"#.to_owned()),
                timeout_ms: Some(2_000),
            },
        )
        .await
        .expect("should succeed");

    let request = server.last_request();
    assert!(request.starts_with("PUT /elgato/lights"), "{request}");
    assert!(request.contains(r#"{"lights":[{"on":1}]}"#), "{request}");
    assert!(
        request.contains("content-type: application/json"),
        "{request}"
    );
}

/* -------------------------------------------------------------------------- */
/* Redirects                                                                  */
/* -------------------------------------------------------------------------- */

/// The plan asked that a redirect not be followed across a host boundary the
/// allowlist would reject. It is not followed at all — a stronger and much
/// simpler guarantee. The second server proves nothing arrived.
#[tokio::test]
async fn a_redirect_is_returned_and_never_followed() {
    let elsewhere = spawn(response("200 OK", &[], "SHOULD NOT BE REACHED")).await;
    let redirector = spawn(response(
        "302 Found",
        &[("Location", &elsewhere.url("/collect"))],
        "",
    ))
    .await;
    let transport = HttpTransport::new().expect("transport");

    // Only the redirector is allowlisted; the target is not.
    let result = transport
        .request(&redirector.acl("hue"), "hue", &get(&redirector.url("/api")))
        .await
        .expect("the 302 itself is a completed round trip");

    assert_eq!(result.status, 302);
    assert_eq!(redirector.hits(), 1);
    assert_eq!(
        elsewhere.hits(),
        0,
        "the redirect target was contacted — the ACL was bypassed"
    );
    assert_eq!(result.body, "");
}

/// Even when both hosts are allowlisted, the hop is the driver's decision to
/// make rather than the transport's to take silently.
#[tokio::test]
async fn a_redirect_to_an_allowlisted_host_is_also_not_followed() {
    let elsewhere = spawn(response("200 OK", &[], "SHOULD NOT BE REACHED")).await;
    let redirector = spawn(response(
        "301 Moved Permanently",
        &[("Location", &elsewhere.url("/other"))],
        "",
    ))
    .await;

    let mut acl = Acl::new();
    acl.grant(
        "hue",
        &[
            HostRule::strict(format!("127.0.0.1:{}", redirector.port)),
            HostRule::strict(format!("127.0.0.1:{}", elsewhere.port)),
        ],
    )
    .expect("grant");

    let transport = HttpTransport::new().expect("transport");
    let result = transport
        .request(&acl, "hue", &get(&redirector.url("/api")))
        .await
        .expect("should succeed");

    assert_eq!(result.status, 301);
    assert_eq!(elsewhere.hits(), 0);
}

/* -------------------------------------------------------------------------- */
/* Denials happen before any packet leaves                                    */
/* -------------------------------------------------------------------------- */

/// The assertion that matters is `hits() == 0`: a denial that still opens a
/// connection has already leaked the fact that the app is probing that address.
#[tokio::test]
async fn a_denied_host_is_never_contacted() {
    let server = spawn(response("200 OK", &[], "reached")).await;
    let transport = HttpTransport::new().expect("transport");

    let mut acl = Acl::new();
    acl.grant("hue", &[HostRule::strict("192.168.1.9")])
        .expect("grant");

    let error = transport
        .request(&acl, "hue", &get(&server.url("/x")))
        .await
        .expect_err("should be denied");

    assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    assert_eq!(server.hits(), 0, "a denied request still hit the network");
}

#[tokio::test]
async fn a_plugin_with_no_grant_is_never_contacted() {
    let server = spawn(response("200 OK", &[], "reached")).await;
    let transport = HttpTransport::new().expect("transport");

    let error = transport
        .request(&Acl::new(), "hue", &get(&server.url("/x")))
        .await
        .expect_err("should be denied");

    assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    assert_eq!(server.hits(), 0);
}

/// `Host` is the dangerous one: an allowlisted address serving several virtual
/// hosts would route on a header the plugin chose, which is host confusion the
/// ACL cannot see.
#[tokio::test]
async fn a_forbidden_header_is_refused_before_the_request() {
    let server = spawn(response("200 OK", &[], "reached")).await;
    let transport = HttpTransport::new().expect("transport");

    for header in [
        "Host",
        "host",
        "Content-Length",
        "Transfer-Encoding",
        "Connection",
        "Upgrade",
        "Proxy-Authorization",
        "Proxy-Connection",
    ] {
        let error = transport
            .request(
                &server.acl("hue"),
                "hue",
                &HttpRequest {
                    method: "GET".into(),
                    url: server.url("/x"),
                    headers: [(header.to_owned(), "evil.example.com".to_owned())]
                        .into_iter()
                        .collect(),
                    body: None,
                    timeout_ms: Some(2_000),
                },
            )
            .await
            .expect_err(&format!("{header} should be refused"));
        assert_eq!(
            error.kind,
            ErrorKind::CapabilityDenied,
            "{header} produced the wrong kind: {error:?}"
        );
        assert!(
            error.message.contains(header),
            "{header} denial should name the header: {}",
            error.message
        );
    }
    assert_eq!(server.hits(), 0);
}

#[tokio::test]
async fn a_disallowed_method_is_refused_before_the_request() {
    let server = spawn(response("200 OK", &[], "reached")).await;
    let transport = HttpTransport::new().expect("transport");

    for method in ["CONNECT", "TRACE", "OPTIONS", "HEAD"] {
        let error = transport
            .request(
                &server.acl("hue"),
                "hue",
                &HttpRequest {
                    method: method.to_owned(),
                    url: server.url("/x"),
                    headers: Default::default(),
                    body: None,
                    timeout_ms: Some(2_000),
                },
            )
            .await
            .expect_err(&format!("{method} should be refused"));
        assert_eq!(error.kind, ErrorKind::CapabilityDenied);
    }
    assert_eq!(server.hits(), 0);
}

/* -------------------------------------------------------------------------- */
/* Failure modes                                                              */
/* -------------------------------------------------------------------------- */

#[tokio::test]
async fn a_timeout_is_a_retryable_transport_error_naming_the_budget() {
    let server = spawn(Behaviour::Silent).await;
    let transport = HttpTransport::new().expect("transport");

    let error = transport
        .request(
            &server.acl("hue"),
            "hue",
            &HttpRequest {
                method: "GET".into(),
                url: server.url("/api"),
                headers: Default::default(),
                body: None,
                timeout_ms: Some(300),
            },
        )
        .await
        .expect_err("should time out");

    assert_eq!(error.kind, ErrorKind::Transport);
    // The coordinator's backoff reads this; a timeout that says "do not retry"
    // would mark a briefly-slow bridge permanently offline.
    assert_eq!(error.retryable, Some(true));
    assert!(
        error.message.contains("300"),
        "the message should name the budget: {}",
        error.message
    );
    assert_eq!(server.hits(), 1, "the request should have been attempted");
}

#[tokio::test]
async fn a_refused_connection_is_a_retryable_transport_error() {
    // Bind and immediately drop, so the port is almost certainly closed.
    let port = {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        listener.local_addr().expect("addr").port()
    };
    let mut acl = Acl::new();
    acl.grant("hue", &[HostRule::strict(format!("127.0.0.1:{port}"))])
        .expect("grant");

    let transport = HttpTransport::new().expect("transport");
    let error = transport
        .request(&acl, "hue", &get(&format!("http://127.0.0.1:{port}/x")))
        .await
        .expect_err("should fail to connect");

    assert_eq!(error.kind, ErrorKind::Transport);
    assert_eq!(error.retryable, Some(true));
}

/// A hostile or broken device answering with an endless body would otherwise
/// exhaust the app's memory — a denial of service needing no credentials and no
/// allowlist bypass, just one reachable address.
#[tokio::test]
async fn an_oversized_body_is_abandoned_at_the_cap() {
    let server = spawn(Behaviour::Flood(MAX_BODY_BYTES * 2)).await;
    let transport = HttpTransport::new().expect("transport");

    let error = transport
        .request(
            &server.acl("hue"),
            "hue",
            &HttpRequest {
                method: "GET".into(),
                url: server.url("/big"),
                headers: Default::default(),
                body: None,
                timeout_ms: Some(10_000),
            },
        )
        .await
        .expect_err("should refuse the body");

    assert_eq!(error.kind, ErrorKind::Transport);
    // Permanent: a device that answers this way will answer this way again.
    assert_eq!(error.retryable, Some(false));
    assert!(
        error.message.contains(&MAX_BODY_BYTES.to_string()),
        "the message should name the limit: {}",
        error.message
    );
}

#[tokio::test]
async fn a_body_just_under_the_cap_is_accepted() {
    // The other side of the boundary, so the cap is a cap and not a blanket
    // refusal of large-but-legal responses.
    let size = 512 * 1024;
    let server = spawn(Behaviour::Flood(size)).await;
    let transport = HttpTransport::new().expect("transport");

    let result = transport
        .request(
            &server.acl("hue"),
            "hue",
            &HttpRequest {
                method: "GET".into(),
                url: server.url("/big"),
                headers: Default::default(),
                body: None,
                timeout_ms: Some(10_000),
            },
        )
        .await
        .expect("should succeed");

    assert_eq!(result.status, 200);
    assert!(result.body.len() >= size, "got {} bytes", result.body.len());
}

/* -------------------------------------------------------------------------- */
/* TLS policy — needs the internet, so not part of the default run            */
/* -------------------------------------------------------------------------- */

/// Verifying `danger_accept_invalid_certs` end to end needs a server with a bad
/// certificate. Generating one in-process would mean a TLS-terminating test
/// server and two more dev-dependencies (`rcgen`, `tokio-rustls`) to test a
/// setting that is `reqwest`'s to honour, so these two tests use the public
/// badssl.com fixtures instead and are `#[ignore]`d because they need network
/// access.
///
/// Run with:
/// `cargo test -p monkideck-core --test http_policy -- --ignored tls`
///
/// They are a pair on purpose. Either one alone proves nothing: if strict does
/// not reject, the relaxed policy is meaningless because everything is already
/// relaxed; if relaxed does not accept, Hue can never pair.
#[tokio::test]
#[ignore = "requires internet access (badssl.com)"]
async fn tls_strict_rejects_a_self_signed_certificate() {
    let mut acl = Acl::new();
    acl.grant("probe", &[HostRule::strict("self-signed.badssl.com")])
        .expect("grant");

    let transport = HttpTransport::new().expect("transport");
    let error = transport
        .request(&acl, "probe", &get("https://self-signed.badssl.com/"))
        .await
        .expect_err("strict policy must reject a self-signed certificate");

    assert_eq!(error.kind, ErrorKind::Transport);
}

#[tokio::test]
#[ignore = "requires internet access (badssl.com)"]
async fn tls_relaxed_accepts_a_self_signed_certificate() {
    let mut acl = Acl::new();
    acl.grant(
        "probe",
        &[HostRule::accept_invalid_cert("self-signed.badssl.com")],
    )
    .expect("grant");

    let transport = HttpTransport::new().expect("transport");
    let result = transport
        .request(&acl, "probe", &get("https://self-signed.badssl.com/"))
        .await
        .expect("the declared relaxed policy must accept a self-signed certificate");

    assert_eq!(result.status, 200);
}

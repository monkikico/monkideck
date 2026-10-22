//! Allowlisted outbound HTTP.
//!
//! # A 4xx is not an error
//!
//! `request` returns `Ok` for *any* completed round-trip, including 401, 404 and
//! 500. Only a failure to complete — DNS, connection refused, timeout, TLS —
//! returns `Err`. This is the contract's rule (`context.ts`) and it exists
//! because only the driver knows what a status means for its device: Hue answers
//! 403 when an application key is revoked, which should prompt re-pairing;
//! Elgato answers 404 for an unknown endpoint, which is a device error. The
//! transport cannot tell those apart and must not try.
//!
//! # Redirects are never followed
//!
//! The plan asked that redirects not be followed across a host boundary the
//! allowlist would have rejected. They are not followed **at all**, which is a
//! stronger guarantee and a much simpler one to be sure of.
//!
//! The alternative was `redirect::Policy::custom` re-checking the ACL per hop.
//! That fails for a structural reason: the policy closure is installed on the
//! `ClientBuilder`, so it cannot see which plugin is making the current request
//! — the clients would have to be per-plugin rather than per-TLS-policy, and the
//! check would live in a callback whose failure mode is a silently-followed hop.
//!
//! With `Policy::none()` a 302 simply comes back as `Ok(302)` and the driver
//! decides. Neither launch device redirects, and a bypass is not merely blocked
//! but unrepresentable.
//!
//! # The client pool
//!
//! `danger_accept_invalid_certs` is a `ClientBuilder` setting, **not** a
//! per-request one. The design doc said "per-request TLS policy"; that is not
//! achievable with `reqwest`, so the policy is per-request *from the caller's
//! point of view* and implemented as two long-lived clients keyed by policy.
//! Connection pooling is preserved, and the lenient client is only ever selected
//! by an ACL rule that declared it.

use std::collections::BTreeMap;
use std::time::Duration;

use reqwest::{Client, Method, redirect};
use serde::{Deserialize, Serialize};

use crate::acl::{Acl, Authorisation, TlsPolicy};
use crate::error::{CoreError, CoreResult};

/// Applied when a caller does not ask for one.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
/// A plugin cannot wait longer than this, whatever it asks for.
pub const MAX_TIMEOUT: Duration = Duration::from_secs(30);
/// Response bodies above this are refused rather than buffered.
///
/// These are LAN devices returning small JSON documents. Without a cap, a
/// hostile or broken device on the network could exhaust the app's memory by
/// answering with an endless body — a denial of service that needs no
/// credentials and no allowlist bypass, just one reachable address.
pub const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

/// The five methods the contract permits.
///
/// An allowlist rather than a passthrough: `CONNECT` would turn the transport
/// into a tunnel, and `TRACE` is a reflection primitive. Neither has any use for
/// a device API.
const ALLOWED_METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/// Headers a plugin may not set.
///
/// `host` is the important one: an allowlisted IP address serving several
/// virtual hosts would happily route a request elsewhere based on a `Host`
/// header the plugin chose, which is host confusion that the ACL cannot see. The
/// rest are request-smuggling and proxy-control primitives that `reqwest` owns
/// and no device API needs.
const FORBIDDEN_HEADERS: [&str; 7] = [
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "proxy-authorization",
    "proxy-connection",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    /// `BTreeMap` rather than `HashMap` so header order is deterministic, which
    /// makes both tests and recorded fixtures stable.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

/// Two clients, one per TLS policy.
pub struct HttpTransport {
    strict: Client,
    lenient: Client,
}

impl HttpTransport {
    pub fn new() -> CoreResult<Self> {
        Ok(Self {
            strict: build_client(false)?,
            lenient: build_client(true)?,
        })
    }

    fn client_for(&self, policy: TlsPolicy) -> &Client {
        match policy {
            TlsPolicy::Strict => &self.strict,
            TlsPolicy::AcceptInvalidCert => &self.lenient,
        }
    }

    /// Perform one request on behalf of `plugin_id`.
    ///
    /// `plugin_id` is supplied by the host and is the only thing the ACL keys
    /// on. There is no field on `HttpRequest` through which a plugin could
    /// influence it.
    pub async fn request(
        &self,
        acl: &Acl,
        plugin_id: &str,
        request: &HttpRequest,
    ) -> CoreResult<HttpResponse> {
        let authorised = acl.authorise(plugin_id, &request.url)?;
        self.dispatch(&authorised, request).await
    }

    /// Perform a request that has **already** been authorised.
    ///
    /// Split out from [`Self::request`] for one specific reason: `Runtime` holds
    /// the `Acl` behind a `std::sync::RwLock`, and a read guard must not be held
    /// across an `.await`. So `Runtime` authorises, drops the guard, and calls
    /// this. A pleasant side effect is that every denial now happens strictly
    /// before any await point.
    ///
    /// Taking an [`Authorisation`] rather than a URL string is what keeps this
    /// safe to expose: the only way to obtain one is from `Acl::authorise`, so a
    /// caller cannot skip the check by calling the "lower-level" method.
    pub async fn dispatch(
        &self,
        authorised: &Authorisation,
        request: &HttpRequest,
    ) -> CoreResult<HttpResponse> {
        let method = normalise_method(&request.method)?;
        let timeout = clamp_timeout(request.timeout_ms);

        let mut builder = self
            .client_for(authorised.tls)
            // The parsed URL from the ACL, never the caller's string: what was
            // checked is what gets requested.
            .request(method, authorised.url.clone())
            .timeout(timeout);

        for (name, value) in &request.headers {
            let lowered = name.to_ascii_lowercase();
            if FORBIDDEN_HEADERS.contains(&lowered.as_str()) {
                return Err(CoreError::capability_denied(format!(
                    "header {name:?} may not be set by a plugin"
                )));
            }
            builder = builder.header(name, value);
        }

        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
        }

        let response = builder
            .send()
            .await
            .map_err(|cause| map_send_error(&cause, timeout))?;

        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    value.to_str().unwrap_or_default().to_owned(),
                )
            })
            .collect();

        let body = read_capped_body(response).await?;

        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

fn build_client(accept_invalid_certs: bool) -> CoreResult<Client> {
    Client::builder()
        // See the module docs: not following redirects makes an ACL bypass via
        // 302 unrepresentable rather than merely checked for.
        .redirect(redirect::Policy::none())
        // Every request goes to a device on the LAN. A proxy is never correct
        // here, and one inherited from the environment would be an exfiltration
        // path. The `system-proxy` feature is also disabled in Cargo.toml; this
        // is the belt to that braces, so a future default change cannot
        // reintroduce it silently.
        .no_proxy()
        .danger_accept_invalid_certs(accept_invalid_certs)
        .build()
        .map_err(|cause| CoreError::contract(format!("could not build an HTTP client: {cause}")))
}

fn normalise_method(method: &str) -> CoreResult<Method> {
    let upper = method.to_ascii_uppercase();
    if !ALLOWED_METHODS.contains(&upper.as_str()) {
        return Err(CoreError::capability_denied(format!(
            "method {method:?} is not permitted; allowed methods are {}",
            ALLOWED_METHODS.join(", ")
        )));
    }
    Method::from_bytes(upper.as_bytes())
        .map_err(|_| CoreError::contract(format!("method {method:?} is not a valid HTTP method")))
}

fn clamp_timeout(requested_ms: Option<u64>) -> Duration {
    match requested_ms {
        None => DEFAULT_TIMEOUT,
        Some(0) => DEFAULT_TIMEOUT,
        Some(ms) => Duration::from_millis(ms).min(MAX_TIMEOUT),
    }
}

/// Read the body with a hard ceiling.
///
/// Streamed chunk by chunk rather than via `bytes()`, so an endless response is
/// abandoned at the cap instead of being fully buffered first — the cap has to
/// be enforced while reading to be worth anything.
async fn read_capped_body(mut response: reqwest::Response) -> CoreResult<String> {
    let mut buffer: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|cause| {
        CoreError::transport(format!("failed while reading response body: {cause}"))
    })? {
        if buffer.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(CoreError::transport_permanent(format!(
                "response body exceeds the {MAX_BODY_BYTES} byte limit"
            )));
        }
        buffer.extend_from_slice(&chunk);
    }
    String::from_utf8(buffer).map_err(|_| {
        // Kept permanent: a device that answers with non-text will do so again.
        CoreError::transport_permanent("response body is not valid UTF-8".to_owned())
    })
}

/// Map a `reqwest` failure onto the taxonomy, preserving retryability.
///
/// The coordinator's backoff reads `retryable`, so the distinction between "the
/// bridge is asleep" and "this request can never work" is load-bearing rather
/// than cosmetic.
fn map_send_error(cause: &reqwest::Error, timeout: Duration) -> CoreError {
    if cause.is_timeout() {
        return CoreError::transport(format!("request timed out after {}ms", timeout.as_millis()));
    }
    if cause.is_connect() {
        // Covers connection refused, unreachable host, and TLS handshake
        // failure — including a certificate a strict policy rejected, which is
        // the one a Hue user will actually hit if the policy is misdeclared.
        return CoreError::transport(format!("could not connect: {}", chain(cause)));
    }
    if cause.is_builder() || cause.is_request() {
        return CoreError::transport_permanent(format!("malformed request: {}", chain(cause)));
    }
    CoreError::transport(format!("request failed: {}", chain(cause)))
}

/// Flatten the error's source chain.
///
/// `reqwest`'s own `Display` is usually just "error sending request"; the useful
/// detail (the TLS or DNS reason) is one or two sources down. Header values are
/// never part of an error, so this cannot leak a Hue application key.
fn chain(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = std::error::Error::source(error);
    while let Some(current) = source {
        parts.push(current.to_string());
        source = current.source();
    }
    parts.join(": ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeouts_are_clamped_to_the_ceiling() {
        assert_eq!(clamp_timeout(None), DEFAULT_TIMEOUT);
        assert_eq!(clamp_timeout(Some(0)), DEFAULT_TIMEOUT);
        assert_eq!(clamp_timeout(Some(250)), Duration::from_millis(250));
        assert_eq!(clamp_timeout(Some(u64::MAX)), MAX_TIMEOUT);
        assert_eq!(clamp_timeout(Some(60_000)), MAX_TIMEOUT);
    }

    #[test]
    fn methods_are_an_allowlist() {
        for method in ["GET", "post", "Put", "PATCH", "delete"] {
            assert!(normalise_method(method).is_ok(), "should allow {method:?}");
        }
        for method in ["CONNECT", "TRACE", "OPTIONS", "HEAD", "", "GET /x"] {
            assert!(normalise_method(method).is_err(), "should deny {method:?}");
        }
    }

    #[test]
    fn both_clients_build() {
        assert!(build_client(false).is_ok());
        assert!(build_client(true).is_ok());
    }
}

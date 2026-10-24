# Settings backup and sync: common practice, and what it would take — 2026-10-24

This report explores how MonkiDeck could let a user keep their settings safe and use them on another machine: an export file, a web service with sign-in, or both. It looks at how established apps do this, draws out the patterns they share, and lists what the codebase would need. It is exploration, not a design. Section 8 lists the decisions to make first.

**The short answer.** The common practice is a sequence, not a choice:

1. **One portable, versioned document** is the unit of everything. The rooms design already defines it (`SettingsDocument`), and the same document is what a file holds and what an API stores.
2. **A file export comes first.** It is plain JSON. When it must carry secrets it is encrypted, and encryption is what makes it "binary", not a custom format.
3. **The server, when there is one, stores encrypted blobs it cannot read.** Merging happens on the client. Most of the apps surveyed that hold personal data work this way.
4. **Sign-in uses the system browser** with OAuth 2.0 and PKCE, and tokens live in the OS keychain.

For MonkiDeck specifically, the recommended order is file export, then "bring your own storage" sync through a folder the user already syncs (OneDrive, Dropbox, iCloud Drive), then a hosted API as one more place to put the same encrypted blob. Each step reuses the previous one, and the first two need no server at all.

---

## 1. What "settings" are, in this app

Not everything the app stores should travel, and the pieces differ in sensitivity.

| Data                  | Where it lives today                                           | Portable?                                                                                                                                                                                               | Sensitivity                                                                                           |
| --------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Settings document** | `host.json`, key `settings` (v0.1 task 3; rooms, scenes later) | **Yes.** Designed for it: UUIDs, per-record `revision`, `updatedAt`, tombstones, `installationId`.                                                                                                      | Device `uid`s are hardware-derived (serials, bridge IDs). The design already lists them as sensitive. |
| **Connections**       | `host.json`, key `connections`                                 | **Partly.** The record is a plugin id, a driver id, a label and the opaque `config` the plugin's form collected, typically an IP address. On the same LAN it is reusable; on another network it is not. | LAN addresses: personal, not secret.                                                                  |
| **Plugin store**      | `plugins/{id}.json`, one file per plugin                       | Plugin-specific. Hue keeps an address → bridge-ID record for its identity check.                                                                                                                        | Hardware identifiers.                                                                                 |
| **Secrets**           | OS keychain, namespaced per plugin                             | **Only under end-to-end encryption.** The Hue application key authorises the bridge for anyone who holds it.                                                                                            | Credential.                                                                                           |
| **Theme preference**  | `localStorage`, key `monkideck.theme`                          | Trivial; per machine is fine.                                                                                                                                                                           | None.                                                                                                 |

Two consequences follow. A **settings backup** (document only) is the safe default and can be a readable file. A **full backup** (connections, plugin stores and secrets as well) is the thing that lets a second machine on the same LAN control the lights without re-pairing, and it must always be encrypted with a key we never see. The Hue key is bound to the bridge, not to the machine, so carrying it is what makes a full restore work without pressing the link button again.

---

## 2. How established apps do it

| App                       | Where data goes                                                                         | Who can read it on the server                                                        | Secrets                             | Conflicts                                                     | Export file                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **VS Code Settings Sync** | Microsoft's service, signed in with a GitHub or Microsoft account                       | The service                                                                          | Not synced                          | Prompt: accept local, accept remote, or show a diff and merge | Profiles export to a file or a GitHub Gist                                                                                                                   |
| **Obsidian Sync**         | Obsidian's service                                                                      | **Nobody.** AES-256-GCM, key from a user password via scrypt; independently audited  | Whatever is in the vault, encrypted | Per-file versions                                             | The vault is already files                                                                                                                                   |
| **Joplin**                | A **sync target**: local folder, Dropbox, OneDrive, WebDAV, S3, Nextcloud, Joplin Cloud | Nobody, if E2EE is on                                                                | Encrypted before upload             | Per-item                                                      | JEX archive                                                                                                                                                  |
| **Firefox Sync**          | Mozilla's service                                                                       | **Nobody.** Keys derived from the account key `kB` with HKDF; one key per collection | Passwords sync, encrypted           | Per-record                                                    | n/a                                                                                                                                                          |
| **Bitwarden**             | Bitwarden's service                                                                     | Nobody                                                                               | Everything, encrypted               | Per-item                                                      | JSON, with two encrypted variants: **account-restricted** (only that account can open it) and **password-protected** (portable, key derived from a password) |
| **Home Assistant**        | Local file, Home Assistant Cloud, or a network share                                    | Nobody. Nabu Casa does not hold the key                                              | The whole config, encrypted         | Whole-backup restore                                          | Archive encrypted with a key the app shows once as an **emergency kit**; v3 uses Argon2id and XChaCha20-Poly1305, audited by Trail of Bits                   |

The patterns that repeat:

- **The server is blind by default.** Of the six, only VS Code lets the service read the data, and it syncs no credentials. Every app that holds anything personal encrypts on the device and treats the server as storage.
- **The user holds the key, and the app says so plainly.** Obsidian cannot recover a password; Nabu Casa cannot recover a lost emergency kit. That trade is accepted and documented, not hidden.
- **Export files are JSON.** Bitwarden's are JSON even when encrypted. Home Assistant's is an archive because it holds many files. Nobody designs a bespoke binary format; the "binary" cases are encryption or compression applied to JSON.
- **Conflicts are per record with a visible fallback.** Records carry revisions and tombstones; last-writer-wins is the automatic rule, and a prompt appears only when that rule cannot decide, as in VS Code's first-time link.
- **Storage is an abstraction.** Joplin's sync target needs four operations: read, write, delete, list. That is what lets the same code back a local folder, a cloud drive and a hosted service.
- **Sign-in for a desktop app happens in the browser.** RFC 8252 is the IETF best practice: the app opens the system browser, uses the authorization code flow with PKCE, and receives the code on a loopback address such as `http://127.0.0.1:{port}`. Native apps are public clients, so PKCE is required. Tokens then live in the OS keychain.

---

## 3. Three shapes for MonkiDeck

| Shape                                   | What the user gets                                                                                                       | Server?       | New risk we carry                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------- | ------------------------------------------------------------------ |
| **A. Export and import a file**         | A backup they keep wherever they like. Move to a new machine by hand.                                                    | No            | None                                                               |
| **B. A plus a "remote" they own**       | Point the app at a folder (OneDrive, Dropbox, iCloud Drive, a NAS share). Every machine using that folder stays in step. | No            | None. The cloud drive is theirs                                    |
| **C. B plus a hosted API with sign-in** | Sign in on any machine and the settings arrive.                                                                          | **Yes**, ours | Running a service: uptime, costs, accounts, data-protection duties |

**Recommendation: A, then B, then C, with the same document and the same encryption throughout.** B is the step most small open-source desktop apps stop at, because it gives multi-machine use with no account and no server, and because a hosted API added later is one more remote behind the same interface. C is a product decision as much as an engineering one; section 7 lists what running it entails.

---

## 4. The document and the file

### The backup envelope

One envelope, whatever the destination:

```ts
type BackupEnvelope = {
  format: "monkideck-backup";
  formatVersion: 1;
  createdAt: string; // ISO 8601
  appVersion: string;
  installationId: string;
  kind: "settings" | "full";
  payload: {
    settings: SettingsDocument;
    connections?: StoredConnection[]; // "full" only
    plugins?: Record<
      string,
      { store: Record<string, JsonValue>; secrets?: Record<string, string> }
    >; // "full" only
  };
};
```

`kind: "settings"` is written as plain, pretty-printed JSON, readable and diffable. `kind: "full"` is **never written in the clear**; the export code refuses rather than offering a checkbox. The import side validates with zod, applies the same rules as the connections store (a newer `formatVersion` is refused, not overwritten; an unreadable record is kept and reported), and runs `findSerialisationProblem` over the payload.

### Encryption

Two credible choices, both with Rust crates and both audited designs:

| Option                                               | How                                                                              | For                                                                                                                                                                       | Against                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **age** (age-encryption.org/v1)                      | Passphrase via scrypt, or an X25519 key; ChaCha20-Poly1305 payload. `age` crate. | A published format with independent implementations (`age`, `rage`). **A user can decrypt our file without our app**, which is what a backup is for. Small and pure Rust. | scrypt rather than Argon2id for passphrases                 |
| **libsodium secretstream** (Home Assistant's choice) | Argon2id key derivation, XChaCha20-Poly1305 streaming AEAD.                      | Argon2id; streaming suits large files; Trail of Bits audited this exact use.                                                                                              | Our own container format, so only our app can open the file |

**Recommendation: age.** A backup that can be opened by a standard tool when the app is gone is worth more than the difference between scrypt and Argon2id at these file sizes. The key question is bigger than the cipher, and it is next.

### Who holds the key

| Model                                                                                         | Example                                       | User experience                                                  | Failure mode                                                                             |
| --------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Passphrase** the user chooses, key derived from it                                          | Obsidian, Bitwarden password-protected export | Familiar. Must be typed on every new machine.                    | Weak passphrases; forgotten passphrases are unrecoverable                                |
| **Random key** generated by the app, shown once as a recovery kit, kept in the local keychain | Home Assistant                                | Nothing to invent. Save the kit once, paste it on a new machine. | A lost kit is unrecoverable; the app must say so clearly                                 |
| **Account-derived key** from the sign-in credential                                           | Firefox Sync                                  | Invisible: signing in is enough.                                 | Needs an identity provider that exposes key material, and ties encryption to the account |

**Recommendation: the random recovery key.** It is as strong as the cipher allows, it needs no password policy, and it works identically for a file on a USB stick, a folder on OneDrive and a hosted API. The hosted API can later offer account-derived keys as a convenience without changing the file format, because age supports more than one recipient per file.

### The sensitive-field transform becomes unnecessary

The rooms design asks the sync layer to hash hardware-derived `uid`s with a per-account key before anything leaves the machine. That protects against a server that can read the document. If the server is blind, which section 2 argues it should be, the transform has nothing left to protect against and can be dropped. For a `kind: "settings"` file the user keeps, the raw `uid`s are the user's own data; the export dialog should say the file identifies their devices, and leave it at that.

---

## 5. Remotes and sync

### The remote interface

Joplin's four operations, with the blob as the unit:

```ts
type Remote = {
  read(): Promise<Result<{ blob: Uint8Array; etag: string } | null>>;
  write(blob: Uint8Array, ifMatch: string | null): Promise<Result<{ etag: string }>>;
};
```

A folder remote implements `etag` with the file's modification time and size, and `ifMatch` with a rename-over-temp write. An HTTP remote maps straight onto `ETag` and `If-Match` (RFC 7232), with a `412 Precondition Failed` meaning "someone else wrote first; pull and merge again".

### The merge

```mermaid
sequenceDiagram
    participant L as Local store
    participant S as Sync (host)
    participant R as Remote (folder or API)

    S->>R: read()
    R-->>S: blob + etag
    Note over S: decrypt with the local key<br/>(a wrong key fails here, loudly)
    S->>L: load local document
    Note over S: per record: higher revision wins;<br/>equal → later updatedAt;<br/>equal → installationId as tiebreak;<br/>tombstones win over absent records
    S->>L: write merged document
    Note over S: keep a local backup of the previous document (VS Code does)
    S->>R: write(encrypt(merged), ifMatch: etag)
    alt 412 Precondition Failed
        R-->>S: someone wrote in between
        S->>R: read() and merge again
    else 200
        R-->>S: new etag
    end
```

Per-record last-writer-wins is enough for rooms and scenes. The records are small, edits are rare, and two machines editing the same room within the same second is a corner the design already accepts. What makes it safe is what the rooms design already built: globally unique ids, per-record revisions and tombstones. Without tombstones, a machine that was offline during a delete would resurrect the room on its next sync.

### When to sync

On launch, after any local change (debounced, a few seconds), and on a manual "Sync now". No background daemon: the app syncs when it runs. A folder remote has no push, so there is nothing else to do; an API remote could add one later and does not need it.

---

## 6. The hosted API, if it is built

### Shape

The blind-server model makes the API small:

| Endpoint                 | Purpose                                                              | What the server learns                                      |
| ------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------- |
| `GET /v1/vault`          | Returns the blob and its `ETag`; `304` with `If-None-Match`          | When the client last looked                                 |
| `PUT /v1/vault`          | Replaces the blob; requires `If-Match`; answers `412` on a stale tag | Blob size, write time, `installationId` if sent as a header |
| `GET /v1/vault/versions` | Optional: the last N blobs, for "restore the version from Tuesday"   | Nothing extra                                               |
| `DELETE /v1/account`     | Required if we hold anyone's data: delete everything and confirm     | n/a                                                         |

The server stores an opaque blob per account. It cannot read room names, device identifiers or anything else. That is the single biggest reduction in what running the service costs us in duty of care.

### Sign-in

RFC 8252, applied to Tauri:

```mermaid
sequenceDiagram
    participant App as MonkiDeck
    participant B as System browser
    participant IdP as Identity provider
    participant Core as core (Rust)

    App->>Core: start loopback listener on 127.0.0.1:{port}
    App->>B: open authorize URL (code + PKCE challenge, redirect = loopback)
    B->>IdP: user signs in (GitHub, Google, email link…)
    IdP->>B: redirect to http://127.0.0.1:{port}/callback?code=…
    B->>Core: GET /callback
    Core-->>B: "You can close this tab"
    Core->>IdP: exchange code + PKCE verifier for tokens (server-side, in Rust)
    IdP-->>Core: access + refresh token
    Core->>Core: refresh token → keychain, host namespace
    Core-->>App: signed in
```

We should not run our own password database. An identity provider (any of the usual hosted ones, or a self-hosted one) gives sign-in with GitHub, Google and email links, plus the OAuth endpoints, and leaves us holding only a user id. The loopback listener and the token exchange belong in Rust, next to the keychain, so the webview never sees a token. `tauri-plugin-oauth` does the listener, or it is a short piece of code in `core`; `tauri-plugin-opener` opens the browser.

---

## 7. Gaps in the current codebase

| #   | Gap                                                                                                                                                                                                                                                                                                                                    | Needed for | Where checked                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------- |
| S1  | **No `installationId` yet.** It arrives with the settings document in v0.1 task 3. Nothing to add; it just has to land first.                                                                                                                                                                                                          | A          | `docs/plans/2026-10-24-monkideck-v0.1-plan.md`                       |
| S2  | **The host cannot write or read arbitrary files.** `core`'s store is key-value under the app-data root. Export and import need a save/open dialog (`tauri-plugin-dialog`) and two commands, `backup_write(path, bytes)` and `backup_read(path)`, gated by the host token. Both are new Tauri permissions and must be deliberate.       | A          | `core/src/transport/store.rs`, `src-tauri/capabilities/default.json` |
| S3  | **No cryptography in `core`.** Add the `age` crate (or libsodium) and expose `backup_encrypt` / `backup_decrypt` to the host. WebCrypto in the webview has no scrypt or Argon2, so this cannot live in TypeScript.                                                                                                                     | A (full)   | `core/Cargo.toml`                                                    |
| S4  | **The host has no secrets namespace.** The host token reaches `host_store_*` only. The recovery key and, later, the refresh token need a keychain slot no plugin can read: `host_secret_get/set/delete`, mirroring the plugin path.                                                                                                    | A (full)   | `core/src/runtime.rs` (`host_token`), `src-tauri/src/commands.rs`    |
| S5  | **A full backup cannot enumerate a plugin's secrets.** The keychain is looked up by name; nothing lists what a plugin stored. `core` would need to record the secret keys each plugin writes. The same gap blocks clean uninstall in the third-party plugins report (G11), so one fix serves both.                                     | A (full)   | `core/src/transport/secrets.rs`                                      |
| S6  | **Restoring a connection on another machine is unverified.** A restored Hue connection carries an IP and relies on a keychain key; a restored Elgato connection is an IP. On the same LAN both should reconnect through `restoreConnections` unchanged. On a different network the user re-adds them. This needs a test, not new code. | A (full)   | `packages/host/src/connections/restore.ts`                           |
| S7  | **No file-watching or folder access for a folder remote.** Reading and writing one file in a user-chosen folder is S2 again, plus persisting the chosen path in the host store. Watching the folder for changes is optional; sync-on-launch and after local edits is enough.                                                           | B          | as S2                                                                |
| S8  | **The host has no outbound HTTP.** Only plugins have HTTP, through their own ACL grants and tokens. The API remote needs a host-level grant: one origin, strict TLS, authorised by the host token. It should reuse the existing `Acl` with a host entry rather than a second path.                                                     | C          | `core/src/acl.rs`, `core/src/runtime.rs`                             |
| S9  | **No loopback listener, no browser opener.** Sign-in needs `tauri-plugin-opener` (or shell) to open the browser, and a listener in Rust for the redirect. Each adds a Tauri permission.                                                                                                                                                | C          | `src-tauri/Cargo.toml`                                               |
| S10 | **The CSP needs no change.** All network traffic goes through Rust, so `connect-src` stays as it is. Worth stating because it is the first thing someone would reach for.                                                                                                                                                              | C          | `src-tauri/tauri.conf.json`                                          |
| S11 | **Running a service is new ground for the project.** Hosting and its cost, an identity provider account, a privacy notice, a deletion endpoint, backups of the server, and an incident plan. A blind server shrinks every one of these but removes none.                                                                               | C          | n/a                                                                  |

Two things the codebase already does right, and should keep doing: secrets never enter `host.json` or the settings document (the split happens in `splitValues` before a record is written), and every document carries a schema version from its first commit, so an import from an older app version has a defined path.

### Does this work on macOS?

Yes, and moving settings between a Windows machine and a Mac is the main case for it. Nothing in the design is platform-specific:

- **The file and the blob are platform-neutral.** JSON inside an `age` envelope reads the same everywhere, and `age` is pure Rust. A full backup made on Windows restores on a Mac on the same LAN, because connections hold IP addresses and the Hue key is bound to the bridge, not the machine.
- **The keychain backend is already there.** `keyring` 4.1.6's default `v1` feature enables `apple-native-keyring-store/keychain` alongside the Windows and Linux stores (checked in `Cargo.lock` and the crate's own `Cargo.toml`). The comment in `Cargo.toml` and CLAUDE.md saying macOS "needs `apple-native-keyring-store` adding" is out of date. The 2560-byte limit is Windows-only; macOS Keychain items are larger, so the mock's mirrored limit stays the conservative one.
- **Folder remotes map directly.** iCloud Drive is `~/Library/Mobile Documents/com~apple~CloudDocs`, and Dropbox and OneDrive are ordinary folders. `tauri-plugin-dialog` gives the same save and open dialogs.
- **Sign-in works the same**, and macOS is friendlier to the alternative: a custom URL scheme registered in `Info.plist` via `tauri-plugin-deep-link` is reliable there, where on Windows the loopback listener is the dependable option. Supporting both costs little.

Two macOS-specific points to plan for, neither of them a blocker:

- **Keychain access is tied to the code signature.** macOS identifies the app that owns a keychain item by its signing identity. An unsigned development build is identified by its binary, so every rebuild looks like a different app and triggers an "app wants to access key" prompt, or a denial. A stable signing identity (an Apple Developer ID, even for direct distribution) is what makes keychain use smooth. For Gatekeeper, the same identity plus notarization is what lets a downloaded `.dmg` open without a warning.
- **The App Store, if ever, changes the file rules.** A sandboxed Mac App Store build may only read files the user picked in a dialog, kept across launches through security-scoped bookmarks, and must offer Sign in with Apple if it offers any other third-party sign-in. Direct distribution has neither constraint. This report assumes direct distribution.

The app itself has not yet been built or run on a Mac; this section covers the design, not a port. How to build for macOS, Linux and the Raspberry Pi, and what each needs, is in `docs/reports/2026-10-24-platforms-macos-linux-raspberry-pi.md`.

---

## 8. Decisions open

1. **Blind server, yes or no?** The recommendation is yes: the API stores encrypted blobs only. The cost is that the server can never offer a web view of your settings, and that a lost key is a lost backup.
2. **Key custody.** A random recovery key shown once (recommended), a user passphrase, or both.
3. **Does a "full" backup exist in the first version?** It is the one that avoids re-pairing, and it is the one that needs S3–S6. A settings-only file needs only S2.
4. **B before C?** A folder remote gives multi-machine use with no server. If the goal is "simply keep it safe", B may be the end state.
5. **If C, which identity provider**, and who pays for hosting.
6. **Drop the keyed-hash transform** from the rooms design, on the grounds in section 4.

---

## 9. Suggested order

| Step                               | Delivers                                                                                     | Gaps   | Size                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------- | ------ | ---------------------------------- |
| **1 — Settings export and import** | Plain JSON `kind: "settings"` file, save and open dialogs, validation and reporting          | S1, S2 | Days, after v0.1 task 3            |
| **2 — Encrypted full backup**      | `age` in `core`, recovery key in the host keychain slot, secret enumeration, `kind: "full"`  | S3–S6  | A week; a logbook entry of its own |
| **3 — Folder remote**              | The `Remote` interface, the merge, a folder path in settings, sync on launch and after edits | S7     | Days                               |
| **4 — Hosted API**                 | Host HTTP grant, sign-in, the four endpoints, an identity provider, the service itself       | S8–S11 | A plan of its own                  |

Steps 1 and 2 are worth doing regardless of whether 3 and 4 ever happen: a backup that survives a reinstall is the baseline a user expects from an app that holds pairing credentials.

---

## 10. Sources

**Code read for this report:** `packages/host/src/connections/{schema,store,restore}.ts`, `packages/host/src/transport/host-store.ts`, `packages/ui/src/theme/theme.ts`, `packages/plugins/hue/src/pairing.ts`, `core/src/runtime.rs`, `core/src/transport/{store,secrets}.rs`, `src-tauri/capabilities/default.json`, `src-tauri/tauri.conf.json`.

**Earlier project documents:** `docs/plans/2026-10-24-rooms-design.md` §4 (the settings document and what makes it sync-ready); `docs/plans/2026-10-24-monkideck-v0.1-plan.md` task 3; `docs/knowledges/2026-08-29-connection-persistence.md`; `docs/reports/2026-10-24-third-party-plugins.md` (G11, secret enumeration).

**External sources:**

- OAuth for desktop apps: [RFC 8252, OAuth 2.0 for Native Apps](https://datatracker.ietf.org/doc/rfc8252/) (system browser, PKCE required, loopback redirects); Aaron Parecki's [2024 summary of native-app OAuth](https://aaronparecki.com/2024/04/11/23/2024-04-11%20OSW%20Native%20Apps%20Presented.pdf); Zoom's [PKCE loopback note](https://developers.zoom.us/changelog/platform/pkce-loopback/) as a worked example of the listener pattern.
- Tauri: [tauri-plugin-oauth](https://docs.rs/tauri-plugin-oauth) (loopback listener; its docs note the listener is unauthenticated and URL verification is the app's job).
- VS Code: [Settings Sync](https://code.visualstudio.com/docs/configure/settings-sync) (accept local, accept remote, or merge in a diff; local backups kept while syncing).
- Obsidian: [Sync security and privacy](https://obsidian.md/help/sync/security) (AES-256-GCM, scrypt, no password recovery, audited).
- Joplin: [Synchronisation](https://joplinapp.org/help/apps/sync/) and the [sync spec](https://joplinapp.org/help/dev/spec/sync) (sync targets as drivers with read, write, delete and list).
- Firefox Sync: Mozilla's [new Sync protocol](https://blog.mozilla.org/warner/?p=209) post and the [extension-storage design doc](https://wiki.mozilla.org/Special:MobileDiff/1149975) (keys derived from `kB`, one key per collection).
- Bitwarden: [Encrypted exports](https://bitwarden.com/help/encrypted-export) (account-restricted versus password-protected JSON).
- Home Assistant: [Backup emergency kit](https://home-assistant.io/more-info/backup-emergency-kit), [Cloud backups](https://nabucasa.com/config/backups) (Nabu Casa does not hold the key) and [Modernizing encryption of Home Assistant backups](https://www.home-assistant.io/blog/2026/03/26/modernizing-encryption-of-home-assistant-backups/) (SecureTar v3: Argon2id, XChaCha20-Poly1305, Trail of Bits audit).
- age: the [`age` crate](https://docs.rs/crate/age/0.12.1/source/README.md) (age-encryption.org/v1, passphrase via scrypt, compatible with the `age` and `rage` tools).
- Conditional requests: [RFC 7232, HTTP/1.1 Conditional Requests](https://datatracker.ietf.org/doc/html/rfc7232) (`ETag`, `If-Match`, `412 Precondition Failed`).

# Other platforms: macOS, Linux and Raspberry Pi — 2026-10-24

This report covers what it takes to build and run MonkiDeck beyond Windows. It is exploration, not a design. None of it has been tried on the hardware yet; section 7 lists what to verify first and section 8 the decisions to make.

**The short answer.**

- **macOS and desktop Linux are build-and-sign exercises.** `core`, the host, the plugins and the UI contain no platform branches. Each platform needs its toolchain, a bundle, and two checks run on the real thing: the keychain round-trip and the bundle under the shipping security policy.
- **A Raspberry Pi with a desktop is Linux on arm64.** It builds and runs like any other Linux machine, slowly if built on the Pi itself, quickly in CI.
- **A headless Pi is a different product.** Tauri needs a display; without one there is no webview and the app as built cannot start. An always-on Pi "hub" needs a headless shell, which is a project of its own. The cheap way for a Pi to take part today is as the **sync remote** from the settings report: a shared folder, or a self-hosted vault API, with no port at all.

---

## 1. What is already platform-neutral

| Layer                    | Platform ties                                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`                   | None in our code. The crates underneath pick a backend per OS: `keyring` (Credential Manager, Keychain, Secret Service), `reqwest` with rustls (identical TLS everywhere; that was the point of choosing it). |
| `src-tauri`              | Takes the app-data directory from Tauri, which resolves it per OS. No paths of its own.                                                                                                                       |
| `packages/host`          | Runs in a bare Node process by design (CLAUDE.md invariant 20).                                                                                                                                               |
| `packages/plugins/*`     | Talk to devices through `ctx`; nothing else.                                                                                                                                                                  |
| `packages/ui`            | React and Radix. The one thing that varies is the **webview engine**: WebView2 (Chromium) on Windows, WKWebView (Safari's engine) on macOS, WebKitGTK on Linux.                                               |
| `scripts/`, `.githooks/` | `scan-secrets.sh` runs under `sh`. `install-hooks.mjs` already re-applies the executable bit, which is what makes the hooks work on Linux and macOS when authored on Windows.                                 |

A search for `cfg(target_os`, `cfg(windows`, `process.platform` and `win32` across `core/`, `src-tauri/`, `packages/` and `apps/` finds nothing in code. What changes per platform is the toolchain, the bundle, the signing story and the webview, which is what the rest of this report is about.

---

## 2. macOS

**The build runs on a Mac**, or a macOS CI runner. Tauri does not cross-compile from Windows to macOS.

### Setup, once

```bash
xcode-select --install                    # compiler, linker, codesign
brew install cmake                        # aws-lc-sys, as on Windows
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
corepack enable                           # the pinned pnpm; Node 22+ assumed
```

### Build

```bash
git clone https://github.com/monkikico/monkideck.git && cd monkideck
pnpm install
pnpm tauri dev                            # run it; see section 7 for what to look at
pnpm tauri build                          # for the Mac's own architecture
```

| Output                                            | What it is                     |
| ------------------------------------------------- | ------------------------------ |
| `target/release/bundle/macos/MonkiDeck.app`       | The app bundle                 |
| `target/release/bundle/dmg/MonkiDeck_0.1.0_*.dmg` | The disk image people download |

One download for both Apple Silicon and Intel:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
pnpm tauri build --target universal-apple-darwin   # under target/universal-apple-darwin/release/bundle/
```

### Signing decides whether anyone else can open it

- **Unsigned:** the `.app` runs on the Mac that built it. A downloaded copy is blocked by Gatekeeper until the user right-clicks → Open or clears the quarantine attribute. On Apple Silicon, setting `bundle.macOS.signingIdentity` to `"-"` makes Tauri sign ad hoc so the app at least launches.
- **Signed and notarized:** needs the Apple Developer Program (US$99 a year) and a "Developer ID Application" certificate. Before `pnpm tauri build`, set `APPLE_SIGNING_IDENTITY` (the certificate's name from `security find-identity -v -p codesigning`), or in CI `APPLE_CERTIFICATE` as base64 with `APPLE_CERTIFICATE_PASSWORD`. For notarization, `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID`, or an App Store Connect API key through `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_PATH`. Tauri signs, notarizes and staples in one build.

A stable signing identity also fixes keychain behaviour: macOS identifies the app that owns a keychain item by its signature, so an unsigned build that is rebuilt looks like a different app and prompts, or is denied. The settings report covers this in its macOS section.

### Before the first build

- **`bundle.macOS.minimumSystemVersion`** defaults to 10.13, which overpromises: the theme uses `light-dark()`, which Safari's engine supports from macOS 14.5. Set it to the oldest version actually tested.
- **The keychain backend is already in.** `keyring` 4.1.6's default `v1` feature enables `apple-native-keyring-store/keychain`. The comments in `Cargo.toml` and CLAUDE.md that say it needs adding are out of date.
- `icon.icns` is already in `src-tauri/icons/`.

---

## 3. Linux (x86_64 desktop)

### Setup, once (Debian 12 or Ubuntu 22.04 and later)

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev cmake
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
corepack enable
```

That is Tauri's own prerequisite list plus `cmake` for `aws-lc-sys`. The appindicator package only matters once the tray lands in phase 1. Tauri 2 needs **WebKitGTK 4.1**; Debian 12 and Ubuntu 22.04 both ship it, which is why they are the baseline. Build on the oldest base you intend to support, since the bundle links against that system's libraries.

### Build

```bash
pnpm install && pnpm tauri build
```

| Output                                      | What it is                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| `target/release/bundle/deb/*.deb`           | Debian and Ubuntu package. Declares its WebKitGTK and GTK dependencies.     |
| `target/release/bundle/rpm/*.rpm`           | Fedora and openSUSE package.                                                |
| `target/release/bundle/appimage/*.AppImage` | Runs anywhere, no install. Needs the AppImage tooling on the build machine. |

No signing is required to run any of them. Repositories and stores (Flathub, a PPA) are a later distribution question.

### What differs on Linux

- **The keychain is Secret Service over D-Bus**, provided by GNOME Keyring or KWallet. A normal desktop session has one. Without it, `secret_set` fails and the app says so, which is the right behaviour, but it means Hue pairing cannot complete on a machine with no keyring daemon. Section 4 returns to this, because the Raspberry Pi is where it bites.
- **WebKitGTK is the laggard of the three engines.** The Vite config already says so. Debian 12 receives WebKitGTK updates through security releases, so it is usually recent, but `light-dark()` and the rest of the theme need checking on the version the target distro ships.
- **Wayland and X11** are both handled by GTK; nothing in the app cares which.
- **App data** lives under `~/.local/share/com.monkibusiness.monkideck/`, resolved by Tauri.

---

## 4. Raspberry Pi

"Raspberry Pi" covers two different things, and only the first is a build question.

### 4.1 A Pi with a desktop

A Raspberry Pi 4 or 5 running the 64-bit Raspberry Pi OS Desktop is a Debian arm64 machine with WebKitGTK. Everything in section 3 applies. **Use the 64-bit OS only**; 32-bit `armhf` is not worth supporting, and a Pi Zero or Pi 3 is too slow for the webview to be pleasant.

Three ways to get a build:

| Route                             | How                                                                                                   | Trade-off                                                                                                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Build on the Pi**               | Section 3's commands, on the Pi.                                                                      | Slow. The release profile uses LTO and one codegen unit, and `aws-lc-sys` compiles C. Expect a long first build on a Pi 4; a Pi 5 with 8 GB is tolerable. Add swap on 4 GB models. |
| **Native arm64 CI** (recommended) | GitHub's `ubuntu-24.04-arm` runner, free for public repositories. Same job as the x86_64 Linux build. | Produces a `.deb` for sure. Whether the AppImage tooling works there is unverified; Tauri's docs only describe AppImage on arm64 under QEMU emulation, which is far slower.        |
| **Cross-compile from x86_64**     | Rust target `aarch64-unknown-linux-gnu` plus arm64 WebKitGTK headers.                                 | Can produce a `.deb`; cannot produce an AppImage, per Tauri's docs. More setup than it saves.                                                                                      |

**Ship the `.deb`.** Raspberry Pi OS is Debian, `apt install ./monkideck_0.1.0_arm64.deb` pulls the WebKitGTK dependency, and it avoids the AppImage question entirely.

**The keyring daemon is the thing to check.** Raspberry Pi OS Desktop is a lighter environment than GNOME or KDE, and whether a Secret Service provider is installed and unlocked at login needs confirming on a fresh image. If it is absent, the options are to document `sudo apt install gnome-keyring`, or to add the file-backed secret store described next.

### 4.2 A headless Pi: the always-on hub

This is the use people usually mean: a Pi in a cupboard that keeps the lights automated whether or not a laptop is open. **The app as built cannot do it.** Tauri opens a window; with no display server there is no webview, and the host, the coordinator and every plugin run inside that webview.

What a headless mode would need:

- **A headless shell.** The host already runs in plain Node (invariant 20), so the TypeScript side can run as a Node or Bun process. It would reach `core` through a different adapter, a local socket or a native binding, instead of Tauri IPC. The architecture design's claim that a shell swap is "an adapter rewrite, not a rewrite of the application" is exactly this case, though the adapter is bigger than the hundred lines it estimated once the ACL token handshake is included.
- **A file-backed `SecretStore`.** There is no Secret Service without a login session. `core/src/transport/secrets.rs` already has the `SecretStore` trait with a `KeyringStore` and a `MemoryStore`; a third implementation writing an `0600` file under the app-data directory is the standard answer for daemons (Home Assistant stores its tokens this way). It must be an explicit opt-in for headless installs, never a silent fallback on a desktop.
- **Something to control it with.** No window means the panel is gone. The candidates are phase 2's automation rules (the reason to want a hub at all), a small local HTTP API, or the sync vault from the settings report feeding it rooms and scenes.
- **A systemd unit** for start on boot and restart on failure.

This is a milestone of its own, and it belongs after phase 2 gives a headless process something to do. It is recorded here so the question "can it run on a Pi?" has a precise answer: yes with a desktop, not yet without one.

### 4.3 A Pi as the sync remote, today

The settings report recommends "bring your own storage" sync: the app reads and writes one encrypted blob in a folder. A Pi serving a Samba or NFS share **is** that folder, available to every machine in the house, with no MonkiDeck port needed. If the hosted API is ever built, the same Pi can self-host it. Either way the Pi holds only an encrypted blob.

---

## 5. One CI workflow for all of it

A single GitHub Actions workflow with `tauri-apps/tauri-action` and a matrix:

| Runner             | Target                 | Produces                    | Notes                                    |
| ------------------ | ---------------------- | --------------------------- | ---------------------------------------- |
| `windows-latest`   | default                | `.msi`, NSIS `.exe`         | What ships today, now built the same way |
| `macos-latest`     | `aarch64-apple-darwin` | `.app`, `.dmg`              | Apple Silicon; signing secrets optional  |
| `macos-latest`     | `x86_64-apple-darwin`  | `.app`, `.dmg`              | Intel                                    |
| `ubuntu-22.04`     | default                | `.deb`, `.rpm`, `.AppImage` | Oldest supported base                    |
| `ubuntu-24.04-arm` | default (aarch64)      | `.deb` (AppImage to verify) | Raspberry Pi 4 and 5                     |

All five are free for a public repository. This also answers "do I need to buy a Mac?": not to produce a build, only to run the checks in section 7 by hand. Signing secrets (`APPLE_*`, and Authenticode for Windows later) go in as repository secrets and are absent until there is a certificate.

---

## 6. Gaps

| #   | Gap                                                                                                                                                                                                                    | Platform       | Where                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------------------------------------- |
| P1  | `bundle.macOS.minimumSystemVersion` is unset, so it defaults to 10.13.                                                                                                                                                 | macOS          | `src-tauri/tauri.conf.json`           |
| P2  | Vite's `build.target` is `chrome110` alone. Adding a Safari baseline, e.g. `["chrome110", "safari17"]`, keeps the bundler from emitting syntax WKWebView or WebKitGTK lack. The config's own comment anticipates this. | macOS, Linux   | `apps/desktop/vite.config.ts`         |
| P3  | The `keyring` comments say macOS needs a feature adding; the default already includes it.                                                                                                                              | macOS          | `Cargo.toml`, `CLAUDE.md`             |
| P4  | No handling, or documentation, for a Linux machine with no Secret Service provider. At minimum a clear message; for the Pi, possibly a package recommendation.                                                         | Linux, Pi      | `core/src/transport/secrets.rs`, docs |
| P5  | No file-backed `SecretStore`. Needed only for headless installs; the trait is ready for it.                                                                                                                            | Headless Pi    | `core/src/transport/secrets.rs`       |
| P6  | No headless shell. The host runs in Node, but nothing starts it outside Tauri, and there is no adapter to `core` other than IPC.                                                                                       | Headless Pi    | new                                   |
| P7  | No CI. Every build so far has been local.                                                                                                                                                                              | all            | `.github/workflows/`                  |
| P8  | No platform has had the keychain `--ignored` tests or `docs/manual-smoke.md` check 1 run except Windows.                                                                                                               | macOS, Linux   | `docs/manual-smoke.md`                |
| P9  | No signing on any platform. macOS needs it for a usable download; Windows will need Authenticode or Azure Trusted Signing; Linux needs none to run.                                                                    | macOS, Windows | packaging track                       |
| P10 | The README's prerequisites are Windows-only.                                                                                                                                                                           | docs           | `README.md`                           |

---

## 7. What to verify on the real thing, per platform

In this order, because each one gates the next:

1. `pnpm tauri dev` opens a window and the panel renders with no CSP messages in the console. Check both themes, since the engine differs.
2. `cargo test -p monkideck-core -- --ignored`: the real keychain round-trip on that OS, and the live TLS checks.
3. Add a Key Light by IP and drag a slider. That is real IPC and a real `http_request` on the new platform.
4. Pair the Hue bridge. This is the step that fails if the keychain backend is missing (Linux without Secret Service) or prompting (unsigned macOS build).
5. Quit and relaunch: both connections return with no prompt.
6. `pnpm tauri build`, then run the bundle and repeat step 1 against the shipping CSP (`docs/manual-smoke.md` check 1).

These are the task 15 in-app steps with two additions, and they should be recorded per platform in `docs/manual-smoke.md` when run.

---

## 8. Decisions open

1. **Which Linux bases to support.** Debian 12 and Ubuntu 22.04 are Tauri's baseline; supporting older means an older WebKitGTK and more theme fallbacks.
2. **Minimum macOS version.** 14.5 if `light-dark()` stays; older if the theme grows a fallback.
3. **Raspberry Pi: desktop only, or the headless hub?** Desktop support falls out of Linux arm64 CI. The hub is a milestone and should wait for phase 2 to give it a purpose.
4. **CI before hardware?** The workflow in section 5 produces every bundle without owning a Mac or a Pi. Verification still needs the hardware, or a volunteer with it.
5. **Signing.** Whether and when to join the Apple Developer Program; it is the one platform where an unsigned download is a real obstacle.

---

## 9. Sources

**Code read for this report:** `Cargo.toml`, `Cargo.lock` (keyring 4.1.6 feature resolution), the `keyring` crate's `Cargo.toml` in the local registry, `core/src/transport/secrets.rs`, `src-tauri/tauri.conf.json`, `apps/desktop/vite.config.ts`, `scripts/install-hooks.mjs`; a search for platform branches across `core/`, `src-tauri/`, `packages/` and `apps/`.

**Earlier project documents:** `docs/plans/2026-08-28-monkideck-architecture-design.md` (shell evaluation; "a shell swap is an adapter rewrite"); `docs/reports/2026-10-24-settings-backup-and-sync.md` (the macOS keychain-signing point, the folder remote); `docs/manual-smoke.md` (the in-app steps).

**External sources:**

- [Tauri: macOS Code Signing](https://v2.tauri.app/distribute/sign/macos/) (signing identity, notarization variables, ad-hoc `"-"` identity).
- [Tauri: macOS Application Bundle](https://v2.tauri.app/distribute/macos-application-bundle/) (`minimumSystemVersion` default 10.13; build on a Mac).
- [Tauri: environment variables](https://v2.tauri.app/es/reference/environment-variables/) (`APPLE_*` variables).
- [Tauri: Debian packages](https://v2.tauri.app/distribute/debian/) (WebKitGTK 4.1 baseline on Debian 12 and Ubuntu 22.04; runtime dependencies the `.deb` declares; arm64 via emulated runner; cross-compiling cannot produce an AppImage).
- [Tauri: GitHub Actions pipeline](https://tauri.app/distribute/pipelines/github/) and [tauri-apps/tauri-action](https://github.com/tauri-apps/tauri-action) (the build matrix).
- [tauri-action issue 902](https://github.com/tauri-apps/tauri-action/issues/902) (cross-compiling the `.deb` on standard runners when no AppImage is needed).
- [GitHub: supported runners and hardware](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) and the [January 2025 changelog](https://github.blog/changelog/2025-01-16-linux-arm64-hosted-runners-now-available-for-free-in-public-repositories-public-preview/) (`ubuntu-24.04-arm`, free for public repositories).

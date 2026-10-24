# MonkiDeck

MonkiDeck is a desktop app for controlling the lights on your local network from your computer. Every device family is a **plugin**. Two ship today:

- **Elgato**: Key Light, Key Light Air, Key Light Mini and Light Strip, over their local HTTP API.
- **Philips Hue**: one bridge and every light behind it, over the local CLIP v2 API. It pairs with the bridge's link button, and the key it gets back lives in the OS keychain.

Everything stays on your LAN: no account, no cloud, no telemetry. It runs on Windows today; Linux and macOS come later.

> **Status: pre-release.** v0 is complete. Both drivers have been verified against real hardware, and the control panel, saved connections and keychain storage all work end to end. The plugin contract is at version `0.1` and **will change**. The next milestone (v0.1) adds rooms that can mix devices from any plugin. Plugins are currently built into the app. There is no way yet to load one from outside the repository.

---

## Contents

- [Architecture](#architecture)
- [Running it locally](#running-it-locally)
- [Building a release](#building-a-release)
- [How plugins work](#how-plugins-work)
- [Structure of a plugin](#structure-of-a-plugin)
- [Repository layout](#repository-layout)
- [This is a public repository](#this-is-a-public-repository)
- [Learn more](#learn-more)

---

## Architecture

MonkiDeck is a [Tauri 2](https://v2.tauri.app/) app. The window is a webview running React. The privileged work runs in Rust: talking to the network, the keychain and the disk.

```mermaid
flowchart TB
    subgraph webview["Webview (TypeScript)"]
        app["apps/desktop<br/>wiring + views"]
        ui["packages/ui<br/>React + Radix components"]
        host["packages/host<br/>loader · registry · coordinator · device store"]
        plugins["packages/plugins/*<br/>elgato · hue · fake"]
        api["packages/plugin-api<br/>the contract (types only)"]
        app --> ui
        app --> host
        host -- "activate(ctx)" --> plugins
        plugins -. "types" .-> api
        host -. "types" .-> api
    end

    subgraph rust["Rust"]
        adapter["src-tauri<br/>thin #[tauri::command] adapter"]
        core["core (monkideck-core)<br/>ACL · HTTP · secrets · store"]
        adapter --> core
    end

    host -- "IPC: invoke(command, token, …)" --> adapter
    core -- "allowlisted HTTP(S)" --> lan["Lights on the LAN"]
    core --> keychain["OS keychain"]
    core --> disk["App-data JSON files"]
```

| Layer                 | What it owns                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/plugin-api` | The contract between host and plugin. Types only, plus one constant, `PLUGIN_API_VERSION`. No dependencies at all.                                                                                                                      |
| `packages/plugins/*`  | One device family each. A driver translates the contract into a vendor's API and back. A driver never schedules anything and never opens a socket itself.                                                                               |
| `packages/host`       | Finds and loads plugins and checks everything they return. The **coordinator** owns all timing: polling, debouncing slider drags, per-connection rate limits, backoff and offline detection. The device store feeds the UI.             |
| `packages/ui`         | Device cards, controls, host-rendered setup forms and theme tokens. It decides what to draw from what a device _supports_, never from which plugin it came from.                                                                        |
| `apps/desktop`        | Assembles the session: picks a transport, loads plugins, restores saved connections.                                                                                                                                                    |
| `src-tauri`           | Maps IPC arguments and converts errors. Nothing else; it has no branches.                                                                                                                                                               |
| `core`                | The enforcement layer. It checks each plugin's HTTP allowlist and TLS policy, keeps a keychain namespace and a JSON store per plugin, and maps capability tokens. It has no Tauri dependency and can be tested with plain `cargo test`. |

A few ideas shape everything else:

- **A plugin gets a context, not the world.** It receives four capabilities (`http`, `secrets`, `store`, `log`) and only the ones its manifest declares. Anything it didn't declare is simply absent.
- **Enforcement happens in Rust.** The webview cannot check the allowlist on itself. `core` matches every request against the plugin's declared host patterns, never follows redirects, and identifies the caller by an opaque token it issued. A caller cannot name a plugin.
- **The host owns time.** A Hue bridge accepts roughly ten commands a second. Keeping a single rate limiter, in a single place, is why drivers are not allowed to schedule anything.
- **Errors are values.** Every fallible call returns `Result<T, PluginError>` with one of five kinds. "The light is unplugged" is a normal outcome, not an exception.

What happens when you drag a brightness slider:

```mermaid
sequenceDiagram
    participant UI as Slider (packages/ui)
    participant Co as Coordinator (host)
    participant D as Driver (plugin)
    participant Core as monkideck-core (Rust)
    participant L as Light

    UI->>Co: apply(deviceId, { brightness: 0.4 })
    Note over Co: optimistic update, revision++<br/>debounce the drag, wait for the connection's slot
    Co->>D: applyState(ref, patch)
    D->>Core: ctx.http.request(PUT …) via IPC + token
    Note over Core: token → plugin id<br/>host allowlisted? TLS policy?
    Core->>L: PUT /…
    L-->>Core: 200 + state
    Core-->>D: Ok(response)
    D-->>Co: Ok(LightState as the device reports it)
    Note over Co: reconcile with a tolerance, not ===<br/>(devices quantise)
    Co-->>UI: store update → re-render
```

---

## Running it locally

### Prerequisites (Windows)

| Tool                                                                      | Why                                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Node.js 22+**                                                           | Build tooling and tests.                                                                    |
| **pnpm 9.12.3**                                                           | Workspace manager. `corepack enable` gives you the pinned version from `package.json`.      |
| **Rust 1.88+** (stable, MSVC toolchain, via [rustup](https://rustup.rs/)) | The core and the Tauri shell.                                                               |
| **Visual Studio Build Tools**, "Desktop development with C++"             | The MSVC linker and the Windows SDK.                                                        |
| **CMake**                                                                 | rustls' crypto provider (`aws-lc-rs`) compiles C through CMake. The build fails without it. |
| **WebView2**                                                              | Comes with Windows 11. On Windows 10, install the Evergreen runtime.                        |
| **Git for Windows**                                                       | Provides the `sh` that the secret-scanning git hooks run under.                             |

See Tauri's [prerequisites guide](https://v2.tauri.app/start/prerequisites/) for details on the Windows toolchain.

### First run

```bash
git clone https://github.com/monkikico/monkideck.git
cd monkideck
pnpm install              # installs workspace deps and wires up the git hooks
git config core.hooksPath # must print .githooks; if it prints nothing, the hooks are not running
pnpm tauri dev            # builds the Rust side, starts Vite, opens the window
```

The first `pnpm tauri dev` compiles the whole Rust dependency tree and takes a few minutes. Later runs are incremental.

### Two ways to run

| Command          | What you get                                                                                                                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm tauri dev` | **The real app**, with real IPC, the real keychain and real devices on your network. Starts Vite for you, so don't run `pnpm dev` alongside it.                                                                                                            |
| `pnpm dev`       | **Browser mode** at `http://localhost:1420`. There is no Rust in this mode: a mock transport stands in for IPC. The **Fake Devices** plugin works fully, which makes this mode good for UI work. Elgato and Hue load, but they cannot reach a real device. |

The Fake Devices plugin ships in both modes. It gives you synthetic lights that need no network, and it can simulate pairing waits, latency and each kind of error on demand.

### Checks

```bash
pnpm test                 # Vitest, all TypeScript packages
pnpm lint                 # ESLint, including the plugin boundary rules
pnpm typecheck            # tsc --noEmit
pnpm format:check         # Prettier (pnpm format to fix)
cargo test -p monkideck-core
cargo check --workspace
pnpm scan:secrets         # the secret scanner, over every tracked file
```

### Tests against real hardware (opt-in)

These tests are skipped unless you point them at a device. They change the light's state and restore it afterwards.

```bash
MONKIDECK_ELGATO_IP=<ip> npx vitest run packages/plugins/elgato/src/__tests__/hardware.test.ts
MONKIDECK_HUE_IP=<ip> MONKIDECK_HUE_LIGHT="<a light it's fine to change>" \
  npx vitest run packages/plugins/hue/src/__tests__/hardware.test.ts

cargo test -p monkideck-core -- --ignored   # real keychain round-trip + live TLS checks
```

The Hue test pairs with the bridge, so press the link button when it asks.

---

## Building a release

```bash
pnpm tauri build
```

This runs `pnpm build`, a Vite production build into `apps/desktop/dist`. It then compiles the Rust side in release mode, with LTO and stripped symbols, and packages the result. The output lands in the Cargo workspace's `target/` directory at the repository root:

| Output                                   | What it is                                   |
| ---------------------------------------- | -------------------------------------------- |
| `target/release/monkideck-app.exe`       | The app itself, runnable without installing. |
| `target/release/bundle/msi/*.msi`        | Windows Installer package.                   |
| `target/release/bundle/nsis/*-setup.exe` | NSIS installer.                              |

**The version number** lives in two places, so bump both together: `version` in `src-tauri/tauri.conf.json`, which names the installer, and `version` under `[workspace.package]` in `Cargo.toml`.

Some caveats for now:

- **The bundles are not code-signed**, so Windows SmartScreen will warn when you run the installer.
- **The shipping security policy hasn't been checked in a bundle yet.** The policy (CSP) is set in `tauri.conf.json` and has been exercised in `pnpm tauri dev`, but no one has checked it in a built bundle. After your first build, launch the `.exe` and confirm the panel renders with no CSP errors in the console. See check 1 in [`docs/manual-smoke.md`](docs/manual-smoke.md).

---

## How plugins work

### The contract

A plugin depends on one package, [`@monkideck/plugin-api`](packages/plugin-api/src/index.ts). That package is the entire interface between a plugin and the host:

| Type                              | Role                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PluginManifest`                  | What the plugin _is_ and what it may do: its id, contract version, drivers and capabilities. It is data, read and validated before any plugin code runs.   |
| `PluginModule` / `ActivateFn`     | The module's entry point. `activate(ctx)` returns the plugin's drivers.                                                                                    |
| `PluginContext`                   | The only things a plugin may touch: `http`, `secrets` and `store` (each present only if declared), plus `log`.                                             |
| `DriverPlugin`                    | One device driver, made of `configSchema`, `connect`, `disconnect`, `listDevices`, `readState` and `applyState`.                                           |
| `ConfigSchema`                    | A declarative description of the setup steps, either form fields or an `awaitAction` "press the button" wait. The host renders it with its own components. |
| `DriverDevice` / `DeviceSupports` | A device and what it can do: `brightness`, a colour-temperature range `ct` in Kelvin, and `color`. That's all three fields, deliberately.                  |
| `LightState` / `LightStatePatch`  | Normalised state: `on`, `brightness` from 0 to 1, and `color` as _either_ `{ mode: "ct", kelvin }` _or_ `{ mode: "hsv", h, s, v }`.                        |
| `Result<T>` / `PluginError`       | The return type of every fallible call, as described below.                                                                                                |

Each error kind tells the host something different:

| `kind`              | Meaning                                                    | What the host does                                                    |
| ------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `transport`         | The request didn't complete (DNS, refused, timeout, TLS)   | Backs off and retries; marks the device offline after repeated misses |
| `auth`              | A credential was rejected or is missing                    | Shows the error at once and asks you to re-pair                       |
| `device`            | The device answered and reported a failure                 | Shows the device's message                                            |
| `capability-denied` | The plugin asked for something its manifest doesn't grant  | Surfaces it loudly. It means the manifest is wrong                    |
| `contract`          | The plugin misbehaved (threw, or returned the wrong shape) | Faults the connection and names the plugin                            |

Version compatibility is `MAJOR.MINOR`. The major number must match exactly. A plugin's minor number may be at most the host's, since minor bumps only ever add things.

### Loading: untrusted data in, guarded drivers out

The host loads plugins in three phases, and **no plugin code runs until the first two have finished**:

```mermaid
flowchart LR
    subgraph p1["1 · Validate manifests"]
        direction TB
        m1["parse with zod"] --> m2["apiVersion compatible?"]
        m2 --> m3["id not already taken?"]
        m3 --> m4["every declared capability<br/>backed by this host?"]
    end
    subgraph p2["2 · Grant and seal"]
        direction TB
        g1["register each plugin's<br/>allowlist with core"] --> g2["seal: core refuses<br/>any further grants"]
    end
    subgraph p3["3 · Import and activate"]
        direction TB
        a1["import src/index.ts"] --> a2["activate(ctx)"]
        a2 --> a3["drivers match the manifest<br/>in both directions?"]
        a3 --> a4["wrap each driver<br/>in guardDriver"]
    end
    p1 --> p2 --> p3
    p1 -. "any failure" .-> r["Refusal recorded with a reason<br/>(other plugins carry on)"]
    p3 -. "any failure" .-> r
```

Sealing happens before any plugin is imported. That way no plugin can grant itself a wider allowlist, even though in v0 every plugin shares the webview with the host. Every driver method is then wrapped by `guardDriver`. The wrapper turns a thrown exception or a malformed return value into a `contract` error naming the plugin, so a buggy plugin can't take the app down. A plugin that is refused appears at the top of the panel with the reason it was refused.

### Connecting and controlling

```mermaid
sequenceDiagram
    participant U as User
    participant H as Host
    participant D as Driver

    H->>U: render configSchema step 1 (form)
    U->>H: fills it in
    loop awaitAction step, every pollIntervalMs until timeoutMs
        H->>D: connect(config)
        D-->>H: Ok({ status: "pending", reason })
    end
    H->>D: connect(config)
    D-->>H: Ok({ status: "connected", connectionId, devices })
    Note over H: device id = pluginId : connectionId : key<br/>connection saved; restored on next launch
    loop coordinator, per connection
        H->>D: readState(ref)
        D-->>H: Ok(LightState)
    end
```

A driver never waits. When pairing needs a physical button press, `connect` answers `pending` and the host decides when to ask again. That is why the contract has no timer capability at all.

### What a plugin may and may not do

| Capability    | Declared in the manifest as                 | Notes                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.http`    | `"http": { "hosts": [{ "pattern": "…" }] }` | Requests only to matching hosts. A pattern without a port matches only the scheme's default port. Redirects are never followed. TLS is strict unless the pattern says `"tls": "accept-invalid-cert"`, which exists because the Hue bridge self-signs. Any completed request, even a 404 or 500, comes back `Ok`. Only the driver knows what a status means. |
| `ctx.secrets` | `"secrets": true`                           | The OS keychain, namespaced to the plugin. Windows caps each value at about 2560 bytes, and a value over the cap fails rather than being truncated.                                                                                                                                                                                                         |
| `ctx.store`   | `"store": true`                             | Namespaced JSON on disk. Reads are **unvalidated**, so narrow what you get back before trusting it.                                                                                                                                                                                                                                                         |
| `ctx.log`     | always present                              | Structured logging. Never log a secret or a full device response.                                                                                                                                                                                                                                                                                           |

A plugin may **not** call `fetch`, `setTimeout`, `setInterval`, `localStorage` or `sessionStorage`, in any spelling. Three things enforce this:

- An ESLint rule over `packages/plugins/**`.
- A test, [`packages/plugins/__tests__/no-ambient-io.test.ts`](packages/plugins/__tests__/no-ambient-io.test.ts), that reads every plugin's source and catches `globalThis.fetch` and similar spellings, which ESLint misses.
- The app's Content Security Policy, which blocks `fetch` from the webview outright.

Everything a driver returns must also be plain JSON, so no `Date`, `Map`, class instances or functions.

> **Honest limits of v0.** Plugins are compiled into the app, and they run in the same webview realm as the host. The capability model is real (the allowlist, keychain namespaces and token mapping are all enforced in Rust), but it is **defence in depth, not a sandbox.** Code with access to the webview could reach around `ctx`. Real isolation arrives with a runtime plugin loader, which has not been built yet.

---

## Structure of a plugin

Every plugin is a directory under `packages/plugins/`. The host finds plugins **by directory**: any `packages/plugins/<name>/` with both a `manifest.json` and a `src/index.ts` is picked up at build time, so there is no list to register in.

```
packages/plugins/<name>/
├── manifest.json         identity, contract version, drivers, capabilities
├── package.json          @monkideck/plugin-<name>; depends only on @monkideck/plugin-api
├── tsconfig.json         extends ../../../tsconfig.base.json
└── src/
    ├── index.ts          exports activate (and optionally deactivate)
    ├── …                 the driver: vendor API calls, normalisation, unit conversion
    └── __tests__/
        ├── *.test.ts     driver tests against the mock transport
        └── fixtures/     recorded device responses, scrubbed, plus a README of what was scrubbed
```

The three shipped plugins are worth reading in this order:

1. **[`fake`](packages/plugins/fake/src/index.ts)** is the smallest complete implementation, with no network.
2. **[`elgato`](packages/plugins/elgato/src/index.ts)** is one connection with one light, plain HTTP and no credentials.
3. **[`hue`](packages/plugins/hue/src/index.ts)** is one connection with many lights. It covers link-button pairing, a keychain secret, a self-signed certificate paired with a bridge-identity check, and colour-space conversion.

### `manifest.json`

```json
{
  "id": "elgato",
  "apiVersion": "0.1",
  "displayName": "Elgato Key Light",
  "description": "Key Light, Key Light Air, Key Light Mini and Light Strip over the local HTTP API.",
  "contributes": {
    "drivers": ["key-light"]
  },
  "capabilities": {
    "http": {
      "hosts": [{ "pattern": "*.*.*.*:9123" }]
    }
  }
}
```

- **`id`** is stable forever, because it namespaces the plugin's keychain entries and stored data. It must be unique, so a second plugin claiming a taken id is refused.
- **`contributes.drivers`** must list exactly the driver ids that `activate` returns. The host checks the list in both directions.
- **`capabilities`** default to denied. `mdns` and `bluetooth` are reserved names. A manifest that declares either is refused, with a message saying so.

### `src/index.ts`

The following is a minimal sketch of a driver for a lamp that answers `GET /state` with `{ "on": true, "level": 0–100 }`:

```ts
import type {
  ActivateFn,
  ConfigSchema,
  DeviceRef,
  DriverDevice,
  DriverPlugin,
  Err,
  LightState,
  PluginContext,
  PluginErrorKind,
  PluginModule,
  Result,
} from "@monkideck/plugin-api";

const fail = (kind: PluginErrorKind, message: string): Err => ({
  ok: false,
  error: { kind, message },
});

const configSchema: ConfigSchema = {
  steps: [
    {
      kind: "form",
      title: "Add a lamp",
      fields: [{ kind: "text", key: "host", label: "IP address", required: true }],
    },
  ],
};

const LAMP: DriverDevice = {
  key: "0",
  name: "Lamp",
  supports: { brightness: true, color: false },
};

function createDriver(ctx: PluginContext): DriverPlugin {
  async function read(ref: DeviceRef): Promise<Result<LightState>> {
    if (!ctx.http) return fail("contract", "http was not granted");
    const response = await ctx.http.request({
      method: "GET",
      url: `http://${ref.connectionId}:8080/state`,
    });
    if (!response.ok) return response; // transport error: the host backs off and retries
    if (response.value.status !== 200) return fail("device", "the lamp refused");

    let body: { on?: unknown; level?: unknown };
    try {
      body = JSON.parse(response.value.body) as typeof body;
    } catch {
      return fail("device", "the lamp did not answer with JSON");
    }
    if (typeof body.on !== "boolean" || typeof body.level !== "number") {
      return fail("device", "unexpected response shape");
    }
    return { ok: true, value: { on: body.on, brightness: body.level / 100 } }; // 0–100 → 0–1
  }

  return {
    configSchema,
    async connect(config) {
      const host = config["host"];
      if (typeof host !== "string") return fail("contract", "no host in config");
      const probe = await read({ connectionId: host, key: LAMP.key });
      if (!probe.ok) return probe;
      return {
        ok: true,
        value: { status: "connected", connectionId: host, devices: [LAMP] },
      };
    },
    async disconnect() {
      return { ok: true, value: undefined };
    },
    async listDevices() {
      return { ok: true, value: [LAMP] };
    },
    readState: read,
    async applyState(ref, _patch) {
      // PUT the patch here, then return the state the device reports, not an echo of the patch.
      return read(ref);
    },
  };
}

export const activate: ActivateFn = (ctx) => ({ drivers: { lamp: createDriver(ctx) } });

// Fails to compile if an export is misspelled or has the wrong type.
const _module: PluginModule = { activate };
void _module;
```

Its manifest would declare `"contributes": { "drivers": ["lamp"] }` and `"http": { "hosts": [{ "pattern": "*.*.*.*:8080" }] }`.

The rules behind that sketch:

- **Return `Result`; don't throw.** A throw still gets caught, but it is reported as a `contract` fault against your plugin.
- **`connect` may be called many times** with the same config during an `awaitAction` step. It must not pile up state when it returns `pending`.
- **`applyState` returns the device's own view of its new state.** Devices clamp and quantise, and the UI should show what really happened. The host compares values with a tolerance, so a Key Light asked for 7000 K that answers 6993 K counts as agreeing.
- **Derive `supports` from what the device reports**, not just from its product name. If you're unsure, offer less: a missing control costs the user one feature, while a control the device rejects costs them trust.
- **Convert units in the driver.** Colour temperature crosses the contract in Kelvin and brightness as 0–1, whatever the device speaks natively.
- **Choose `connectionId` and `key`.** `connectionId` must be stable for the life of the connection, and `key` must be unique within it. The host composes the global device id from these two and your plugin id.

### Testing a plugin

Driver tests run in plain Node against `createMockTransport` from `@monkideck/host`. It answers HTTP from fixtures you give it, records every request, and can inject any `PluginError`. An unmatched request fails as a missing fixture and never reaches the network. See [`elgato/src/__tests__/driver.test.ts`](packages/plugins/elgato/src/__tests__/driver.test.ts), and see the Hue [harness](packages/plugins/hue/src/__tests__/harness.ts) for a stateful fake bridge.

To record real fixtures, run `node scripts/record-fixtures.ts`. It captures responses and scrubs serials, MACs, IPs, network names and bridge ids. It also fails closed if anything identifying survives. Stage the output outside the repo with `--out` and read it before copying it in.

A new plugin is covered by the repo-wide checks automatically, the moment its directory exists. Those checks are the ambient-I/O test, the rule that the UI never names a plugin id (which reads every shipped manifest), and the secret scanner over its fixtures.

---

## Repository layout

```
core/             monkideck-core: Rust ACL, HTTP, secrets and store. No Tauri dependency.
src-tauri/        thin Tauri adapter over core (the name is fixed by Tauri)
packages/
  plugin-api/     ★ the plugin contract: types only, zero runtime dependencies
  host/           loader, registry, coordinator, device model, transports
  ui/             React + Radix components and design tokens
  plugins/        elgato/  hue/  fake/
  test-utils/     shared test helpers
apps/desktop/     Vite + React entry point for the webview
scripts/          secret scanner, hook installer, fixture recorder
docs/knowledges/  the engineering logbook
```

---

## This is a public repository

All of it is world-readable, and git history is effectively permanent. Two git hooks, `pre-commit` and `pre-push`, run [`scripts/scan-secrets.sh`](scripts/scan-secrets.sh). They block credentials, Hue application keys, absolute home paths and unscrubbed device identifiers in fixtures. `pnpm install` turns them on; check with `git config core.hooksPath`.

If the scanner fires on a real secret, remove the value **and rotate the credential**. If it's a false positive, add `secrets-allow` and a reason to that line. [`CLAUDE.md`](CLAUDE.md) has the full rules, along with the architectural invariants the code is held to.

---

## Learn more

- **[`docs/knowledges/`](docs/knowledges/README.md)** is the engineering logbook. Each entry explains one piece of the system: what was built, why, the diagrams, what was verified (including what failed), and the decisions taken along the way. Read it from the bottom up to follow how the system was built.
- **[`docs/manual-smoke.md`](docs/manual-smoke.md)** lists the checks a person has to run by hand, and why each can't be automated.
- **[`CLAUDE.md`](CLAUDE.md)** lists the architectural invariants and toolchain pins, with the reason for each.

## License

MIT, as declared in `Cargo.toml`.

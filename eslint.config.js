import tseslint from "typescript-eslint";

/**
 * Shared by the host's two boundary blocks below.
 *
 * Extracted into constants rather than written out twice because the second
 * block exists only to lift the `@tauri-apps` restriction for one file, and a
 * copied ten-entry list is a list that eventually disagrees with itself. One
 * array, referenced twice, cannot drift.
 */
const HOST_FORBIDDEN = [
  "@monkideck/ui",
  "@monkideck/ui/**",
  "@monkideck/desktop",
  // Plugin packages are named individually, not matched by a pattern.
  // `@monkideck/plugin-*` would also block `@monkideck/plugin-api` — the one
  // package the host is supposed to import — and the obvious fix, the extglob
  // `@monkideck/plugin-!(api)`, was tried and **silently matched nothing**:
  // ESLint's matcher does not support extglob here, so the rule looked strict
  // and enforced zero. Verified by adding a real violating import and watching
  // it not fire.
  //
  // So enforcement is split, exactly as it is for plugin-api's zero-dependency
  // rule: named entries here for fast editor feedback, plus a structural test
  // that reads every source file and needs no update when a plugin is added.
  // See packages/host/src/__tests__/imports.test.ts.
  "@monkideck/plugin-fake",
  "@monkideck/plugin-elgato",
  "@monkideck/plugin-hue",
  "**/plugins/*/src/**",
];

const HOST_FORBIDDEN_MESSAGE =
  "The host discovers plugins, it does not import them; it serves the UI, it does not depend on it. Only @monkideck/plugin-api may be imported by name.";

const HOST_FORBIDDEN_NODE = ["node:*", "fs", "path", "os", "child_process"];

const HOST_FORBIDDEN_NODE_MESSAGE =
  "The host runs in the webview. Filesystem and process access belong to monkideck-core, reached over IPC.";

const TAURI_SPECIFIERS = ["@tauri-apps/*", "@tauri-apps/**"];

/** The one host file allowed to import `@tauri-apps/api`. */
const TAURI_ADAPTER = "packages/host/src/transport/tauri-transport.ts";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "target/**",
      "src-tauri/target/**",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },

  // ---------------------------------------------------------------------------
  // Boundary: @monkideck/plugin-api is the contract and must stay dependency-
  // free. This is what makes "plugins are runtime-loadable later" real rather
  // than aspirational — a contract that can reach into the host is not a
  // contract, and a contract with dependencies has to version them too.
  //
  // The rule blocks EVERY non-relative import, which is stricter than listing
  // forbidden packages: a new dependency cannot be added by accident, and there
  // is no allowlist to keep up to date. Relative imports (./x, ../x) still work,
  // so the package can be split across files.
  //
  // Verified to actually fire — see docs/knowledges. A boundary rule nobody has
  // watched reject anything is decoration.
  // ---------------------------------------------------------------------------
  {
    files: ["packages/plugin-api/**/*.ts"],
    ignores: ["packages/plugin-api/**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@monkideck/host",
                "@monkideck/host/**",
                "@monkideck/ui",
                "@monkideck/ui/**",
                "@monkideck/desktop",
                "@tauri-apps/*",
                "@tauri-apps/**",
              ],
              message:
                "plugin-api is the contract: it must never depend on the host, the UI, or the shell. Data flows through the contract, not around it.",
            },
            {
              group: ["node:*", "fs", "path", "os", "crypto", "child_process"],
              message:
                "plugin-api runs in a webview and must not reach for Node built-ins.",
            },
            // NOTE: a broad "block every bare specifier" pattern was tried here
            // and removed. ESLint normalises an import source before matching,
            // so "./json.js" is tested as "json.js" and any pattern broad enough
            // to catch bare specifiers also catches the package's own relative
            // imports. Zero-dependency is instead enforced structurally, by a
            // test that reads the sources and asserts every specifier is
            // relative — see packages/plugin-api/src/__tests__/contract.test.ts.
            // That check is both precise and impossible to satisfy accidentally.
          ],
        },
      ],
    },
  },

  // Test files may import a test runner; they are not shipped as part of the
  // contract. The zero-dependency rule still applies to everything else.
  {
    files: ["packages/plugin-api/**/__tests__/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@monkideck/host",
                "@monkideck/host/**",
                "@monkideck/ui",
                "@monkideck/ui/**",
                "@tauri-apps/*",
                "@tauri-apps/**",
              ],
              message:
                "Even plugin-api's tests must not reach into the host, the UI, or the shell.",
            },
          ],
        },
      ],
    },
  },

  // Plugins get their I/O and their scheduling from PluginContext, never from
  // the platform. This is what lets the host own rate limiting, and what makes
  // drivers testable against a mock transport with no network.
  {
    files: ["packages/plugins/**/*.ts"],
    ignores: ["packages/plugins/**/__tests__/**"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "Plugins must use ctx.http.request. The host owns the allowlist, the TLS policy and the rate limit.",
        },
        {
          name: "setInterval",
          message:
            "Polling is host-owned. A driver that schedules its own work bypasses the coordinator's rate limiting — see the awaitAction config step for pairing waits.",
        },
        {
          name: "setTimeout",
          message:
            "Timing is host-owned. If you need to wait for a device, return ConnectOutcome 'pending' and let the host drive the retry.",
        },
        {
          name: "localStorage",
          message: "Plugins must use ctx.store (namespaced) or ctx.secrets.",
        },
        {
          name: "sessionStorage",
          message: "Plugins must use ctx.store (namespaced) or ctx.secrets.",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@monkideck/host",
                "@monkideck/host/**",
                "@monkideck/ui",
                "@monkideck/ui/**",
                "@tauri-apps/*",
                "@tauri-apps/**",
              ],
              message:
                "A driver talks to the host only through @monkideck/plugin-api. Importing the host directly is what the contract exists to prevent.",
            },
          ],
        },
      ],
    },
  },

  // The host sits below the view layer and above the plugins. It must not reach
  // up into the UI, and it must not reach sideways into a specific driver — the
  // whole point of discovery + a registry is that the host does not know which
  // plugins exist. An import of `plugins/hue` here would hardcode the plugin
  // list into the loader that is supposed to find it.
  //
  // @tauri-apps is blocked too, with exactly one exception — see the block
  // immediately below. `core/` staying shell-agnostic is worth nothing if the
  // host does not.
  {
    files: ["packages/host/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [...HOST_FORBIDDEN, ...TAURI_SPECIFIERS],
              allowTypeImports: false,
              message: HOST_FORBIDDEN_MESSAGE,
            },
            { group: HOST_FORBIDDEN_NODE, message: HOST_FORBIDDEN_NODE_MESSAGE },
          ],
        },
      ],
    },
  },

  // The Tauri adapter, and only it, may import @tauri-apps. Every other host
  // boundary still applies, which is why this restates them from the shared
  // constants instead of switching the rule off: `no-restricted-imports` is
  // replaced wholesale by a later block, not merged, so an `ignores` on the
  // block above would have removed *all* of the host's restrictions from this
  // file rather than just the Tauri one.
  //
  // Scoped to the exact path, not a glob. A pattern like `**/tauri-*.ts` would
  // let anyone mint a new exception by choosing a filename.
  {
    files: [TAURI_ADAPTER],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: HOST_FORBIDDEN,
              allowTypeImports: false,
              message: HOST_FORBIDDEN_MESSAGE,
            },
            { group: HOST_FORBIDDEN_NODE, message: HOST_FORBIDDEN_NODE_MESSAGE },
          ],
        },
      ],
    },
  },

  // Host tests legitimately import plugin-fake — verifying that a real plugin
  // loads is the point of the loader suite — and may use node:fs for fixtures.
  {
    files: ["packages/host/**/__tests__/**/*.ts"],
    rules: { "no-restricted-imports": "off" },
  },

  // The UI renders from DeviceDescriptor.supports and must never branch on which
  // plugin produced a device — that hardcodes the plugin list into the view
  // layer, which is the specific thing `supports` exists to prevent.
  {
    files: ["packages/ui/**/*.{ts,tsx}", "apps/desktop/src/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@monkideck/plugins/**", "**/plugins/*/src/**"],
              message:
                "The UI must not import a driver. Render from DeviceDescriptor.supports instead.",
            },
          ],
        },
      ],
    },
  },

  // Config files run in Node and may use default exports / devDeps freely.
  {
    files: ["*.config.{ts,js}", "**/*.config.{ts,js}"],
    rules: {
      "@typescript-eslint/no-unused-vars": "off",
      "no-restricted-imports": "off",
    },
  },
);

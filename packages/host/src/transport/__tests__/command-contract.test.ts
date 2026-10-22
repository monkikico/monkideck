/**
 * The IPC call contract, checked against the Rust source.
 *
 * # The failure this exists to catch
 *
 * `invoke("secret_set", { token, key, value })` is a pair of strings and an
 * object literal. Nothing type-checks it against
 * `#[tauri::command] pub fn secret_set(..)`, and nothing ever will: the two
 * sides are different languages joined by JSON. So renaming a Rust parameter,
 * or adding one, compiles cleanly on both sides and fails at runtime — as an
 * argument-deserialisation rejection, which `errors.ts` correctly reports as
 * `contract` but which nobody sees until a user drags a slider.
 *
 * Reading both sources catches it at test time instead. This is the same
 * structural-test approach `imports.test.ts` uses, and is used here for the same
 * reason: the property is real, cheap to check by reading the code, and
 * impossible to express in either type system.
 *
 * # Two conventions this encodes
 *
 * Both were read out of the installed `tauri-macros` source rather than assumed:
 *
 * - Command **names** are kept as written — `RenamePolicy::Keep`. So the JS
 *   string is the Rust function name, snake_case and all.
 * - Command **arguments** default to camelCase — `ArgumentCase::Camel`. So Rust's
 *   `plugin_id` is JS's `pluginId`. If a command ever needs
 *   `#[tauri::command(rename_all = "snake_case")]`, this test fails and tells
 *   you, which is the point.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const HOST_SRC = join(import.meta.dirname, "..", "..");
const REPO_ROOT = join(HOST_SRC, "..", "..", "..");
const COMMANDS_RS = join(REPO_ROOT, "src-tauri", "src", "commands.rs");
const ADAPTER_TS = join(HOST_SRC, "transport", "tauri-transport.ts");

/* -------------------------------------------------------------------------- */
/* The Rust side                                                              */
/* -------------------------------------------------------------------------- */

/** Split a parameter list on commas that are not inside angle brackets. */
function splitParams(list: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of list) {
    if (character === "<") depth += 1;
    else if (character === ">") depth -= 1;
    if (character === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** Command name -> the argument names Tauri expects from JS, in camelCase. */
function rustCommands(): ReadonlyMap<string, readonly string[]> {
  const source = readFileSync(COMMANDS_RS, "utf8");
  const commands = new Map<string, readonly string[]>();

  // `#[tauri::command]`, then a `pub fn` (possibly async) and its parameters up
  // to the first `)` — safe because no parameter type here contains parentheses.
  const pattern =
    /#\[tauri::command[^\]]*\]\s*pub\s+(?:async\s+)?fn\s+([a-z0-9_]+)\s*\(([^)]*)\)/g;

  for (const match of source.matchAll(pattern)) {
    const [, name, params] = match;
    if (!name) continue;
    const args = splitParams(params ?? "")
      // `State<..>` is injected by Tauri, not sent from JS.
      .filter((param) => !param.includes("State<"))
      .flatMap((param) => {
        const argName = param.split(":")[0]?.trim();
        return argName ? [snakeToCamel(argName)] : [];
      });
    commands.set(name, args);
  }
  return commands;
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_all, letter: string) => letter.toUpperCase());
}

/* -------------------------------------------------------------------------- */
/* The TypeScript side                                                        */
/* -------------------------------------------------------------------------- */

/** Every `call("name", { ...args })` / `callOrThrow(...)` in the adapter. */
function adapterCalls(): readonly { command: string; args: readonly string[] }[] {
  const source = readFileSync(ADAPTER_TS, "utf8");
  // `[^(\n]*` for the type argument rather than `<[^>]*>`, because a nested
  // generic — `call<Readonly<Record<string, JsonValue>>>` — ends in `>>>` and
  // defeats a single-level match. A type argument cannot contain `(`, so
  // stopping at the first paren is both simpler and exact. This regex silently
  // missed the `store_entries` call until "every command is accounted for"
  // failed, which is the reason that test asserts coverage rather than a count.
  const pattern = /\bcall(?:OrThrow)?[^(\n]*\(\s*"([a-z0-9_]+)"\s*,\s*\{([^}]*)\}/g;

  return [...source.matchAll(pattern)].flatMap((match) => {
    const [, command, argList] = match;
    if (!command) return [];
    const args = (argList ?? "")
      .split(",")
      .map((entry) => entry.split(":")[0]?.trim() ?? "")
      .filter((entry) => entry.length > 0);
    return [{ command, args }];
  });
}

const RUST = rustCommands();
const CALLS = adapterCalls();

/**
 * Commands that exist in Rust but are not called from the adapter, each with the
 * reason. An unused command is reachable IPC surface, so it needs a reason
 * rather than a shrug.
 */
const UNCALLED: Readonly<Record<string, string>> = {
  // Called by apps/desktop to prove the IPC path works. Needs no capability.
  core_health: "the desktop app's scaffold check",
  // Read-only diagnostic. Kept because "is the table sealed?" is the first
  // question to ask when a capability behaves oddly, and it grants nothing.
  acl_is_sealed: "diagnostics; grants nothing and is safe to expose",
};

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe("the Rust command surface", () => {
  it("was parsed", () => {
    // Guards against every assertion below passing because the regex found
    // nothing — the failure mode a source-reading test has to rule out first.
    expect(RUST.size).toBeGreaterThanOrEqual(13);
    expect([...RUST.keys()]).toContain("http_request");
  });

  it("reads the parameters, not just the names", () => {
    expect(RUST.get("secret_set")).toEqual(["token", "key", "value"]);
    // The one command with a snake_case parameter, so the camelCase conversion
    // is actually exercised rather than trivially true.
    expect(RUST.get("acl_grant")).toEqual(["pluginId", "rules"]);
    expect(RUST.get("acl_seal")).toEqual([]);
  });
});

describe("the adapter's calls", () => {
  it("were parsed", () => {
    expect(CALLS.length).toBeGreaterThanOrEqual(8);
    // Derived from the Rust surface rather than hardcoded, so this cannot pass
    // while the regex quietly under-matches — the failure that a
    // `length >= 11` guard let through.
    const expected = [...RUST.keys()]
      .filter((command) => UNCALLED[command] === undefined)
      .sort();
    expect([...new Set(CALLS.map((call) => call.command))].sort()).toEqual(expected);
  });

  it.each(CALLS.map((call) => [call.command, call] as const))(
    "%s exists in commands.rs",
    (command) => {
      expect([...RUST.keys()]).toContain(command);
    },
  );

  it.each(CALLS.map((call) => [call.command, call] as const))(
    "%s supplies exactly the arguments Rust expects",
    (command, call) => {
      // Both directions. A missing argument fails deserialisation in Rust; an
      // extra one is a rename nobody finished.
      expect([...call.args].sort()).toEqual([...(RUST.get(command) ?? [])].sort());
    },
  );

  it("never sends a plugin id on a transport call", () => {
    // Invariant 17. Asserted from the call sites rather than from the token map,
    // because this is the form the property actually takes on the wire.
    const transportCalls = CALLS.filter(
      (call) => !call.command.startsWith("acl_") && call.command !== "core_health",
    );
    expect(transportCalls.length).toBeGreaterThanOrEqual(7);
    for (const call of transportCalls) {
      expect(call.args).toContain("token");
      expect(call.args).not.toContain("pluginId");
    }
  });
});

describe("every command is accounted for", () => {
  it("is either called by the adapter or listed with a reason", () => {
    const called = new Set(CALLS.map((call) => call.command));
    const unexplained = [...RUST.keys()].filter(
      (command) => !called.has(command) && UNCALLED[command] === undefined,
    );
    expect(unexplained).toEqual([]);
  });

  it("does not list a reason for a command that is called after all", () => {
    // Keeps the list above honest, so it cannot quietly become a way to excuse
    // whatever the test would otherwise flag.
    const called = new Set(CALLS.map((call) => call.command));
    expect(Object.keys(UNCALLED).filter((command) => called.has(command))).toEqual([]);
  });

  it("does not list a reason for a command that no longer exists", () => {
    expect(Object.keys(UNCALLED).filter((command) => !RUST.has(command))).toEqual([]);
  });
});

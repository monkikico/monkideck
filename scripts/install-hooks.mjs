#!/usr/bin/env node
// Activate the git hooks in .githooks/.
//
// Run automatically by `pnpm install` via the `prepare` script, and safe to run
// by hand at any time.
//
// Why this is a Node script rather than a line in package.json:
//
//   1. `git config core.hooksPath` has to run somewhere, and a shell one-liner
//      that works in both sh and cmd.exe is awkward — `true` is not a cmd
//      builtin, so the usual `|| true` guard fails on Windows.
//   2. The hook files must be executable. Windows typically has
//      core.fileMode=false, so git records new files as 100644 regardless of
//      chmod — and git REFUSES to run a non-executable hook on Linux/macOS.
//      A repo authored on Windows therefore ships hooks that silently do
//      nothing for everyone else. Re-chmod on every install fixes that at the
//      only moment we reliably control.
//
// Failure here must never break `pnpm install`, so everything is best-effort
// and reports rather than throws.

import { chmodSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";

const HOOKS_DIR = ".githooks";
const EXECUTABLE = [
  ".githooks/pre-commit",
  ".githooks/pre-push",
  "scripts/scan-secrets.sh",
];

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let inRepo = false;
try {
  inRepo = git(["rev-parse", "--is-inside-work-tree"]) === "true";
} catch {
  // Not a git repo, or git is unavailable — e.g. a tarball install.
}

if (!inRepo) {
  console.log("install-hooks: not a git work tree, skipping");
  process.exit(0);
}

if (!existsSync(HOOKS_DIR)) {
  console.log(`install-hooks: ${HOOKS_DIR}/ not found, skipping`);
  process.exit(0);
}

try {
  git(["config", "core.hooksPath", HOOKS_DIR]);
  console.log(`install-hooks: core.hooksPath = ${HOOKS_DIR}`);
} catch (err) {
  console.warn(`install-hooks: could not set core.hooksPath — ${err.message}`);
  console.warn("install-hooks: SECRET SCANNING IS NOT ACTIVE. Run: git config core.hooksPath .githooks");
  process.exit(0);
}

// chmod is a no-op on Windows and load-bearing everywhere else.
for (const file of EXECUTABLE) {
  if (!existsSync(file)) continue;
  try {
    const mode = statSync(file).mode & 0o777;
    if ((mode & 0o111) !== 0o111) {
      chmodSync(file, mode | 0o755);
      console.log(`install-hooks: chmod +x ${file}`);
    }
  } catch (err) {
    console.warn(`install-hooks: could not chmod ${file} — ${err.message}`);
  }
}

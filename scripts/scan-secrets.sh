#!/bin/sh
# MonkiDeck secret scanner.
#
# This is a PUBLIC repository. Everything committed here is world-readable and
# stays in history forever, so the cheapest place to stop a leak is before the
# commit exists.
#
# Usage:
#   scripts/scan-secrets.sh --staged        scan staged content (pre-commit)
#   scripts/scan-secrets.sh --range A..B    scan files changed in a range (pre-push)
#   scripts/scan-secrets.sh --all           scan all tracked files (manual / CI)
#
# Exit 0 = clean (warnings may still print). Exit 1 = blocked.
#
# Escape hatches, in order of preference:
#   1. Don't commit the secret.
#   2. Add `secrets-allow` to the offending line, with a reason, if the match is
#      genuinely a false positive (e.g. documenting a pattern, as this file does).
#   3. Add a path glob to .secretsallow, with a comment saying why.
# `git commit --no-verify` is NOT an escape hatch — the pre-push hook rescans.

set -u

MODE="${1:---staged}"
RANGE="${2:-}"
BLOCKED=0
WARNED=0
ALLOWFILE=".secretsallow"
# Gitignored, machine-local list of words that must not be disclosed (employer
# names, client names, internal repos/hosts). Absent by default and that is
# fine — see the local-private-wordlist rule below for why it is not inlined.
WORDFILE=".secretwords.local"

red()  { printf '\033[31m%s\033[0m\n' "$1"; }
yell() { printf '\033[33m%s\033[0m\n' "$1"; }
grn()  { printf '\033[32m%s\033[0m\n' "$1"; }

# ---------------------------------------------------------------- file listing

list_files() {
  case "$MODE" in
    --staged) git diff --cached --name-only --diff-filter=ACM ;;
    --range)  git diff --name-only --diff-filter=ACM "$RANGE" ;;
    --all)    git ls-files ;;
    *) red "unknown mode: $MODE"; exit 2 ;;
  esac
}

# Read the version being committed, not the working tree — they can differ.
read_file() {
  if [ "$MODE" = "--staged" ]; then
    git show ":$1" 2>/dev/null
  else
    cat "$1" 2>/dev/null
  fi
}

path_allowed() {
  [ -f "$ALLOWFILE" ] || return 1
  while IFS= read -r pat; do
    case "$pat" in ''|\#*) continue ;; esac
    case "$1" in $pat) return 0 ;; esac
  done < "$ALLOWFILE"
  return 1
}

# ---------------------------------------------------------------------- report

# block <file> <rule> <detail>
block() {
  red "  BLOCKED  $1"
  printf '           rule:   %s\n' "$2"
  printf '           match:  %s\n' "$3"
  BLOCKED=$((BLOCKED + 1))
}

warn() {
  yell "  warning  $1"
  printf '           rule:   %s\n' "$2"
  printf '           match:  %s\n' "$3"
  WARNED=$((WARNED + 1))
}

# Drop lines the author explicitly marked, and truncate so a secret is never
# echoed in full to a terminal or CI log.
filter_hits() {
  grep -v 'secrets-allow' | cut -c1-110 | head -3
}

# scan <file> <tmpfile> <rule> <regex> <block|warn> [i]
#
# Pass "i" as the 6th argument for case-insensitive matching. Do NOT make this
# the default: rules keyed on fixed-case prefixes (AKIA, ghp_, xoxb-, eyJ) get
# noisier, while rules keyed on human-written words (password, AWS_SECRET_...,
# CodeArtifact) are useless without it. Getting this wrong is silent — the rule
# simply never fires — so each rule below states its choice explicitly.
scan() {
  _flags="-nIE"
  [ "${6:-}" = "i" ] && _flags="-nIEi"
  _hits=$(grep $_flags "$4" "$2" 2>/dev/null | filter_hits)
  [ -n "$_hits" ] || return 0
  printf '%s\n' "$_hits" | while IFS= read -r h; do
    [ -n "$h" ] || continue
    if [ "$5" = "block" ]; then block "$1" "$3" "$h"; else warn "$1" "$3" "$h"; fi
  done
  # `while` runs in a subshell, so recount in the parent.
  _n=$(printf '%s\n' "$_hits" | grep -c . || true)
  if [ "$5" = "block" ]; then
    BLOCKED=$((BLOCKED + _n))
  else
    WARNED=$((WARNED + _n))
  fi
}

# ----------------------------------------------------------------------- rules

# Filenames that must never be committed, regardless of content.
FORBIDDEN_NAMES='(^|/)(\.env(\..*)?|.*\.pem|.*\.p12|.*\.pfx|.*\.keystore|.*\.jks|id_rsa.*|id_ed25519.*|.*\.mobileprovision)$'
# `.env.example` and `.env.template` are fine — they hold no values.
FORBIDDEN_EXEMPT='(\.env\.(example|template|sample))$'

check_filename() {
  case "$1" in *.env.example|*.env.template|*.env.sample) return 0 ;; esac
  if printf '%s' "$1" | grep -qE "$FORBIDDEN_EXEMPT"; then return 0; fi
  if printf '%s' "$1" | grep -qE "$FORBIDDEN_NAMES"; then
    block "$1" "forbidden-filename" "this file type never belongs in a public repo"
  fi
}

check_content() {
  _f="$1"; _t="$2"

  # --- credential shapes: always block -----------------------------------
  scan "$_f" "$_t" "private-key-block" \
    '-----BEGIN [A-Z ]*PRIVATE KEY-----' block
  scan "$_f" "$_t" "aws-access-key-id" \
    '\b(AKIA|ASIA)[0-9A-Z]{16}\b' block
  # Case-insensitive: the canonical env var names are UPPERCASE.
  scan "$_f" "$_t" "aws-secret-or-session" \
    '(aws_secret_access_key|aws_session_token)[[:space:]]*[=:]' block i
  scan "$_f" "$_t" "npm-auth-token" \
    '_authToken[[:space:]]*=' block
  scan "$_f" "$_t" "jwt" \
    '\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}' block
  scan "$_f" "$_t" "github-token" \
    '\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}' block
  scan "$_f" "$_t" "slack-token" \
    '\bxox[abposr]-[0-9A-Za-z-]{10,}' block
  # Case-insensitive: API_KEY, ApiKey, PASSWORD are all common.
  scan "$_f" "$_t" "generic-assigned-secret" \
    '(api[_-]?key|secret[_-]?key|client[_-]?secret|passwd|password)[[:space:]]*[=:][[:space:]]*["'"'"']?[A-Za-z0-9/+_-]{16,}' block i

  # --- Hue application key ----------------------------------------------
  # Hue app keys are ~40 chars. Requiring a hue-ish word on the same line keeps
  # this off git SHAs and content hashes.
  scan "$_f" "$_t" "hue-application-key" \
    '([Hh]ue[-_ ]?(application[-_ ]?)?key|hue-application-key)[^A-Za-z0-9]{0,4}[A-Za-z0-9]{30,}' block
  # The pairing response calls the application key "username". `-` and `_` are in
  # the character class because real keys contain them; a first version matched
  # alphanumerics only and would have let a dashed key straight through.
  #
  # The 30-character floor is what makes a readable placeholder possible:
  # "REDACTED-not-a-real-key" is 23 and passes, a real 40-character key does not.
  scan "$_f" "$_t" "hue-username-field" \
    '"username"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]{30,}"' block

  # --- local machine identity: leaks the OS username in a public repo ----
  scan "$_f" "$_t" "absolute-home-path" \
    '([A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+|/home/[a-z0-9._-]+/|/Users/[A-Za-z0-9._-]+/)' block

  # --- private registries in lockfiles ----------------------------------
  case "$_f" in
    *pnpm-lock.yaml|*package-lock.json|*yarn.lock|*.npmrc)
      # Case-insensitive: these are product names people capitalise freely
      # ("CodeArtifact", "Artifactory"). Without -i this rule silently never
      # fires — which is exactly what happened on the first version.
      scan "$_f" "$_t" "private-registry-reference" \
        '(codeartifact|\.jfrog\.|artifactory|nexus\.internal|npm\.pkg\.github\.com)' block i
      ;;
  esac

  # --- device identifiers ------------------------------------------------
  # Recorded HTTP fixtures must be scrubbed. Elsewhere these are usually
  # examples in prose, so only warn.
  _sev=warn
  case "$_f" in
    *fixtures/*|*__fixtures__/*|*.fixture.json|*recorded*) _sev=block ;;
  esac
  scan "$_f" "$_t" "private-ip" \
    '\b(192\.168\.[0-9]{1,3}\.[0-9]{1,3}|10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3})\b' "$_sev"
  scan "$_f" "$_t" "mac-address" \
    '\b([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b' "$_sev"
  # A Hue bridge ID is the bridge's MAC with FFFE spliced into the middle — an
  # EUI-64, so it IS a permanent hardware identifier, and the mac-address rule
  # above cannot see it because there are no colons.
  #
  # Both spellings: v1 `/api/config` says "bridgeid", CLIP v2 says "bridge_id".
  # The second was missing and is what a recorded v2 fixture actually contains.
  #
  # `0{0,9}[1-9A-Fa-f]` means "a non-zero digit within the first ten characters",
  # which exempts an all-zero placeholder such as 0000000000000001. No real
  # bridge can look like that: the first half is a manufacturer OUI, and
  # ten leading zeros is not one. Test fixtures need a structurally valid ID, and
  # this is the narrowest way to let them have one.
  scan "$_f" "$_t" "hue-bridge-id" \
    '"bridge_?id"[[:space:]]*:[[:space:]]*"0{0,9}[1-9A-Fa-f][0-9A-Fa-f]{11,}"' "$_sev"
  # Any EUI-64 built from a MAC — OUI, FFFE, NIC — whatever key it sits under.
  # The rule above is keyed on the field name, and the first real CLIP v2
  # capture showed why that is not enough: `/clip/v2/resource/bridge` carries
  # `import.origin`, the ID of the bridge this one was migrated from, lower-case
  # and under a key nobody had documented. Case is spelled out rather than
  # passed as `i`, so the intent survives a reader who skims the flags. The
  # all-zero placeholders fixtures use contain no FFFE and pass.
  scan "$_f" "$_t" "eui-64" \
    '\b[0-9A-Fa-f]{6}[Ff]{3}[Ee][0-9A-Fa-f]{6}\b' "$_sev"

  # --- local private wordlist -------------------------------------------
  # Employer names, client names, internal repo names and internal hostnames
  # are THEMSELVES disclosures — hardcoding them here would mean this public
  # file publishes exactly what it exists to catch. So the words live in
  # $WORDFILE, which is gitignored and never leaves the machine.
  #
  # One extended-regex per line. Warn rather than block: a legitimate mention
  # is possible, and only a human can judge which is which.
  if [ -f "$WORDFILE" ]; then
    while IFS= read -r _w; do
      case "$_w" in ''|\#*) continue ;; esac
      scan "$_f" "$_t" "local-private-wordlist" "$_w" warn i
    done < "$WORDFILE"
  fi
}

# ------------------------------------------------------------------------ main

FILES=$(list_files)
if [ -z "$FILES" ]; then
  grn "secret scan: nothing to scan"
  exit 0
fi

TMP=$(mktemp) || exit 2
trap 'rm -f "$TMP"' EXIT INT TERM

printf 'secret scan (%s): %s file(s)\n' "$MODE" "$(printf '%s\n' "$FILES" | grep -c .)"

for f in $FILES; do
  path_allowed "$f" && continue
  check_filename "$f"
  read_file "$f" > "$TMP" 2>/dev/null || continue
  # Skip binaries (icons, images) — grep -I would refuse them anyway.
  grep -Iq . "$TMP" 2>/dev/null || continue
  check_content "$f" "$TMP"
done

echo
if [ "$BLOCKED" -gt 0 ]; then
  red "secret scan FAILED: $BLOCKED blocking finding(s), $WARNED warning(s)"
  cat <<'EOF'

This is a public repository — a leaked secret is public the moment it is pushed,
and rewriting history does not un-leak it.

What to do:
  1. Remove the value. If it is a real credential, ROTATE IT — assume it is burned.
  2. Put runtime secrets in the OS keychain via ctx.secrets, never in files.
  3. False positive? Add `secrets-allow` plus a reason to that line, or a path
     glob to .secretsallow with a comment.

`--no-verify` skips this hook but the pre-push hook rescans the same content.
EOF
  exit 1
fi

if [ "$WARNED" -gt 0 ]; then
  yell "secret scan passed with $WARNED warning(s) — read them before pushing"
else
  grn "secret scan clean"
fi
exit 0

# Public repository hardening and secret scanning

**Date:** 2026-08-28
**Covers:** public-repo disclosure rules, `.githooks/` pre-commit + pre-push secret scanner
**Status:** complete and tested end to end

---

## 1. Why this exists

MonkiDeck is published at a public GitHub repository and shared with others. That changes the threat model from the previous entry entirely: **every commit is world-readable, and git history is effectively permanent.** A credential that reaches a commit is compromised the moment it is pushed, and rewriting history does not un-leak it — GitHub keeps orphaned commits reachable by SHA, forks retain their own copies, and caches and mirrors are outside anyone's control.

That has a specific consequence for this project, because MonkiDeck's whole job is talking to devices on a home LAN. It handles:

- a **Hue bridge application key** — a bearer credential granting full control of the bridge
- **recorded HTTP fixtures** from real hardware (plan task 15), which naturally contain bridge IDs, device serials, MAC addresses and LAN IPs
- **LAN topology** — which IPs exist on the author's network

None of that belongs in a public repo, and the fixtures in particular are a trap: they are _supposed_ to be committed, so the usual "don't commit secrets" instinct does not fire.

---

## 2. Audit of what was already committed

Before adding any tooling, the existing repo was audited — a scanner that fires on your own committed content is worse than none, because it trains you to bypass it.

| Category                                               | Finding                           |
| ------------------------------------------------------ | --------------------------------- |
| Credential shapes (keys, tokens, JWTs, private keys)   | **none, in any commit**           |
| Absolute home paths (leaks OS username)                | **none**                          |
| Private LAN IPs / MAC addresses                        | **none**                          |
| Files that never belong in a repo (`.env`, `*.pem`, …) | **none**                          |
| Employer-internal identifiers                          | **14 occurrences across 4 files** |

The only real finding was the last one: `.npmrc`, `CLAUDE.md` and both plan docs named an employer, a private internal repo, and a private package registry. Severity is low — no credentials, no hostnames, no account IDs — but it was gratuitous detail in a public repo, and every technical reason those sentences existed to convey survives without the names. For example:

> before: _"…can never inherit a CodeArtifact registry or auth token from ~/.npmrc"_
> after: _"…can never inherit a private registry or an auth token from a user-level ~/.npmrc"_

Same instruction, same rationale, no disclosure.

**Caveat worth stating plainly:** those references are in commit `e4f67de`, which was already pushed. Cleaning the working tree fixes the tip, not history. §6 covers the options.

---

## 3. What was built

```mermaid
graph TD
    A["developer edits files"] --> B["git commit"]
    B --> C{".githooks/pre-commit"}
    C -->|"scan STAGED blobs"| D{"findings?"}
    D -->|blocking| E["commit refused<br/>nothing enters history"]
    D -->|clean / warn only| F["commit created"]
    F --> G["git push"]
    G --> H{".githooks/pre-push"}
    H -->|"scan the RANGE being pushed"| I{"findings?"}
    I -->|blocking| J["push refused<br/>still local, still fixable"]
    I -->|clean| K["pushed"]

    style E fill:#7f1d1d,color:#fff
    style J fill:#7f1d1d,color:#fff
    style K fill:#14532d,color:#fff
```

Files added:

| File                        | Role                                                          |
| --------------------------- | ------------------------------------------------------------- |
| `scripts/scan-secrets.sh`   | The scanner. Three modes: `--staged`, `--range A..B`, `--all` |
| `.githooks/pre-commit`      | Scans staged content                                          |
| `.githooks/pre-push`        | Scans the range being pushed                                  |
| `scripts/install-hooks.mjs` | Activates hooks, run by `pnpm install`                        |
| `.secretsallow`             | Path exemptions, each requiring a stated reason               |
| `.gitattributes`            | Forces LF — see §5.2, this is load-bearing                    |
| `.gitignore`                | Secret-file patterns, belt and braces                         |

### 3.1 Why both hooks, not one

They cover different failure modes and neither subsumes the other.

**`pre-commit`** is the cheap point. A secret caught here never exists in a commit, so there is nothing to rewrite and nothing to rotate. It scans _staged blobs_ via `git show :file` rather than the working tree, because those can differ — staging a clean version of a file while a dirty version sits on disk is normal, and scanning the wrong one gives false confidence in both directions.

**`pre-push`** is the backstop, and it exists because `pre-commit` has two holes. `git commit --no-verify` skips it entirely, and **commits made before the hooks were installed carry no protection at all** — which is not hypothetical here: commit `e4f67de` predates this work. `pre-push` rescans every file in the range actually being pushed, so anything that slipped through is caught while it is still local and cheap to fix.

### 3.2 Severity tiers, and why warnings exist

A scanner that cries wolf gets bypassed, and a bypassed scanner protects nothing. So findings are tiered by how confidently a match implies a real problem:

```mermaid
graph LR
    subgraph "BLOCK — a match is almost certainly a leak"
        B1["private key blocks"]
        B2["AWS keys · JWTs · GitHub · Slack"]
        B3["npm _authToken"]
        B4["assigned api_key / password"]
        B5["Hue application key"]
        B6["absolute home paths"]
        B7["private registry in lockfile"]
        B8["forbidden filenames"]
    end
    subgraph "BLOCK in fixtures / WARN elsewhere"
        C1["private LAN IPs"]
        C2["MAC addresses"]
        C3["Hue bridge IDs"]
    end
    subgraph "WARN — context decides"
        D1["employer identifiers"]
    end
```

The middle tier is the interesting one. `192.168.1.42` in a doc is almost always a legitimate example ("enter your bridge's IP"); the same string inside `packages/plugins/hue/src/__tests__/fixtures/` is an unscrubbed recording of someone's actual network. Same pattern, opposite meaning, decided by path. That directly enforces plan task 15's requirement that fixtures be scrubbed — a requirement that would otherwise rely on remembering.

### 3.3 Escape hatches that stay reviewable

`--no-verify` is deliberately _not_ a supported escape hatch, since `pre-push` rescans. Instead:

1. **`secrets-allow` on the offending line**, with a reason. Narrowest possible scope, and it shows up in the diff where a reviewer sees it.
2. **A glob in `.secretsallow`**, with a mandatory comment. Broader, so less preferred.

Both are visible in review. `--no-verify` is not, which is the whole objection to relying on it.

---

## 4. What was verified

The scanner was tested in both directions — that it **rejects** secrets and that it **passes** legitimate content. Only testing the first gives you a scanner that blocks everything; only testing the second gives you decoration.

| Test                                                                                  | Result                                                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 8 planted credential types + 1 forbidden filename, staged                             | 9 findings, exit 1                                     |
| Uppercase variants (`AWS_SECRET_ACCESS_KEY`, `PASSWORD=`, `API_KEY:`, `CodeArtifact`) | 4 findings, exit 1                                     |
| The real repo, all 56 tracked files                                                   | clean, exit 0                                          |
| The real 10-file changeset, staged, through `.githooks/pre-commit`                    | clean, exit 0                                          |
| **Real `git commit` with a planted AWS key**                                          | **commit refused, HEAD unchanged, nothing in history** |
| `install-hooks.mjs` standalone                                                        | sets `core.hooksPath`, chmods 3 files                  |
| `pnpm install` → `prepare`                                                            | same, automatically                                    |

That fifth row is the one that matters. Running `sh .githooks/pre-commit` by hand proves the _script_ works; it does not prove **git** will invoke it. Only an actual `git commit` exercises `core.hooksPath` resolution, the shebang, and the executable bit together. It was safe to test because a working hook creates no commit — and if it had failed, the fallback was `git reset --soft`.

---

## 5. Three bugs found in the scanner itself

All three were found by testing, and all three are silent failures — the scanner keeps saying "clean" while protecting nothing. That is the worst failure mode a security control can have.

### 5.1 Case-sensitive rules that could never fire

The first version matched `codeartifact`, `aws_secret_access_key`, `password` and the private-wordlist entries case-sensitively. So it did **not** match:

- `CodeArtifact` — the actual string in the already-committed `.npmrc`
- `AWS_SECRET_ACCESS_KEY` — the canonical, uppercase env var name
- `PASSWORD=` — the most common form of all
- Any capitalised proper noun in the private wordlist — i.e. how company and product names are almost always written

Four rules, effectively dead. They passed the first test round only because my probe file happened to use lowercase — a test that confirms a bias rather than challenging it. Fixed by adding an explicit opt-in `i` argument to the `scan` helper, and a comment on every rule stating its choice, because the default is invisible and wrong either way for some rules: `AKIA`, `ghp_`, `xoxb-` and `eyJ` are fixed-case by specification and get noisier with `-i`.

### 5.2 CRLF would disable the hooks entirely

`git add` warned `LF will be replaced by CRLF`. This machine has **`core.autocrlf = true`**. A shell script checked out with CRLF has a shebang of `#!/bin/sh\r` — the kernel looks for an interpreter literally named `sh\r`, fails, and the hook does not run. On Windows this fails _silently_: no error, no hook, no protection.

Fixed with `.gitattributes` pinning `* text=auto eol=lf` plus explicit `eol=lf` on `*.sh` and both hook files.

### 5.3 The executable bit does not survive a Windows commit

This machine has **`core.fileMode = false`**, which is the Windows default. Git therefore records new files as mode `100644` no matter what `chmod` says. Git **refuses to run a non-executable hook** — so a repo authored on Windows ships hooks that work for the author and silently do nothing for every Linux and macOS collaborator. In a shared repo that plans to add both platforms, that is a real hole rather than a theoretical one.

Fixed by `scripts/install-hooks.mjs`, which re-chmods on every `pnpm install`. Node was chosen over a shell one-liner because a `package.json` script has to work in both `sh` and `cmd.exe`, and the usual `|| true` guard fails on Windows — `true` is not a cmd builtin.

---

## 6. Open decision: history already pushed

Commit `e4f67de` is pushed and contains the employer-internal names described in §2. Three options, and this is a judgement call rather than a technical one:

| Option                   | Cost                     | Notes                                                                                                                              |
| ------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Leave it**             | none                     | Defensible. No credentials, no hostnames, no account IDs — just a company name and a private repo name. Low severity.              |
| **Amend and force-push** | rewrites the only commit | Cheap _because_ there is exactly one commit. But it is a shared repo: a force-push breaks anyone who has already cloned or forked. |
| **New commit on top**    | none                     | Cleans the tip, leaves history intact and public. Honest about what happened.                                                      |

**An important limitation on option 2:** a force-push does not reliably remove anything from GitHub. Orphaned commits stay reachable by SHA until server-side GC, forks keep independent copies, and caches are outside your control. Force-pushing is a _tidying_ operation here, not a containment one. If the content had been a real credential, rotation would be the only real fix — which is exactly why the scanner's failure message leads with "rotate it".

---

## 7. Architectural decisions

### AD-1 — A hand-rolled scanner rather than gitleaks or trufflehog

**Decided:** a ~200-line POSIX `sh` script with project-specific rules.

**Alternatives:** gitleaks (the standard choice, far more patterns, actively maintained); trufflehog (adds live credential verification); `git-secrets`.

**Why this won:** zero dependencies, so it works on a fresh clone with nothing installed and cannot break because a binary is missing or a version drifted. More importantly, the rules that matter most here are **not in any generic ruleset**: "a private IP inside a fixtures directory is a leak but the same IP in prose is an example", "a Hue application key looks like a 40-char alphanumeric string", "an absolute home path leaks the OS username". A generic scanner would miss all three while catching AWS keys this project will never hold.

**Revisit when:** the pattern list stops fitting in one readable file, or the project gains CI worth running a real scanner in. gitleaks as an _additional_ CI layer would be complementary, not redundant.

### AD-2 — Tiered severity with warnings, not block-everything

**Decided:** block on high-confidence matches, warn on context-dependent ones, and make path decide for device identifiers.

**Alternatives:** block on every match; warn on everything.

**Why this won:** false positives are the actual failure mode of commit hooks — developers learn `--no-verify` and the control becomes theatre. Blocking only where a match reliably implies a leak keeps the block signal trustworthy. Warning on the rest keeps the information without the friction.

**Revisit if:** warnings are being ignored in practice. A warning nobody reads should become either a block or a deleted rule, never a permanent shrug.

### AD-3 — `pre-commit` and `pre-push`, not one or the other

**Decided:** both.

**Why:** `pre-commit` alone cannot see commits made before it existed or with `--no-verify`. `pre-push` alone lets secrets into local history, where removing them needs a rebase. Together the first is cheap prevention and the second is a genuine net.

**Revisit:** never expected. If push scanning becomes slow on a large history, scope it by range — which it already does.

### AD-4 — Hooks activated by a Node script run from `prepare`

**Decided:** `scripts/install-hooks.mjs`, invoked by `pnpm install`.

**Alternatives:** husky (the ecosystem standard); a README instruction; a shell one-liner in `prepare`.

**Why this won:** husky is a dependency that does roughly this. A README instruction is forgotten, and a forgotten hook is indistinguishable from no hook. A shell one-liner cannot be written portably for `sh` _and_ `cmd.exe`. The Node script also fixes the executable bit (§5.3), which nothing else in the chain would.

**Revisit if:** more hook management is needed than activation and chmod.

### AD-5 — The private wordlist lives outside the repo

**Decided:** employer, client, internal-repo and internal-host names go in `.secretwords.local`, which is gitignored. The scanner reads it if present and warns on matches.

**Alternatives:** hardcode the words in `scripts/scan-secrets.sh` (the first version did exactly this); drop the rule entirely.

**Why this won:** the first version was self-defeating in a way worth remembering — **a public scanner that hardcodes the names it exists to catch publishes them.** The rule was added to stop employer identifiers reaching a public repo, and its implementation put two of them there in plain text. Moving the list to an ignored file keeps the mechanism public and reviewable while the sensitive input stays local. It also generalises: a second contributor can maintain their own wordlist without negotiating a shared one.

**Consequence to accept:** the rule is silently inert for anyone without the file. That is the right trade for a _warning_-tier rule, but it would be unacceptable for a blocking one — never move a blocking rule's input out of the repo.

**Revisit if:** the wordlist needs to be shared across machines. The answer then is a secret store or a private submodule, not inlining it.

### AD-6 — `docs/plans/` stays tracked-eligible rather than gitignored

**Decided:** clean the plan docs, do not ignore them.

**Alternatives:** add `docs/plans/` to `.gitignore` so employer detail can never be committed.

**Why this won:** ignoring them removes the author's ability to commit them at all, which is a decision that is not the tooling's to make. Cleaning the content addresses the actual problem — the disclosure — without taking away the choice. The scanner still warns if such identifiers reappear.

---

## 8. References

### Consulted

- Git, _githooks_ — https://git-scm.com/docs/githooks — hook names, stdin format for `pre-push`, and the requirement that a hook be executable
- Git, _gitattributes_ — https://git-scm.com/docs/gitattributes — `text`, `eol`, and `binary` semantics behind §5.2
- Git, _git-config_ — https://git-scm.com/docs/git-config — `core.hooksPath`, `core.fileMode`, `core.autocrlf`
- GitHub Docs, _Removing sensitive data from a repository_ — https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository — the basis for §6's caveat that a force-push is not containment
- gitleaks — https://github.com/gitleaks/gitleaks — the alternative weighed in AD-1
- OWASP, _Secrets Management Cheat Sheet_ — https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html — rotate-on-exposure, and keeping secrets out of source entirely
- Philips Hue developer documentation — https://developers.meethue.com/ — application key semantics and shape, informing the `hue-application-key` rule

### Background reading

- Heather Adkins et al., _Building Secure and Reliable Systems_ (O'Reilly, free online) — the chapters on credential handling and designing controls that fail closed; §5's "silent failure is the worst failure" framing comes from there.
- Julien Vehent, _Securing DevOps_ — secret handling in pipelines, and why prevention at commit time beats detection after the fact.

---

## 9. What the next entry should cover

Back to the v0 plan: task 3, `@monkideck/plugin-api`. Note one interaction with this entry — the plugin manifest's `capabilities.http.hosts` allowlist will contain LAN addresses in real use, so the contract should keep configured device addresses in the **store**, never in a committed manifest.

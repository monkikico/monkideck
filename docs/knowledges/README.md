# MonkiDeck — Knowledges

The engineering logbook. Not a changelog and not API reference: these entries exist so a **human can read them and understand how MonkiDeck works and why it is the way it is**.

Each entry covers a chunk of work that actually landed, and carries:

1. Date and scope
2. A detailed narrative of what was built, written to teach
3. Diagrams and charts (Mermaid) — required, not decorative
4. What was verified, including the failures and their fixes
5. Architectural decisions, at the end, each with alternatives and a revisit trigger
6. References — the API docs, specs, issues, and books actually consulted

If you are new to this codebase, read the entries in order from the bottom.

## Entries

| Date | Entry | Scope |
|---|---|---|
| 2026-08-28 | [Public repository hardening and secret scanning](./2026-08-28-public-repo-secret-scanning.md) | disclosure rules, pre-commit + pre-push scanner |
| 2026-08-28 | [Workspace scaffold and the Rust core/adapter split](./2026-08-28-scaffold-and-core-split.md) | v0 plan tasks 1–2 |

## Related documents

- `docs/plans/2026-08-28-monkideck-architecture-design.md` — the approved architecture and the reasoning behind the stack
- `docs/plans/2026-08-28-monkideck-v0-plan.md` — the 16-task v0 implementation plan these entries work through
- `CLAUDE.md` — architectural invariants and toolchain pins

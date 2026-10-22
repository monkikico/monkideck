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

| Date       | Entry                                                                                                                                    | Scope                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 2026-10-23 | [Fixture capture and the hardware pass: what the devices said back](./2026-10-23-fixture-capture-and-hardware-pass.md)                   | v0 plan task 15 (3 of 4)                        |
| 2026-09-09 | [Coordinator hardening: two failure counters, and a queue that is not a bucket](./2026-09-09-coordinator-hardening.md)                   | v0 plan task 14 (SG-7)                          |
| 2026-08-30 | [The control panel: a view layer that cannot name a plugin](./2026-08-30-control-panel.md)                                               | v0 plan task 13 (SG-6)                          |
| 2026-08-30 | [Reserving a capability: a name with no shape, refused on purpose](./2026-08-30-reserved-bluetooth-capability.md)                        | v0 plan task 12b                                |
| 2026-08-29 | [Connection persistence: a namespace that belongs to no plugin](./2026-08-29-connection-persistence.md)                                  | v0 plan task 12a                                |
| 2026-08-29 | [Host-rendered config forms: rendering a plugin's questions without running a plugin's code](./2026-08-29-host-rendered-config-forms.md) | v0 plan task 12                                 |
| 2026-08-29 | [The Hue driver: a credential, a colour space, and an identity check that promises less than it looks like](./2026-08-29-hue-driver.md)  | v0 plan task 11 (SG-5)                          |
| 2026-08-29 | [The first real driver: writing Elgato without an Elgato](./2026-08-29-elgato-driver.md)                                                 | v0 plan task 10 (SG-4)                          |
| 2026-08-29 | [The thin device model: quantisation, races, and why `===` is the wrong question](./2026-08-29-device-model-and-reconciliation.md)       | v0 plan task 9 (SG-3)                           |
| 2026-08-29 | [Two transports behind one seam: the TypeScript side of the boundary](./2026-08-29-ts-transport-adapter.md)                              | v0 plan task 8                                  |
| 2026-08-28 | [The IPC adapter, and why `pluginId` had to stop being an argument](./2026-08-28-ipc-adapter-and-tokens.md)                              | v0 plan task 7                                  |
| 2026-08-28 | [The Rust core transport: the layer a plugin cannot reach around](./2026-08-28-core-transport.md)                                        | v0 plan task 6 (SG-2)                           |
| 2026-08-28 | [The host plugin loader: where untrusted input becomes trusted](./2026-08-28-host-plugin-loader.md)                                      | v0 plan task 5 (SG-1)                           |
| 2026-08-28 | [`plugin-fake`: the contract's first honest test](./2026-08-28-plugin-fake-conformance.md)                                               | v0 plan task 4                                  |
| 2026-08-28 | [The plugin contract: `@monkideck/plugin-api`](./2026-08-28-plugin-api-contract.md)                                                      | v0 plan task 3 (SG-1)                           |
| 2026-08-28 | [Public repository hardening and secret scanning](./2026-08-28-public-repo-secret-scanning.md)                                           | disclosure rules, pre-commit + pre-push scanner |
| 2026-08-28 | [Workspace scaffold and the Rust core/adapter split](./2026-08-28-scaffold-and-core-split.md)                                            | v0 plan tasks 1–2                               |

## Related documents

- `docs/plans/2026-08-28-monkideck-architecture-design.md` — the approved architecture and the reasoning behind the stack
- `docs/plans/2026-08-28-monkideck-v0-plan.md` — the 16-task v0 implementation plan these entries work through
- `CLAUDE.md` — architectural invariants and toolchain pins
- `docs/manual-smoke.md` — checks that cannot be automated, and why

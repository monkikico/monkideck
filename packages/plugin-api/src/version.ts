/**
 * The one runtime value this package exports.
 *
 * Everything else here is a type, erased at compile time. This constant is the
 * deliberate exception, because the alternative is worse: the host must compare
 * a plugin's declared `apiVersion` against the version it implements, and if
 * that number lived in the host it would be duplicated away from the contract
 * it describes, and would drift.
 *
 * "Types-only" is shorthand for *no dependencies and no behaviour*. One version
 * string breaks neither. Resist adding a second value — the moment this package
 * contains logic, every runtime-loaded plugin has to agree on which copy of
 * that logic it is running against, and the contract stops being free.
 *
 * # Compatibility policy
 *
 * `MAJOR.MINOR`, checked by the host at load time:
 *
 * - **MAJOR must match exactly.** A major bump means an existing field changed
 *   meaning or disappeared; old plugins are refused rather than half-working.
 * - **The plugin's MINOR must be less than or equal to the host's.** A minor
 *   bump is additive, so a plugin written against an older minor is fine. A
 *   plugin written against a *newer* minor may expect a field this host does
 *   not provide, so it is refused.
 *
 * While the contract is unstable, MAJOR is `0` and every change may break.
 */
export const PLUGIN_API_VERSION = "0.1";

/**
 * Finding the plugins that ship inside the app.
 *
 * The **only** file in the host coupled to Vite. `import.meta.glob` is a
 * build-time transform, not a function — it cannot take a computed pattern, it
 * does not exist outside a Vite/Rolldown pipeline, and it cannot be made to
 * return a broken manifest for a test. So discovery is separated from loading:
 * this file answers "what is there", `loader.ts` answers "is it trustworthy",
 * and only the second one needs to be testable against hostile input.
 *
 * That split is what lets `loader.test.ts` cover a manifest with a bad
 * `apiVersion`, a module that throws on import, and a driver missing a method —
 * none of which could be expressed if the loader did its own globbing.
 *
 * It is also the seam that phase 1's runtime plugin loading replaces: a
 * different discovery function reading a plugins directory from disk, with the
 * loader unchanged.
 */

import type { DiscoveredPlugin } from "./loader.js";

/**
 * Pull the plugin's directory name out of a glob key.
 *
 * Keys arrive as the glob-relative path, e.g. `../../plugins/fake/manifest.json`.
 * The directory name is the pairing key between a manifest and its module, and
 * is deliberately *not* trusted as the plugin id — the id comes from the
 * validated manifest, so a directory rename cannot silently re-namespace a
 * plugin's secrets.
 */
function pluginDirectory(globKey: string): string | undefined {
  return /\/plugins\/([^/]+)\//.exec(globKey)?.[1];
}

export function discoverBundledPlugins(): readonly DiscoveredPlugin[] {
  // Manifests eagerly: they are tiny, and the host needs all of them before it
  // can decide what to load. Modules lazily: a plugin whose code fails to parse
  // must not take discovery down with it, and the failure should be attributable
  // to that plugin.
  const manifestModules = import.meta.glob("../../plugins/*/manifest.json", {
    eager: true,
  });
  const pluginModules = import.meta.glob("../../plugins/*/src/index.ts");

  type Candidate = {
    manifest?: unknown;
    load?: () => Promise<unknown>;
    source: string;
  };
  const candidates = new Map<string, Candidate>();

  const candidate = (directory: string, source: string): Candidate => {
    const existing = candidates.get(directory);
    if (existing) return existing;
    const created: Candidate = { source };
    candidates.set(directory, created);
    return created;
  };

  for (const [globKey, module] of Object.entries(manifestModules)) {
    const directory = pluginDirectory(globKey);
    if (!directory) continue;
    // `.default`, not the module namespace. Vite gives a JSON module a named
    // export per top-level key *and* a default — so passing the namespace object
    // straight to the schema fails on an unexpected `default` key, which reads
    // as a manifest error when it is really a bundler detail.
    candidate(directory, `packages/plugins/${directory}`).manifest = (
      module as { default?: unknown }
    ).default;
  }

  for (const [globKey, load] of Object.entries(pluginModules)) {
    const directory = pluginDirectory(globKey);
    if (!directory) continue;
    candidate(directory, `packages/plugins/${directory}`).load = load;
  }

  return (
    [...candidates.entries()]
      // Sorted so load order — and therefore which duplicate id wins, and the
      // order refusals appear in — does not depend on filesystem enumeration.
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([directory, found]) => ({
        source: found.source,
        manifest: found.manifest,
        load:
          found.load ??
          (() =>
            Promise.reject(
              new Error(
                `packages/plugins/${directory} has a manifest but no src/index.ts`,
              ),
            )),
      }))
  );
}

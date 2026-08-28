import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ScaffoldCheck } from "@monkideck/ui";

/** Mirrors `monkideck_core::Health`, which serialises as camelCase. */
type CoreHealth = {
  coreVersion: string;
  ok: boolean;
};

/**
 * True only when running inside the Tauri webview. `pnpm dev` in a normal
 * browser has no IPC bridge, and calling `invoke` there hangs rather than
 * failing fast — so check before calling instead of relying on a rejection.
 */
function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

export function App() {
  const [coreStatus, setCoreStatus] = useState("checking…");

  useEffect(() => {
    if (!isTauri()) {
      setCoreStatus("not running under Tauri (browser dev)");
      return;
    }

    let cancelled = false;

    invoke<CoreHealth>("core_health")
      .then((health) => {
        if (cancelled) return;
        setCoreStatus(
          health.ok
            ? `core ${health.coreVersion} · ok`
            : `core ${health.coreVersion} · not ok`,
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setCoreStatus(`IPC failed: ${String(err)}`);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return <ScaffoldCheck coreStatus={coreStatus} />;
}

import { useEffect, useState } from "react";

import { deviceActions, messageOf } from "@monkideck/host";
import { ErrorBanner, ThemeToggle, useThemePreference } from "@monkideck/ui";

import { AddConnection } from "./AddConnection";
import "./app.css";
import { DeviceList } from "./DeviceList";
import { launch, type Startup } from "./session";

type View = "devices" | "add";

/**
 * The panel.
 *
 * Three states and no router: launching, launched, or failed to launch. A
 * router would be four dependencies and a URL scheme for an app with two
 * screens and no addressable pages — there is nothing here worth linking to.
 */
export function App() {
  const [preference, setPreference] = useThemePreference();
  const [startup, setStartup] = useState<Startup | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [view, setView] = useState<View>("devices");

  useEffect(() => {
    let cancelled = false;
    launch(deviceActions())
      .then((result) => {
        if (!cancelled) setStartup(result);
      })
      .catch((thrown: unknown) => {
        if (!cancelled) setFailure(messageOf(thrown));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="mk-app">
      <div className="mk-app__bar">
        <h1 className="mk-app__title">MonkiDeck</h1>
        <div className="mk-app__tools">
          {startup?.session.transportKind === "browser" ? (
            // Only shown when the real transport is absent. Nobody should be
            // able to mistake a recorded fixture for a light on the network.
            <span className="mk-app__mode">Browser preview — no device access</span>
          ) : null}
          {startup && view === "devices" ? (
            <button
              type="button"
              className="mk-button"
              onClick={() => {
                setView("add");
              }}
            >
              Add a light
            </button>
          ) : null}
          <ThemeToggle preference={preference} onChange={setPreference} />
        </div>
      </div>

      {failure === undefined ? null : (
        <ErrorBanner
          title="MonkiDeck could not start"
          detail={failure}
          // No retry: a launch that threw left the capability table in an
          // unknown state, and the only honest recovery is a fresh window.
        />
      )}

      {startup === undefined && failure === undefined ? (
        <p className="mk-app__loading">Loading plugins…</p>
      ) : null}

      {startup === undefined ? null : view === "add" ? (
        <AddConnection
          session={startup.session}
          onDone={() => {
            setView("devices");
          }}
          onCancel={() => {
            setView("devices");
          }}
        />
      ) : (
        <DeviceList
          session={startup.session}
          problems={startup.problems}
          onAdd={() => {
            setView("add");
          }}
        />
      )}
    </main>
  );
}

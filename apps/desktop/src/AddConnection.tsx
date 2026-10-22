import { useCallback, useState } from "react";

import { deviceActions, type DriverEntry } from "@monkideck/host";
import { ConfigForm } from "@monkideck/ui";

import "./app.css";
import { adopt, type Session } from "./session";
import {
  useRegistration,
  type Connected,
  type RegistrationTarget,
} from "./useRegistration";

export type AddConnectionProps = {
  readonly session: Session;
  onDone(): void;
  onCancel(): void;
};

/**
 * Pick a driver, answer its questions, connect.
 *
 * The picker renders `displayName` from each loaded plugin's manifest and hands
 * the ids straight back to the host. It never compares one against a literal —
 * there is no list of known plugins in this file, and there must not be, or the
 * panel stops working the moment a plugin is added.
 */
export function AddConnection({ session, onDone, onCancel }: AddConnectionProps) {
  const [target, setTarget] = useState<RegistrationTarget | undefined>(undefined);
  const entries = session.registry.driverEntries;

  if (!target) {
    return (
      <div className="mk-app__section">
        <h2 className="mk-app__title">Add a light</h2>
        {entries.length === 0 ? (
          <p className="mk-app__loading">
            No drivers are loaded, so there is nothing to connect to.
          </p>
        ) : (
          <div className="mk-picker">
            {entries.map((entry: DriverEntry) => (
              <button
                key={`${entry.pluginId}/${entry.driverId}`}
                type="button"
                className="mk-picker__option"
                onClick={() => {
                  setTarget({
                    pluginId: entry.pluginId,
                    driverId: entry.driverId,
                    displayName: entry.displayName,
                    driver: entry.driver,
                  });
                }}
              >
                <span className="mk-picker__name">{entry.displayName}</span>
                <span className="mk-picker__driver">{entry.driverId}</span>
              </button>
            ))}
          </div>
        )}
        <div>
          <button
            type="button"
            className="mk-button mk-button--quiet"
            onClick={onCancel}
          >
            Back
          </button>
        </div>
      </div>
    );
  }

  return (
    <RegistrationFlow
      session={session}
      target={target}
      onDone={onDone}
      onCancel={onCancel}
    />
  );
}

/**
 * Split out so the hook is only mounted once a driver is chosen.
 *
 * `useRegistration` needs a driver, and calling it with a placeholder would
 * mean a connect loop that exists before there is anything to connect to.
 */
function RegistrationFlow({
  session,
  target,
  onDone,
  onCancel,
}: {
  session: Session;
  target: RegistrationTarget;
  onDone(): void;
  onCancel(): void;
}) {
  const onConnected = useCallback(
    (connected: Connected) => {
      // `connect` already reported the devices, so publishing them here means
      // the panel is populated the instant it reappears — no extra round trip,
      // and no empty flash before the first read lands.
      //
      // `adopt` rather than a bare `sync`, so the connection's poll loop starts
      // with it. A synced-but-unwatched connection shows every card as
      // `unknown` for ever.
      adopt(
        session,
        {
          pluginId: connected.target.pluginId,
          driverId: connected.target.driverId,
          connectionId: connected.connectionId,
        },
        connected.devices,
        deviceActions(),
      );
      onDone();
    },
    [onDone, session],
  );

  const registration = useRegistration(target, {
    connections: session.connections,
    onConnected,
  });

  return (
    <div className="mk-app__section">
      <ConfigForm
        schema={registration.schema}
        stepIndex={registration.stepIndex}
        busy={registration.busy}
        {...(registration.stepError === undefined
          ? {}
          : { stepError: registration.stepError })}
        {...(registration.awaitState === undefined
          ? {}
          : { awaitState: registration.awaitState })}
        onSubmitStep={registration.submitStep}
        onRetry={registration.retry}
        onCancel={onCancel}
      />
    </div>
  );
}

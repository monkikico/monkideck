import { useDevice, useDeviceIds } from "@monkideck/host";
import { DeviceCard, EmptyState, ErrorBanner } from "@monkideck/ui";

import "./app.css";
import { type Session } from "./session";

export type DeviceListProps = {
  readonly session: Session;
  /** Plugins that would not load, records that would not parse. */
  readonly problems: readonly string[];
  onAdd(): void;
};

/**
 * One device, subscribed to on its own.
 *
 * A component per device is the point rather than a detail: `useDevice(id)`
 * re-renders only when *that* device changes, so a light being polled does not
 * repaint the other five. The store is built for that — see its header on
 * structural sharing — and reading the whole map here would throw it away.
 *
 * # No read effect
 *
 * This component used to fire one `readState` per device the first time it saw
 * one, guarded by a ref against StrictMode's double effect. That is now the
 * coordinator's first cycle, which happens the moment the connection is
 * adopted — before this component mounts.
 *
 * Removing it was the point of moving polling into the host rather than a
 * tidy-up afterwards: a read per mounted card is a request rate set by what the
 * user has scrolled into view, and it cannot be spaced, because each card only
 * knows about itself.
 */
function DeviceRow({
  session,
  id,
  onAdd,
}: {
  session: Session;
  id: string;
  onAdd(): void;
}) {
  const entry = useDevice(id);
  if (!entry) return null;

  return (
    <DeviceCard
      descriptor={entry.descriptor}
      status={entry.status}
      {...(entry.state === undefined ? {} : { state: entry.state })}
      {...(entry.error === undefined ? {} : { error: entry.error })}
      // Re-registering is the add flow run again: the driver's own schema is
      // what asks for whatever the credential needs, so there is no second
      // "re-pair" path to write and none to keep in step with the first.
      onReRegister={onAdd}
      // Straight to the coordinator, which debounces, coalesces, and sends the
      // write ahead of any queued poll. The card is free to call this on every
      // frame of a drag.
      onApply={(patch) => {
        session.coordinator.apply(id, patch);
      }}
    />
  );
}

export function DeviceList({ session, problems, onAdd }: DeviceListProps) {
  const ids = useDeviceIds();

  return (
    <div className="mk-app__section">
      {problems.length === 0 ? null : (
        <ErrorBanner title="Some things did not start" details={problems} tone="warn" />
      )}

      {ids.length === 0 ? (
        <EmptyState
          title="No lights yet"
          body="MonkiDeck talks to lights on your network. Add one to get started — nothing is discovered automatically, so you will need its address."
          actionLabel="Add a light"
          onAction={onAdd}
        />
      ) : (
        <div className="mk-app__devices">
          {ids.map((id) => (
            <DeviceRow key={id} session={session} id={id} onAdd={onAdd} />
          ))}
        </div>
      )}
    </div>
  );
}

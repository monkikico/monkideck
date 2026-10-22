import "./device-card.css";
import { STATUS_PRESENTATION, type DeviceCardStatus } from "./status";

export type StatusBadgeProps = {
  readonly status: DeviceCardStatus;
};

/**
 * The one place a status becomes words.
 *
 * `role="status"` rather than a plain span: this is the element that changes
 * when a write lands or a light drops off the network, and a screen-reader user
 * who is not looking at the card still needs to hear it. Not `role="alert"` —
 * that interrupts, and "Applying…" is not worth interrupting for.
 */
export function StatusBadge({ status }: StatusBadgeProps) {
  const presentation = STATUS_PRESENTATION[status];
  return (
    <span className="mk-badge" data-tone={presentation.tone} role="status">
      {presentation.label}
    </span>
  );
}

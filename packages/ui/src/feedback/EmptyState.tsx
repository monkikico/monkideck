import type { ReactNode } from "react";

import "./feedback.css";

export type EmptyStateProps = {
  readonly title: string;
  readonly body: ReactNode;
  readonly actionLabel?: string;
  onAction?(): void;
};

/**
 * Nothing to show, and what to do about it.
 *
 * Both halves matter. An empty panel that only says "No devices" is a dead end;
 * the state that has no content is exactly the state where the user most needs
 * the next step put in front of them.
 */
export function EmptyState({ title, body, actionLabel, onAction }: EmptyStateProps) {
  return (
    <div className="mk-empty">
      <h2 className="mk-empty__title">{title}</h2>
      <p className="mk-empty__body">{body}</p>
      {actionLabel !== undefined && onAction ? (
        <button type="button" className="mk-empty__action" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

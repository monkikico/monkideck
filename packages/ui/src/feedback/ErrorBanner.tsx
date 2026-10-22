import "./feedback.css";

export type ErrorBannerProps = {
  readonly title: string;
  /** A single sentence. Use `details` for a list. */
  readonly detail?: string;
  /**
   * Several problems of the same kind — refused plugins, connections that would
   * not restore. Rendered as a list so ten of them do not become one wall.
   */
  readonly details?: readonly string[];
  /** `danger` by default. `warn` for something recoverable. */
  readonly tone?: "danger" | "warn";
  readonly actionLabel?: string;
  onAction?(): void;
};

/**
 * A problem that is about the app rather than about one device.
 *
 * `role="alert"` is deliberate and is the difference from `StatusBadge`: a
 * plugin that refused to load, or a connection that could not be restored, is
 * something the user has to be told rather than something they may notice. It
 * appears once, at the top, and it does not interrupt anything else.
 *
 * The strings come from the host and from drivers, so they are rendered as
 * text and never as markup — the rule the whole package is held to by
 * `no-plugin-markup.test.ts`.
 */
export function ErrorBanner({
  title,
  detail,
  details,
  tone = "danger",
  actionLabel,
  onAction,
}: ErrorBannerProps) {
  return (
    <div className="mk-banner" data-tone={tone} role="alert">
      <div className="mk-banner__body">
        <p className="mk-banner__title">{title}</p>
        {detail === undefined ? null : <p className="mk-banner__detail">{detail}</p>}
        {details === undefined || details.length === 0 ? null : (
          <ul className="mk-banner__list">
            {details.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </div>
      {actionLabel !== undefined && onAction ? (
        <button type="button" className="mk-banner__action" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Theme preference: the one piece of UI state that lives outside React.
 *
 * `light-dark()` resolves against the root element's `color-scheme`, so
 * switching theme means writing an attribute on `<html>` — not re-rendering a
 * provider and threading a value through context. That makes the state
 * genuinely global, and a hook that owned it in React would be lying about
 * where it lives.
 *
 * # "system" is a value, not the absence of one
 *
 * Three preferences, not a boolean. A user who has chosen "follow the OS" wants
 * the app to *keep* following it when they change the OS setting at dusk, which
 * a resolved light/dark boolean cannot express — it would freeze whatever the
 * OS happened to say at first launch.
 */

const STORAGE_KEY = "monkideck.theme";

export const THEME_PREFERENCES = ["system", "light", "dark"] as const;

export type ThemePreference = (typeof THEME_PREFERENCES)[number];

export function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === "string" &&
    (THEME_PREFERENCES as readonly string[]).includes(value)
  );
}

/**
 * Apply a preference to a root element.
 *
 * `system` **removes** the attribute rather than setting it to `"system"`, so
 * the CSS needs no third case: with no attribute, `color-scheme: light dark`
 * from the stylesheet applies and the OS decides.
 */
export function applyThemePreference(
  root: HTMLElement,
  preference: ThemePreference,
): void {
  if (preference === "system") {
    root.removeAttribute("data-mk-theme");
    return;
  }
  root.setAttribute("data-mk-theme", preference);
}

/**
 * Read the stored preference.
 *
 * Every access is wrapped: `localStorage` throws rather than returning null
 * when storage is disabled or the page is in a partitioned context, and a
 * theme preference is not worth taking the app down for. An unreadable or
 * unrecognised value falls back to `system`, which is also the correct default
 * for a first run.
 */
export function readThemePreference(): ThemePreference {
  try {
    const stored: unknown = globalThis.localStorage?.getItem(STORAGE_KEY);
    return isThemePreference(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

export function writeThemePreference(preference: ThemePreference): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, preference);
  } catch {
    // Losing the preference across restarts is an acceptable outcome; failing
    // to change the theme the user just clicked is not.
  }
}

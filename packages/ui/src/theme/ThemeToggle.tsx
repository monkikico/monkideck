import { useCallback, useEffect, useState } from "react";

import "./theme.css";
import {
  THEME_PREFERENCES,
  applyThemePreference,
  readThemePreference,
  writeThemePreference,
  type ThemePreference,
} from "./theme";

/**
 * Owns the theme preference and keeps the document in step with it.
 *
 * The initialiser reads storage lazily so the first paint is already correct;
 * an effect that applied the stored value after mount would flash the default
 * theme on every launch.
 */
export function useThemePreference(): readonly [
  ThemePreference,
  (next: ThemePreference) => void,
] {
  const [preference, setPreference] = useState<ThemePreference>(readThemePreference);

  useEffect(() => {
    applyThemePreference(document.documentElement, preference);
  }, [preference]);

  const choose = useCallback((next: ThemePreference) => {
    setPreference(next);
    writeThemePreference(next);
  }, []);

  return [preference, choose] as const;
}

const LABELS: Readonly<Record<ThemePreference, string>> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

export type ThemeToggleProps = {
  readonly preference: ThemePreference;
  onChange(next: ThemePreference): void;
};

/**
 * A three-way segmented control.
 *
 * `radiogroup` rather than a set of buttons, because that is what it is: three
 * mutually exclusive options where one is always chosen. Screen readers
 * announce "2 of 3" for free, and arrow-key navigation is the platform's job
 * rather than ours.
 */
export function ThemeToggle({ preference, onChange }: ThemeToggleProps) {
  return (
    <div className="mk-theme-toggle" role="radiogroup" aria-label="Theme">
      {THEME_PREFERENCES.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={option === preference}
          className="mk-theme-toggle__option"
          onClick={() => {
            onChange(option);
          }}
        >
          {LABELS[option]}
        </button>
      ))}
    </div>
  );
}

/**
 * `@monkideck/ui` — the view layer.
 *
 * Two rules hold this package together, and both are enforced rather than
 * documented:
 *
 * 1. **It renders plugin data, never plugin markup**, and it never learns which
 *    plugin produced what it is rendering. Controls are gated on
 *    `DeviceDescriptor.supports`; the identifier `pluginId` does not appear in
 *    any shipped source here. See `config-form/__tests__/no-plugin-markup.test.ts`.
 * 2. **It depends on the contract, not the host.** Every prop is a
 *    `@monkideck/plugin-api` type or a primitive, so a component can be
 *    rendered in a test with no transport, no store and no plugins loaded.
 */

export { ConfigForm } from "./config-form/ConfigForm";
export type { ConfigFormProps } from "./config-form/ConfigForm";

export { AwaitActionStep } from "./config-form/AwaitActionStep";
export type {
  AwaitActionState,
  AwaitActionStepProps,
} from "./config-form/AwaitActionStep";

export { ConfigFieldControl } from "./config-form/fields/ConfigFieldControl";
export type { ConfigFieldControlProps } from "./config-form/fields/ConfigFieldControl";

export {
  MAX_AWAIT_TIMEOUT_MS,
  MAX_PATTERN_LENGTH,
  MAX_POLL_INTERVAL_MS,
  MAX_VALIDATED_LENGTH,
  MIN_AWAIT_TIMEOUT_MS,
  MIN_POLL_INTERVAL_MS,
  clampAwaitTimings,
  compilePattern,
  splitValues,
  validateField,
  validateStep,
} from "./config-form/validate";
export type { FieldProblem, SplitValues } from "./config-form/validate";

export { BrightnessSlider } from "./controls/BrightnessSlider";
export type { BrightnessSliderProps } from "./controls/BrightnessSlider";
export { ColorPicker } from "./controls/ColorPicker";
export type { ColorPickerProps } from "./controls/ColorPicker";
export { TemperatureSlider } from "./controls/TemperatureSlider";
export type { TemperatureSliderProps } from "./controls/TemperatureSlider";
export { Toggle } from "./controls/Toggle";
export type { ToggleProps } from "./controls/Toggle";
export { useSliderDraft } from "./controls/slider-draft";
export type { SliderDraft } from "./controls/slider-draft";

export { DeviceCard } from "./device-card/DeviceCard";
export type { DeviceCardProps } from "./device-card/DeviceCard";
export { StatusBadge } from "./device-card/StatusBadge";
export type { StatusBadgeProps } from "./device-card/StatusBadge";
export { STATUS_PRESENTATION, needsReRegistration } from "./device-card/status";
export type {
  DeviceCardStatus,
  StatusPresentation,
  StatusTone,
} from "./device-card/status";
export {
  DEFAULT_HSV,
  availableModes,
  colorForMode,
  defaultKelvin,
  remember,
} from "./device-card/color-mode";
export type { ColorMode, RememberedColors } from "./device-card/color-mode";

export { EmptyState } from "./feedback/EmptyState";
export type { EmptyStateProps } from "./feedback/EmptyState";
export { ErrorBanner } from "./feedback/ErrorBanner";
export type { ErrorBannerProps } from "./feedback/ErrorBanner";

export { ThemeToggle, useThemePreference } from "./theme/ThemeToggle";
export type { ThemeToggleProps } from "./theme/ThemeToggle";
export {
  THEME_PREFERENCES,
  applyThemePreference,
  isThemePreference,
  readThemePreference,
  writeThemePreference,
} from "./theme/theme";
export type { ThemePreference } from "./theme/theme";

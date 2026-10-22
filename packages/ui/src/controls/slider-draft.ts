/**
 * Holding a slider still while the user drags it.
 *
 * # The problem
 *
 * A slider is a controlled component whose value comes from the device store,
 * and that store changes underneath it — a poll lands, another client moves the
 * light, an optimistic write settles. If the thumb rendered the store value
 * directly, any of those arriving mid-drag would teleport the thumb out from
 * under the pointer.
 *
 * So while a drag is in progress the component shows its own draft, and the
 * store is ignored. When the drag ends the draft is dropped and the store is
 * authoritative again.
 *
 * # Why the drop is not a flash of the old value
 *
 * Because `beginApply` is optimistic and synchronous: by the time `commit`
 * returns, the store already holds what was just asked for. The draft is
 * therefore released onto an equal value, not an old one. That is a real
 * dependency on the store's behaviour rather than a coincidence, so it is
 * written down here — a store that only updated on the driver's reply would
 * make this blink, and the fix would be to keep the draft until the write
 * settles, not to change this file.
 *
 * # Why commit and not change
 *
 * A drag emits a value per pointer move. Sending each one is a burst of writes
 * per second at a Hue bridge that tolerates about ten in total. Radix
 * distinguishes `onValueChange` (every step) from `onValueCommit` (pointer up,
 * or a keyboard step), and only the second is an intent.
 *
 * That is not debouncing, and it deliberately is not: the host coordinator owns
 * rate limiting (plan task 14), and a second throttle invented here would have
 * to be reconciled with the real one later. Commit-only needs no timer and no
 * reconciliation.
 */

import { useCallback, useState } from "react";

export type SliderDraft = {
  /** What the slider should render right now. */
  readonly shown: number;
  /** True while the user is dragging — the store is not being rendered. */
  readonly dragging: boolean;
  onChange(next: number): void;
  onCommit(next: number): void;
};

export function useSliderDraft(
  value: number,
  commit: (next: number) => void,
): SliderDraft {
  const [draft, setDraft] = useState<number | null>(null);

  const onChange = useCallback((next: number) => {
    setDraft(next);
  }, []);

  const onCommit = useCallback(
    (next: number) => {
      // Both happen in one React batch, so the order between them is not
      // load-bearing and this does not try to make it look like it is. What
      // makes the release seamless is the store: `commit` reaches `beginApply`,
      // which writes optimistically, so `value` already equals `next` by the
      // time the draft is gone.
      //
      // A `commit` that throws is left to propagate. In this app it cannot —
      // the handler is an async `applyToDevice` that turns every failure into a
      // device status — so catching it here would only hide a bug in a caller
      // that was never supposed to throw.
      setDraft(null);
      commit(next);
    },
    [commit],
  );

  return { shown: draft ?? value, dragging: draft !== null, onChange, onCommit };
}

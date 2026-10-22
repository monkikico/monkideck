/**
 * JSON value types, and a compile-time serialisability check.
 *
 * # Why this exists
 *
 * In v0 plugins share the webview realm with the host, so nothing at runtime
 * forces payloads to be serialisable — an accidental `Date` or `Map` in a
 * payload type works fine today and breaks the day plugins move into a Worker
 * or a separate process. By then the offending type is load-bearing.
 *
 * `IsSerialisable<T>` makes that failure a type error now, years before it
 * would otherwise surface.
 *
 * # What the rule applies to
 *
 * It applies to **payload** types: manifests, config values, device state,
 * errors, HTTP request/response bodies, store values, log fields — anything
 * that is *data* moving between host and plugin.
 *
 * It deliberately does **not** apply to `PluginContext` or `DriverPlugin`.
 * Those are RPC *surfaces*: objects whose whole purpose is to hold methods. A
 * driver is behaviour and cannot be serialised by definition. When plugins
 * move out-of-realm, those interfaces become proxies and their method calls
 * become messages — which is exactly why their arguments and return values
 * must be serialisable even though the interfaces themselves are not. This is
 * the same split the Language Server Protocol and the VS Code extension host
 * make.
 */

export type JsonPrimitive = string | number | boolean | null;

/**
 * Object values are `JsonValue | undefined`, not just `JsonValue`.
 *
 * This matters and was found the first time a driver tried to persist real
 * state. `LightState.color` is optional, so its type is `LightColor |
 * undefined`, and a strict `{ [k: string]: JsonValue }` therefore rejected the
 * whole type — making `store.set(key, state)` impossible for any payload with
 * an optional field, which is most of them.
 *
 * Allowing `undefined` is also the accurate model: `JSON.stringify` drops
 * undefined properties, which is exactly what an absent optional field means.
 * It does not weaken the check — `Date`, `Map` and functions are still not
 * assignable, as the negative cases in the contract test prove.
 */
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };

export type JsonObject = { readonly [key: string]: JsonValue | undefined };

/**
 * Types that survive neither `JSON.stringify` nor `structuredClone` in a way
 * that preserves meaning.
 *
 * `Date` is the subtle one: it *does* survive `structuredClone`, but it does
 * not survive JSON, and the Tauri IPC boundary is JSON. Allowing it would mean
 * a payload that works across a Worker and silently degrades to a string
 * across IPC — a difference that shows up as a bug in device code, far from
 * its cause. Use an ISO-8601 string or epoch milliseconds instead.
 */
type NotSerialisable =
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | ((...args: any[]) => unknown)
  | Date
  | RegExp
  | Error
  | Map<unknown, unknown>
  | Set<unknown>
  | WeakMap<object, unknown>
  | WeakSet<object>
  | symbol
  | bigint;

/**
 * `true` when every reachable member of `T` can cross a JSON boundary.
 *
 * `undefined` counts as serialisable because `JSON.stringify` drops undefined
 * properties, which is the intended meaning of an optional field.
 */
export type IsSerialisable<T> = [T] extends [never]
  ? true
  : T extends undefined
    ? true
    : // Cheap short-circuit, and sound: anything already assignable to JsonValue
      // is serialisable by definition. This also stops the recursive walk below
      // from descending into `JsonValue` itself, which is self-referential and
      // would otherwise risk "type instantiation is excessively deep".
      //
      // It does not weaken the check. TypeScript grants implicit index
      // signatures to type *aliases* but not to interfaces or classes, so
      // `Date`, `Map`, `Set`, `RegExp` and `Error` are not assignable to
      // JsonValue and fall through to the NotSerialisable branch. Optional
      // properties also fall through, because `X | undefined` is not a
      // JsonValue — which is exactly the case the mapped walk exists to handle.
      T extends JsonValue
      ? true
      : T extends NotSerialisable
        ? false
        : T extends readonly (infer U)[]
          ? IsSerialisable<U>
          : T extends object
            ? { [K in keyof T]-?: IsSerialisable<T[K]> }[keyof T] extends true
              ? true
              : false
            : false;

/**
 * Compile-time assertion. `Expect<IsSerialisable<Foo>>` fails to typecheck if
 * `Foo` contains anything that cannot cross the boundary.
 */
export type Expect<T extends true> = T;

import getNativeModule from './nativeModule';
import type {ConfigsUpdatedEvent, Spec} from './nativeSpecs/NativeAmplyModule';

/** A config value: what JSON holds. */
export type ConfigValue = string | number | boolean | null | ConfigValue[] | {[key: string]: ConfigValue};

/** Returned by {@link configs.addListener}. Keep it: `remove()` is the only way to stop the calls. */
export type ConfigsSubscription = {remove: () => void};

/** Called with the keys of the configs whose values changed. */
export type ConfigsListener = (keys: string[]) => void;

/**
 * Calls [read] on the native module, or answers [fallback] when the module, the method or the
 * call is not there. Reads must never throw into the host's render path.
 */
function readNative<T>(read: (native: Spec) => T, fallback: T): T {
  try {
    return read(getNativeModule());
  } catch {
    return fallback;
  }
}

function unwrapValue(wrapped: unknown): unknown {
  if (wrapped == null || typeof wrapped !== 'object') {
    return undefined;
  }
  return (wrapped as {value?: unknown}).value;
}

/** The value at [path], or null when it is absent OR is an explicit JSON null (see {@link has}). */
function get(path: string): ConfigValue {
  if (typeof path !== 'string') {
    return null;
  }
  const value = readNative(native => unwrapValue(native.configsGet(path)), undefined);
  return value === undefined ? null : (value as ConfigValue);
}

/** Whether [path] exists — true for an explicit JSON null as well. */
function has(path: string): boolean {
  if (typeof path !== 'string') {
    return false;
  }
  return readNative(native => native.configsHas(path), false) === true;
}

/** The string at [path], or [defaultValue] when it is absent or not a string. */
function getString(path: string, defaultValue: string): string {
  if (typeof path !== 'string') {
    return defaultValue;
  }
  const value: unknown = readNative(native => native.configsGetString(path, defaultValue), defaultValue);
  return typeof value === 'string' ? value : defaultValue;
}

/** The number at [path] (integer or fractional), or [defaultValue] when it is absent or not a number. */
function getNumber(path: string, defaultValue: number): number {
  if (typeof path !== 'string') {
    return defaultValue;
  }
  const value: unknown = readNative(native => native.configsGetNumber(path, defaultValue), defaultValue);
  return typeof value === 'number' ? value : defaultValue;
}

/** The boolean at [path], or [defaultValue] when it is absent or not a boolean. */
function getBool(path: string, defaultValue: boolean): boolean {
  if (typeof path !== 'string') {
    return defaultValue;
  }
  const value: unknown = readNative(native => native.configsGetBool(path, defaultValue), defaultValue);
  return typeof value === 'boolean' ? value : defaultValue;
}

/** The keys of every config on this device. */
function keys(): string[] {
  const value: unknown = readNative(native => native.configsKeys(), []);
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [];
}

/**
 * The published revision number of config [key] installed on this device, or null when it has
 * none. A preview never changes it.
 */
function revision(key: string): number | null {
  if (typeof key !== 'string') {
    return null;
  }
  const value = readNative(native => unwrapValue(native.configsRevision(key)), undefined);
  return typeof value === 'number' ? value : null;
}

/** Whether a draft preview (opened from a "Test on device" link) is shown for [key] right now. */
function isPreview(key: string): boolean {
  if (typeof key !== 'string') {
    return false;
  }
  return readNative(native => native.configsIsPreview(key), false) === true;
}

/**
 * The revision of the built-in config defaults this app build carries (`amply bundle` writes
 * them into the app), or null when it carries none, they could not be read, or before
 * `initialize`. Fixed for the life of the app process once the SDK is up.
 *
 * A key with no published value on this device reads its built-in default: `has` is true,
 * `revision` is null, `isPreview` is false.
 */
function defaultsRevision(): number | null {
  const value = readNative(native => unwrapValue(native.configsDefaultsRevision()), undefined);
  return typeof value === 'number' ? value : null;
}

function changedKeys(event: ConfigsUpdatedEvent | undefined): string[] {
  const raw: unknown = event?.keys;
  return Array.isArray(raw) ? raw.filter((key): key is string => typeof key === 'string') : [];
}

/**
 * Calls [listener] with the keys whose values changed, every time they do: the built-in defaults
 * and the cached copy installed at start, a new copy from the network, or a preview. Add it before the first read so
 * no change slips between the two. **Keep the returned handle** — `remove()` stops the calls.
 */
function addListener(listener: ConfigsListener): ConfigsSubscription {
  let subscription: {remove?: () => void} | null | undefined = null;
  try {
    subscription = getNativeModule().onConfigsUpdated(event => {
      try {
        listener(changedKeys(event));
      } catch (error) {
        // Not the message: it is the host's and may carry personal data.
        console.warn(
          `[Amply] A configs listener threw ${error instanceof Error ? error.name : typeof error}`,
        );
      }
    });
  } catch {
    subscription = null;
  }
  let removed = false;
  return {
    remove: () => {
      if (removed) {
        return;
      }
      removed = true;
      subscription?.remove?.();
    },
  };
}

/**
 * The project's configs: named JSON values published in Amply, delivered to every install.
 *
 * Reads are synchronous and never throw: they read the values installed on this device. At start
 * the built-in defaults shipped inside the app (if any) and the cached copy from the previous run
 * are installed; the network copy is fetched at every session start. A published value always
 * wins over a built-in default; a config deleted in Amply reads as absent. Until something lands,
 * and before `initialize`, every read answers "absent" — null, `false`, or your default. Add a
 * listener to learn when values arrive or change.
 *
 * A path is the config key, then `.`-separated steps: a member name on an object, an index on an
 * array — `configs.get('paywall.items.0')`. The typed getters never convert: the string `"true"`
 * is not a boolean, so `getBool` returns the default for it.
 *
 * Every install can read configs: never put passwords or API secrets in them.
 */
export const configs = {
  get,
  has,
  getString,
  getNumber,
  getBool,
  keys,
  revision,
  isPreview,
  defaultsRevision,
  addListener,
};

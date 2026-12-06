import type {ConfigValue, configs as sdkConfigs} from '@amplytools/react-native-amply-sdk';

/** The read half of the SDK's `configs` object — everything the Configs card calls. */
export type ConfigsReader = Pick<
  typeof sdkConfigs,
  'get' | 'has' | 'getString' | 'getNumber' | 'getBool' | 'keys' | 'revision' | 'isPreview'
>;

/** The `defaults rev` line (SAMPLE_APP_SPEC.md §3.2): the built-in defaults this build carries. */
export function describeDefaultsRevision(revision: number | null): string {
  return revision === null ? '— (no built-in defaults)' : String(revision);
}

/** What a typed getter answered: the value at the path, or the caller's default. */
export type TypedRead<T> = {kind: 'value'; value: T} | {kind: 'default'};

export type ConfigType = 'absent' | 'null' | 'object' | 'array' | 'string' | 'number' | 'boolean';

/** One row of the configs list (SAMPLE_APP_SPEC.md §3.2). */
export type ConfigRow = {
  key: string;
  type: ConfigType;
  /** The value as one line of compact JSON, so `"3"` and `3` cannot be confused. */
  json: string;
  /** The published revision installed on this device; a preview never changes it. */
  revision: number | null;
  preview: boolean;
  /**
   * The value comes from the app's built-in defaults: present, not a preview, and no published
   * revision — a published value always has one.
   */
  builtIn: boolean;
};

/** One path read through every public getter, the way a host would read it. */
export type PathProbe = {
  path: string;
  has: boolean;
  type: ConfigType;
  value: ConfigValue;
  string: TypedRead<string>;
  number: TypedRead<number>;
  bool: TypedRead<boolean>;
};

/**
 * Reads [read] twice with two different defaults. A getter that answers its own default both times
 * found nothing it could return at that path — absent, or not of its type; anything else is the
 * stored value, including one that happens to equal a default. This is what lets the card say
 * `default` rather than print a default that could be mistaken for a stored value.
 */
export function readTyped<T>(read: (fallback: T) => T, first: T, second: T): TypedRead<T> {
  const a = read(first);
  const b = read(second);
  return a === first && b === second ? {kind: 'default'} : {kind: 'value', value: a};
}

export function configType(has: boolean, value: ConfigValue): ConfigType {
  if (!has) {
    return 'absent';
  }
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'object';
  }
}

/** One row per `keys()`, sorted. Never throws: the SDK's reads never do. */
export function readConfigRows(reader: ConfigsReader): ConfigRow[] {
  return [...reader.keys()].sort().map(key => {
    const has = reader.has(key);
    const value = reader.get(key);
    const type = configType(has, value);
    const revision = reader.revision(key);
    const preview = reader.isPreview(key);
    return {
      key,
      type,
      json: type === 'absent' ? '—' : JSON.stringify(value),
      revision,
      preview,
      builtIn: has && !preview && revision === null,
    };
  });
}

export function probePath(reader: ConfigsReader, path: string): PathProbe {
  const has = reader.has(path);
  const value = reader.get(path);
  return {
    path,
    has,
    type: configType(has, value),
    value,
    // Printable defaults: a NUL does not survive the trip through the iOS bridge's C strings.
    string: readTyped(fallback => reader.getString(path, fallback), '<default a>', '<default b>'),
    number: readTyped(fallback => reader.getNumber(path, fallback), -1.5, -2.5),
    bool: readTyped(fallback => reader.getBool(path, fallback), false, true),
  };
}

/** `paywall.title, paywall.items.0` → the paths, trimmed, empties dropped, each once. */
export function parsePaths(text: string): string[] {
  return [
    ...new Set(
      text
        .split(',')
        .map(path => path.trim())
        .filter(path => path.length > 0),
    ),
  ];
}

/** `"Hello"`, `3`, `true` — or `default` when the getter found nothing of its type. */
export function describeTyped<T>(read: TypedRead<T>): string {
  return read.kind === 'default' ? 'default' : JSON.stringify(read.value);
}

/** `get` as the card shows it: the value and its type, or `absent`. */
export function describeGet(probe: PathProbe): string {
  return probe.type === 'absent' ? 'absent' : `${JSON.stringify(probe.value)} (${probe.type})`;
}

/**
 * The line a harness tails instead of scrolling the card (SAMPLE_APP_SPEC.md §3.2):
 * `amply.configs.probe <path> get=… has=… getString=… getNumber=… getBool=…`.
 */
export function probeLogLine(probe: PathProbe): string {
  return [
    `amply.configs.probe ${probe.path}`,
    `get=${describeGet(probe)}`,
    `has=${probe.has}`,
    `getString=${describeTyped(probe.string)}`,
    `getNumber=${describeTyped(probe.number)}`,
    `getBool=${describeTyped(probe.bool)}`,
  ].join(' ');
}

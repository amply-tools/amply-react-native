import type {ConfigValue} from '@amplytools/react-native-amply-sdk';
import {
  describeGet,
  describeTyped,
  parsePaths,
  probeLogLine,
  probePath,
  readConfigRows,
  readTyped,
  type ConfigsReader,
} from '../../shared/src/configsProbe';
import {readConfigPaths} from '../../shared/src/launchContract';

/**
 * The Configs card says `default` where a getter found nothing of its type (SAMPLE_APP_SPEC.md
 * §3.2). That word is the evidence an on-device check reads, so the rule behind it is held here: a
 * getter answering its own default for two different defaults found nothing; anything else is the
 * stored value — including a stored value that happens to equal one of the defaults.
 */
function fakeReader(store: Record<string, ConfigValue>, revisions: Record<string, number> = {}): ConfigsReader {
  const lookup = (path: string): {found: boolean; value: ConfigValue} => {
    let current: ConfigValue | undefined = store as ConfigValue;
    for (const step of path.split('.')) {
      if (Array.isArray(current) && /^\d+$/.test(step) && Number(step) < current.length) {
        current = current[Number(step)];
      } else if (current !== null && typeof current === 'object' && !Array.isArray(current) && step in current) {
        current = (current as Record<string, ConfigValue>)[step];
      } else {
        return {found: false, value: null};
      }
    }
    return {found: true, value: current as ConfigValue};
  };
  return {
    get: path => lookup(path).value,
    has: path => lookup(path).found,
    getString: (path, fallback) => {
      const {value} = lookup(path);
      return typeof value === 'string' ? value : fallback;
    },
    getNumber: (path, fallback) => {
      const {value} = lookup(path);
      return typeof value === 'number' ? value : fallback;
    },
    getBool: (path, fallback) => {
      const {value} = lookup(path);
      return typeof value === 'boolean' ? value : fallback;
    },
    keys: () => Object.keys(store),
    revision: key => revisions[key] ?? null,
    isPreview: () => false,
  };
}

describe('readTyped', () => {
  test('a getter that answers each default it is given found nothing', () => {
    expect(readTyped(fallback => fallback, 'a', 'b')).toEqual({kind: 'default'});
  });

  test('a stored value equal to the first default is still the stored value', () => {
    expect(readTyped(() => false, false, true)).toEqual({kind: 'value', value: false});
  });
});

describe('the configs list', () => {
  test('one row per key, sorted, with type, compact JSON and revision', () => {
    const rows = readConfigRows(
      fakeReader({paywall: {title: 'Hello', limit: 3}, flag: false, label: '3'}, {paywall: 7}),
    );
    expect(rows).toEqual([
      {key: 'flag', type: 'boolean', json: 'false', revision: null, preview: false},
      {key: 'label', type: 'string', json: '"3"', revision: null, preview: false},
      {key: 'paywall', type: 'object', json: '{"title":"Hello","limit":3}', revision: 7, preview: false},
    ]);
  });
});

describe('the path probe', () => {
  const reader = fakeReader({paywall: {title: 'Hello', limit: 3, enabled: true, tags: ['a'], none: null}});

  test('each member through the getter of its type, and the default through the others', () => {
    const title = probePath(reader, 'paywall.title');
    expect([describeTyped(title.string), describeTyped(title.number), describeTyped(title.bool)]).toEqual([
      '"Hello"',
      'default',
      'default',
    ]);
    expect(describeTyped(probePath(reader, 'paywall.limit').number)).toBe('3');
    expect(describeTyped(probePath(reader, 'paywall.enabled').bool)).toBe('true');
    expect(describeGet(probePath(reader, 'paywall.tags.0'))).toBe('"a" (string)');
    expect(probePath(reader, 'paywall.none')).toMatchObject({has: true, type: 'null'});
  });

  test('a missing path — or an unpublished key — answers absent and every default', () => {
    for (const path of ['paywall.nope', 'unpublished']) {
      const probe = probePath(reader, path);
      expect(probe).toMatchObject({has: false, type: 'absent'});
      expect(probeLogLine(probe)).toBe(
        `amply.configs.probe ${path} get=absent has=false getString=default getNumber=default getBool=default`,
      );
    }
  });

  test('paths are comma-separated, trimmed, and each read once', () => {
    expect(parsePaths(' a.b , ,c,a.b ')).toEqual(['a.b', 'c']);
  });
});

describe('amplyConfigPaths', () => {
  test('pre-fills the probe from a link, and is inert when absent', () => {
    expect(readConfigPaths('amplybare://snapshot?amplySnapshot=inspect.configs&amplyConfigPaths=a.b%2Cc')).toBe(
      'a.b,c',
    );
    expect(readConfigPaths('amplybare://snapshot?amplySnapshot=inspect.configs')).toBeNull();
    expect(readConfigPaths(null)).toBeNull();
  });
});

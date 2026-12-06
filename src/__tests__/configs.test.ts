/**
 * `configs` reads the project's configs synchronously from the native SDK and tells listeners
 * which keys changed. Every read is a plain value, never a promise, and never throws: a missing
 * native method, a throwing one or a bad argument answers "absent" (null, false or the default).
 */
export {};

type SdkModule = typeof import('../index');

function loadWith(native: Record<string, unknown>): SdkModule {
  let Amply!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../nativeModule').__setNativeModule({isInitialized: () => true, ...native} as never);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    Amply = require('../index');
  });
  return Amply;
}

const throwing = () =>
  jest.fn(() => {
    throw new Error('boom');
  });

describe('configs.get', () => {
  it('passes the path through and returns the value synchronously', () => {
    const configsGet = jest.fn(() => ({value: 'Go Pro'}));
    const {configs} = loadWith({configsGet});

    expect(configs.get('paywall.title')).toBe('Go Pro');
    expect(configsGet).toHaveBeenCalledWith('paywall.title');
  });

  it('returns objects, arrays, numbers and booleans as they come', () => {
    const value = {items: [1, 2.5, 'x', null, {on: true}], name: 'Black Friday'};
    const {configs} = loadWith({configsGet: jest.fn(() => ({value}))});

    expect(configs.get('paywall')).toEqual(value);
  });

  it('returns false and 0 as values, not as absent', () => {
    const {configs} = loadWith({
      configsGet: jest.fn((path: string) => ({value: path === 'flag' ? false : 0})),
    });

    expect(configs.get('flag')).toBe(false);
    expect(configs.get('count')).toBe(0);
  });

  it('returns null when the path is absent', () => {
    const {configs} = loadWith({configsGet: jest.fn(() => ({}))});

    expect(configs.get('missing')).toBeNull();
  });

  it('returns null for an explicit JSON null', () => {
    const {configs} = loadWith({configsGet: jest.fn(() => ({value: null}))});

    expect(configs.get('cleared')).toBeNull();
  });

  it('returns null without throwing when the native call throws or is missing', () => {
    expect(loadWith({configsGet: throwing()}).configs.get('a')).toBeNull();
    expect(loadWith({}).configs.get('a')).toBeNull();
  });

  it('returns null for a non-string path without calling native', () => {
    const configsGet = jest.fn(() => ({value: 1}));
    const {configs} = loadWith({configsGet});

    expect(configs.get(42 as never)).toBeNull();
    expect(configsGet).not.toHaveBeenCalled();
  });
});

describe('configs.has', () => {
  it('passes the path through and returns the answer', () => {
    const configsHas = jest.fn(() => true);
    const {configs} = loadWith({configsHas});

    expect(configs.has('paywall.items.0')).toBe(true);
    expect(configsHas).toHaveBeenCalledWith('paywall.items.0');
  });

  it('is false when native throws, is missing, or the path is not a string', () => {
    expect(loadWith({configsHas: throwing()}).configs.has('a')).toBe(false);
    expect(loadWith({}).configs.has('a')).toBe(false);
    const configsHas = jest.fn(() => true);
    expect(loadWith({configsHas}).configs.has(undefined as never)).toBe(false);
    expect(configsHas).not.toHaveBeenCalled();
  });
});

describe('typed getters', () => {
  it('getString passes path and default through and returns the native answer', () => {
    const configsGetString = jest.fn(() => 'Go Pro');
    const {configs} = loadWith({configsGetString});

    expect(configs.getString('paywall.title', 'Upgrade')).toBe('Go Pro');
    expect(configsGetString).toHaveBeenCalledWith('paywall.title', 'Upgrade');
  });

  it('getNumber passes path and default through and returns the native answer', () => {
    const configsGetNumber = jest.fn(() => 3);
    const {configs} = loadWith({configsGetNumber});

    expect(configs.getNumber('paywall.trialDays', 7)).toBe(3);
    expect(configsGetNumber).toHaveBeenCalledWith('paywall.trialDays', 7);
  });

  it('getBool passes path and default through and returns the native answer', () => {
    const configsGetBool = jest.fn(() => false);
    const {configs} = loadWith({configsGetBool});

    expect(configs.getBool('paywall.enabled', true)).toBe(false);
    expect(configsGetBool).toHaveBeenCalledWith('paywall.enabled', true);
  });

  it('return the default when native throws or is missing', () => {
    const failing = loadWith({
      configsGetString: throwing(),
      configsGetNumber: throwing(),
      configsGetBool: throwing(),
    }).configs;
    expect(failing.getString('a', 'd')).toBe('d');
    expect(failing.getNumber('a', 5)).toBe(5);
    expect(failing.getBool('a', true)).toBe(true);

    const missing = loadWith({}).configs;
    expect(missing.getString('a', 'd')).toBe('d');
    expect(missing.getNumber('a', 5)).toBe(5);
    expect(missing.getBool('a', true)).toBe(true);
  });

  it('return the default when native answers with the wrong type', () => {
    const {configs} = loadWith({
      configsGetString: jest.fn(() => 1),
      configsGetNumber: jest.fn(() => 'x'),
      configsGetBool: jest.fn(() => 1),
    });

    expect(configs.getString('a', 'd')).toBe('d');
    expect(configs.getNumber('a', 5)).toBe(5);
    expect(configs.getBool('a', true)).toBe(true);
  });

  it('return the default for a non-string path without calling native', () => {
    const configsGetString = jest.fn(() => 'x');
    const {configs} = loadWith({configsGetString});

    expect(configs.getString(null as never, 'd')).toBe('d');
    expect(configsGetString).not.toHaveBeenCalled();
  });
});

describe('configs.keys, revision, isPreview', () => {
  it('keys returns the native list', () => {
    const {configs} = loadWith({configsKeys: jest.fn(() => ['paywall', 'onboarding'])});

    expect(configs.keys()).toEqual(['paywall', 'onboarding']);
  });

  it('keys is empty when native throws, is missing, or answers with something else', () => {
    expect(loadWith({configsKeys: throwing()}).configs.keys()).toEqual([]);
    expect(loadWith({}).configs.keys()).toEqual([]);
    expect(loadWith({configsKeys: jest.fn(() => null)}).configs.keys()).toEqual([]);
  });

  it('revision returns the number, or null when the key has none', () => {
    const configsRevision = jest.fn((key: string) => (key === 'paywall' ? {value: 4} : {}));
    const {configs} = loadWith({configsRevision});

    expect(configs.revision('paywall')).toBe(4);
    expect(configs.revision('missing')).toBeNull();
    expect(configsRevision).toHaveBeenCalledWith('paywall');
  });

  it('revision is null when native throws or is missing', () => {
    expect(loadWith({configsRevision: throwing()}).configs.revision('a')).toBeNull();
    expect(loadWith({}).configs.revision('a')).toBeNull();
  });

  it('isPreview passes the key through and returns the answer', () => {
    const configsIsPreview = jest.fn(() => true);
    const {configs} = loadWith({configsIsPreview});

    expect(configs.isPreview('paywall')).toBe(true);
    expect(configsIsPreview).toHaveBeenCalledWith('paywall');
  });

  it('isPreview is false when native throws or is missing', () => {
    expect(loadWith({configsIsPreview: throwing()}).configs.isPreview('a')).toBe(false);
    expect(loadWith({}).configs.isPreview('a')).toBe(false);
  });
});

describe('configs.defaultsRevision', () => {
  it('returns the revision of the built-in defaults this build carries', () => {
    const configsDefaultsRevision = jest.fn(() => ({value: 7}));
    const {configs} = loadWith({configsDefaultsRevision});

    expect(configs.defaultsRevision()).toBe(7);
    expect(configsDefaultsRevision).toHaveBeenCalledTimes(1);
  });

  it('is null when the build carries no defaults', () => {
    expect(loadWith({configsDefaultsRevision: jest.fn(() => ({}))}).configs.defaultsRevision()).toBeNull();
  });

  it('is null when native throws, is missing, or answers with something else', () => {
    expect(loadWith({configsDefaultsRevision: throwing()}).configs.defaultsRevision()).toBeNull();
    expect(loadWith({}).configs.defaultsRevision()).toBeNull();
    expect(loadWith({configsDefaultsRevision: jest.fn(() => null)}).configs.defaultsRevision()).toBeNull();
    expect(
      loadWith({configsDefaultsRevision: jest.fn(() => ({value: '7'}))}).configs.defaultsRevision(),
    ).toBeNull();
  });
});

describe('configs.addListener', () => {
  function withEmitter() {
    const listeners = new Set<(event: unknown) => void>();
    const removed = jest.fn();
    const onConfigsUpdated = jest.fn((listener: (event: unknown) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          removed();
          listeners.delete(listener);
        },
      };
    });
    const emit = (event: unknown) => listeners.forEach(listener => listener(event));
    return {onConfigsUpdated, emit, removed, listeners};
  }

  it('calls the listener with the changed keys', () => {
    const emitter = withEmitter();
    const {configs} = loadWith({onConfigsUpdated: emitter.onConfigsUpdated});
    const listener = jest.fn();

    configs.addListener(listener);
    emitter.emit({keys: ['paywall', 'onboarding']});

    expect(listener).toHaveBeenCalledWith(['paywall', 'onboarding']);
  });

  it('remove() withdraws the native subscription once, however often it is called', () => {
    const emitter = withEmitter();
    const {configs} = loadWith({onConfigsUpdated: emitter.onConfigsUpdated});
    const listener = jest.fn();

    const subscription = configs.addListener(listener);
    subscription.remove();
    subscription.remove();
    emitter.emit({keys: ['paywall']});

    expect(emitter.removed).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it('keeps each listener separate', () => {
    const emitter = withEmitter();
    const {configs} = loadWith({onConfigsUpdated: emitter.onConfigsUpdated});
    const first = jest.fn();
    const second = jest.fn();

    const firstSubscription = configs.addListener(first);
    configs.addListener(second);
    firstSubscription.remove();
    emitter.emit({keys: ['paywall']});

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(['paywall']);
  });

  it('a listener that throws does not stop the others', () => {
    const emitter = withEmitter();
    const {configs} = loadWith({onConfigsUpdated: emitter.onConfigsUpdated});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const after = jest.fn();

    configs.addListener(() => {
      throw new Error('host bug');
    });
    configs.addListener(after);
    expect(() => emitter.emit({keys: ['paywall']})).not.toThrow();

    expect(after).toHaveBeenCalledWith(['paywall']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('hands over only string keys, and an empty list for a malformed event', () => {
    const emitter = withEmitter();
    const {configs} = loadWith({onConfigsUpdated: emitter.onConfigsUpdated});
    const listener = jest.fn();

    configs.addListener(listener);
    emitter.emit({keys: ['paywall', 3, null]});
    emitter.emit(undefined);

    expect(listener).toHaveBeenNthCalledWith(1, ['paywall']);
    expect(listener).toHaveBeenNthCalledWith(2, []);
  });

  it('returns a handle whose remove() does nothing when native has no emitter', () => {
    const {configs} = loadWith({});

    const subscription = configs.addListener(jest.fn());

    expect(() => subscription.remove()).not.toThrow();
  });
});

describe('configs export', () => {
  it('is on the default export as well', () => {
    const configsGetString = jest.fn(() => 'Go Pro');
    const Amply = loadWith({configsGetString});

    expect(Amply.default.configs.getString('paywall.title', 'Upgrade')).toBe('Go Pro');
  });
});

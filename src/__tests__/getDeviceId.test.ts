import * as Amply from '../index';
import {__setNativeModule} from '../nativeModule';

const mockNativeModule = {
  isInitialized: jest.fn(() => true),
  getDeviceId: jest.fn(),
};

const DEVICE_ID = '11111111-2222-3333-4444-555555555555';

describe('getDeviceId', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    __setNativeModule(mockNativeModule as never);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    jest.clearAllMocks();
    mockNativeModule.isInitialized.mockImplementation(() => true);
    __setNativeModule(null);
  });

  it('resolves the id the native side returns', async () => {
    mockNativeModule.getDeviceId.mockResolvedValueOnce(DEVICE_ID);

    await expect(Amply.getDeviceId()).resolves.toBe(DEVICE_ID);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is exposed on the default export too', async () => {
    mockNativeModule.getDeviceId.mockResolvedValueOnce(DEVICE_ID);

    await expect(Amply.default.getDeviceId()).resolves.toBe(DEVICE_ID);
  });

  it.each([[null], [undefined]])('resolves null when native resolves %p, without a warning', async value => {
    mockNativeModule.getDeviceId.mockResolvedValueOnce(value);

    await expect(Amply.getDeviceId()).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([[42], ['']])('resolves null with a warning for the non-id value %p', async value => {
    mockNativeModule.getDeviceId.mockResolvedValueOnce(value);

    await expect(Amply.getDeviceId()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Amply] getDeviceId'), value);
  });

  it('resolves null with a warning when the native call rejects', async () => {
    mockNativeModule.getDeviceId.mockRejectedValueOnce(new Error('bridge gone'));

    await expect(Amply.getDeviceId()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Amply] getDeviceId'), expect.any(Error));
  });

  it('resolves null without calling native before initialize', async () => {
    mockNativeModule.isInitialized.mockImplementation(() => false);

    await expect(Amply.getDeviceId()).resolves.toBeNull();
    expect(mockNativeModule.getDeviceId).not.toHaveBeenCalled();
  });

  it('resolves null with a warning when the native module is not linked', async () => {
    // No module registered and none in NativeModules: getNativeModule() throws.
    __setNativeModule(null);

    await expect(Amply.getDeviceId()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Amply] getDeviceId'), expect.any(Error));
  });

  it('resolves null with a warning when isInitialized throws', async () => {
    mockNativeModule.isInitialized.mockImplementation(() => {
      throw new Error('bridge gone');
    });

    await expect(Amply.getDeviceId()).resolves.toBeNull();
    expect(mockNativeModule.getDeviceId).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Amply] getDeviceId'), expect.any(Error));
  });
});

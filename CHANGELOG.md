# Changelog

## 0.25.0

- `getDeviceId()` returns the id Amply knows this device by, or `null` before `initialize`, while the SDK's storage is off, or if the native call fails. It never rejects. Pass it to a service that has to be matched with Amply data, for example as a RevenueCat subscriber attribute: `Purchases.setAttributes({amply_device_id: deviceId})`.
- Requires native Amply SDK 0.24.0.

## 0.24.1

- Android: after a JavaScript reload (an over-the-air update included) a session no longer stays open until the process ends. Leaving the app ends it, as it did before the reload.
- Android: `track`, `forwardEvent`, `trackGated` and the read calls made while `initialize` is still running wait for it instead of being rejected (a gated call waits up to 2 seconds).
- Android: `debug: null` no longer makes `initialize` reject, and `logLevel: null` no longer switches off the logs `debug: true` asks for.
- Gates: a presentation is routed to the gate the native SDK matched. A gate registered with other letter case or a trailing slash (`MyApp://ad/`) used to miss its presentation, and the call waited for the whole timeout; a gate `myapp://ad` was also shown presentations of `myapp://address`.
- iOS: `getRecentEvents` returns `type` as `custom` / `system`, like Android and the TypeScript type. It used to return `CUSTOM` / `SYSTEM`; update the comparison if your iOS code relied on that.
- Native SDK 0.23.1: uploads no longer stop after a `NaN` value, slow networks get more time, the real app version is recorded, and a minified Android app no longer fails to initialize with `Field preferences_ ... not found`.
- `useAmplySystemEvents`: different events with the same name in the same millisecond are all delivered.

## 0.24.0

- Configs: built-in defaults. When a config version is marked as the default in Amply, `npx @amplytools/cli bundle` writes the defaults into the app's bundle file, and a config with no published value on the device reads its default — on a first launch before anything has loaded, offline included, and after the config is unpublished. A published value always wins. No code to write.
- Configs: `configs.defaultsRevision()` returns the revision of the built-in defaults this build carries, or `null` when it carries none.
- Requires native Amply SDK 0.23.0.

## 0.23.0

- Configs: `import {configs} from '@amplytools/react-native-amply-sdk'` reads the JSON values published in Amply — `get`, `has`, `getString`, `getNumber`, `getBool`, `keys`, `revision`, `isPreview` (all synchronous, never throwing, "absent" until the first copy lands) and `addListener(keys => …)` returning `{remove()}`.
- Requires native Amply SDK 0.22.0.

## 0.22.0

- iOS: booleans from the SDK now reach JavaScript as `true`/`false` (custom properties, dataset snapshots, recent and system events such as `ConfigFetchFinished.success`, deeplink info, gate params). Before they arrived as `1`/`0`, unlike Android. If your iOS code compared such a value with `1`, compare with `true`.
- iOS: a property call made before `initialize` that fails no longer stops the calls queued after it, and no longer makes `initialize` reject.
- A gate presenter that throws no longer prints the error's text in `console.warn` (it could carry personal data); only the error's class is logged.
- Requires native Amply SDK 0.21.0: refused uploads stop after 3 attempts instead of retrying forever, typed trigger-param comparison, gate results saved before `trackGated` resolves.

## 0.19.0

- String sets: custom properties can hold a `string[]` (a set of strings), read back as `string[]`, with `addToCustomPropertySet` and `removeFromCustomPropertySet`. Calls apply in the order made.
- Amplitude plugin: `$set` arrays and list mutations (`$append`, `$prepend`, `$preInsert`, `$postInsert`, `$remove`) are now forwarded as string sets.
  Behaviour change on update: a host with a broad `userProperties` selection starts writing sets and applying `$append` / `$remove` to Amply custom properties. A `userProperties` function now receives arrays for `$set` and the operand for list operations.
- Amplitude plugin: new `forwardArraysAsSets` option (default off) sends event-property arrays as string sets instead of one `"a,b,c"` string.
- Requires native Amply SDK 0.18.0.

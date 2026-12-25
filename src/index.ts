import getNativeModule from './nativeModule';
import {addSystemEventListenerRaw, addSystemEventListener as addSystemEventListenerInternal} from './systemEvents';
export {useAmplySystemEvents} from './hooks/useAmplySystemEvents';
export {formatSystemEventLabel} from './systemEventUtils';
export type {FormatOptions} from './systemEventUtils';
import {assertValidWithinMs, toCampaignTouch} from './campaignTouch';
import type {CampaignTouch} from './campaignTouch';
export type {CampaignTouch, CampaignTouchKind} from './campaignTouch';
import {emitSdkSignal} from './sdkSignals';
import {configs} from './configs';
export {configs} from './configs';
export type {ConfigValue, ConfigsListener, ConfigsSubscription} from './configs';
import type {
  CampaignResult,
  GateDecision,
  AmplyInitializationConfig as NativeInitializationConfig,
  DataSetSnapshot,
  DataSetType,
  DeepLinkEvent,
  EventRecord,
  LogLevel,
  CampaignPresentEvent,
  TrackEventPayload,
  ForwardEventPayload,
} from './nativeSpecs/NativeAmplyModule';

/**
 * The keys from your application's page in Amply. All three are required: the SDK signs every
 * request with `apiKeySecret` on the device, so the secret ships inside the app next to the
 * public key. The codegen spec keeps the field optional only so the generated native structs
 * stay unchanged; this is the contract callers see.
 */
export type AmplyInitializationConfig = Omit<NativeInitializationConfig, 'apiKeySecret'> & {
  apiKeySecret: string;
};

const REQUIRED_KEYS = ['appId', 'apiKeyPublic', 'apiKeySecret'] as const;

/** Rejection raised by {@link initialize} for a config the SDK cannot start with. */
export class AmplyConfigError extends Error {
  readonly code = 'AMP_INVALID_CONFIG';

  constructor(message: string) {
    super(message);
    this.name = 'AmplyConfigError';
  }
}

/** The first required key that is missing or blank, if any. */
function missingKey(config: Partial<Record<(typeof REQUIRED_KEYS)[number], unknown>>): string | undefined {
  return REQUIRED_KEYS.find((key) => {
    const value = config?.[key];
    return typeof value !== 'string' || value.trim().length === 0;
  });
}

let deepLinkRegistered = false;
let debugLogListenerRegistered = false;
const deepLinkSubscriptions = new Set<() => void>();
const campaignPresenterSubscriptions = new Set<() => void>();

/**
 * What is registered NATIVELY, keyed by gate baseUrl — at most one entry per URL, because a
 * second `registerGate` on the same URL evicts the first rather than stacking on top of it.
 *
 * This used to be a `Set<string>` written the moment a native call was made, whether or not
 * that call did anything. Three defects came out of that one optimistic write: two presenters
 * both showing a single presentation, a withdrawal that left the native gate live, and a
 * registration made before `initialize` being lost for the lifetime of the process.
 */
const gateRegistrations = new Map<string, {id: number; removeSubscription: () => void}>();

/**
 * Identity for a gate registration. Withdrawal cannot be keyed by URL alone: an unsubscribe
 * handed out for a registration that has since been evicted would otherwise withdraw whatever
 * holds that URL now, killing its replacement. A stale handle must be inert.
 */
let nextGateRegistrationId = 1;

/**
 * Registrations made before the SDK was up. The native side refuses those with a log line and
 * no return value, so JS cannot tell refusal from success — it asks `isInitialized()` first and
 * parks the work here instead, to be replayed by [initialize].
 */
type PendingRegistration = {cancelled: boolean; apply: () => void};
const pendingRegistrations: PendingRegistration[] = [];

/** True when the native module exists AND the SDK behind it has been initialised. */
function isSdkUp(): boolean {
  try {
    return getNativeModule().isInitialized();
  } catch {
    return false;
  }
}

/**
 * Runs [apply] now if the SDK is up, otherwise parks it until [initialize] completes.
 * Returns a canceller so a caller that withdraws before initialisation is never replayed.
 */
function applyWhenSdkIsUp(apply: () => void): () => void {
  if (isSdkUp()) {
    apply();
    return () => {};
  }
  const pending: PendingRegistration = {
    cancelled: false,
    apply: () => {
      if (!pending.cancelled) {
        apply();
      }
    },
  };
  pendingRegistrations.push(pending);
  return () => {
    pending.cancelled = true;
  };
}

function replayPendingRegistrations(): void {
  const queued = pendingRegistrations.splice(0, pendingRegistrations.length);
  queued.forEach(pending => {
    try {
      pending.apply();
    } catch (error) {
      console.warn('[Amply] Failed to apply a registration deferred until initialize', error);
    }
  });
}

/**
 * Withdraws the gate registered for [baseUrl], on both sides. A no-op when nothing is
 * registered, so callers do not need to check first.
 */
function withdrawGate(baseUrl: string, onlyIfId?: number): void {
  const registration = gateRegistrations.get(baseUrl);
  if (!registration) {
    return;
  }
  // Compare before clearing, the same rule the SDK's own listener seams follow: a caller
  // holding a stale handle must not withdraw the registration that replaced it.
  if (onlyIfId !== undefined && registration.id !== onlyIfId) {
    return;
  }
  gateRegistrations.delete(baseUrl);
  registration.removeSubscription();
  try {
    getNativeModule().unregisterGate(baseUrl);
  } catch (error) {
    console.warn('[Amply] Failed to unregister gate', baseUrl, error);
  }
}

/**
 * Format a debug log entry for console output using new format.
 */
function formatDebugLog(event: EventRecord): string {
  const props = event.properties as {
    level?: string;
    category?: string;
    message?: string;
  };
  const level = props.level?.toUpperCase() || 'DEBUG';
  const category = props.category
    ? props.category.charAt(0).toUpperCase() + props.category.slice(1)
    : 'Sdk';
  const timestamp = new Date(event.timestamp).toISOString();
  return `[${timestamp}][Amply.${category}][${level}] ${props.message || ''}`;
}

/**
 * Set up debug log listener that outputs to console.
 */
function ensureDebugLogListener(): void {
  if (debugLogListenerRegistered) {
    return;
  }
  debugLogListenerRegistered = true;

  addSystemEventListenerRaw((event: EventRecord) => {
    if (event.name === 'DebugLog') {
      const formattedLog = formatDebugLog(event);
      const props = event.properties as {level?: string};
      const level = props.level?.toLowerCase();

      switch (level) {
        case 'error':
          console.error(formattedLog);
          break;
        case 'warn':
          console.warn(formattedLog);
          break;
        case 'debug':
          console.debug(formattedLog);
          break;
        default:
          console.log(formattedLog);
      }
    }
  });
}

async function ensureDeepLinkRegistration(): Promise<void> {
  if (deepLinkRegistered) {
    return;
  }
  // The flag is set inside apply(), not here: native refuses while the SDK is down, and
  // recording that refusal as success is what stranded the listener for the whole process.
  applyWhenSdkIsUp(() => {
    getNativeModule().registerDeepLinkListener();
    deepLinkRegistered = true;
  });
}

function trackDeepLinkSubscription(subscription?: {remove?: () => void}): () => void {
  let removed = false;
  const unsubscribe = () => {
    if (removed) {
      return;
    }
    removed = true;
    subscription?.remove?.();
    deepLinkSubscriptions.delete(unsubscribe);
  };
  deepLinkSubscriptions.add(unsubscribe);
  return unsubscribe;
}

export async function initialize(config: AmplyInitializationConfig): Promise<void> {
  // Checked here, before the native module sees anything: a missing key used to reach the
  // native config builder, which threw across the Objective-C boundary and aborted the host
  // app. Bad keys cost the app its Amply — never its process. The SDK stays uninitialized.
  const missing = missingKey(config);
  if (missing) {
    const message = `[Amply] '${missing}' is required — Amply is not initialized. Copy it from your application's page in Amply.`;
    console.error(message);
    throw new AmplyConfigError(message);
  }
  // Set up debug log listener if debug mode is enabled
  if (config.debug || config.logLevel) {
    ensureDebugLogListener();
  }
  // Taken now, synchronously: a call made after this point is later than the config and must
  // stay parked so it is applied after it.
  const parked = takeParkedAppLanguage();
  try {
    await getNativeModule().initialize(withParkedAppLanguage(config, parked));
  } catch (error) {
    // A debug link parked for a failed start has nothing to open; replaying it later would
    // surprise a retry that the user did not scan for.
    parkedDebugUrl = null;
    // Nothing reached the SDK, so the call still has to — unless a newer one replaced it.
    if (parkedAppLanguage == null && isLatestLanguageWrite(parked)) {
      parkedAppLanguage = parked;
    }
    throw error;
  }
  // A parked clear cannot travel in the config, where null means "leave it alone". Replayed only
  // if nothing newer came in while initialize was in flight: the native SDK reports itself up
  // before this promise settles, and a call made in that window has already reached it.
  if (parked?.tag === null && !hasText(config.appLanguage) && isLatestLanguageWrite(parked)) {
    getNativeModule().setAppLanguage(null);
  }
  flushParkedAppLanguage();
  flushParkedDebugUrl();
  // Anything the host registered before this point was parked rather than lost.
  replayPendingRegistrations();
  emitSdkSignal('initialized');
}

/**
 * A {@link setAppLanguage} call made before the SDK was up. Boxed so that a parked `null` — a
 * request to return to automatic detection — is distinguishable from nothing parked.
 *
 * The native bridges buffer such calls too, but replay them AFTER building the SDK, which applies
 * the config's `appLanguage` first. An earlier call would then overwrite a later config value,
 * the opposite of "last write wins". Parking it here lets {@link initialize} put the two in the
 * order they were made.
 */
let parkedAppLanguage: LanguageWrite | null = null;

/**
 * One {@link setAppLanguage} call. `seq` orders it against every other call, forwarded or held:
 * a held value is applied only while it is still the latest write, so one taken before
 * initialize cannot be replayed over a call the native SDK received while initialize was in
 * flight.
 */
interface LanguageWrite {
  readonly tag: string | null;
  readonly seq: number;
}

/** Bumped by every {@link setAppLanguage} call, whether it is forwarded or held. */
let languageWriteSeq = 0;

function isLatestLanguageWrite(write: LanguageWrite | null): write is LanguageWrite {
  return write != null && write.seq === languageWriteSeq;
}

function hasText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function takeParkedAppLanguage(): LanguageWrite | null {
  const parked = parkedAppLanguage;
  parkedAppLanguage = null;
  return parked;
}

/** The config's own appLanguage wins: initialize was called after the parked call. */
function withParkedAppLanguage(
  config: AmplyInitializationConfig,
  parked: LanguageWrite | null,
): AmplyInitializationConfig {
  if (hasText(config.appLanguage) || parked == null || parked.tag === null) {
    return config;
  }
  return {...config, appLanguage: parked.tag};
}

function flushParkedAppLanguage(): void {
  const parked = takeParkedAppLanguage();
  if (isLatestLanguageWrite(parked)) {
    getNativeModule().setAppLanguage(parked.tag);
  }
}

/**
 * Tell Amply the language your app's UI is in, so sheets, stories and mini-apps show in the
 * matching language and campaigns can target it. Use this when the app chooses its language
 * itself (an in-app language picker, i18next, …) rather than following the device.
 *
 * Any common tag format works — `'pt_BR'`, `'pt-BR'`, `'zh-TW'`, `'fr'`, any case. A value that
 * is not a language tag is ignored by the SDK with a warning log. The value is persisted across
 * launches; pass `null` to return to automatic detection. The device language is never changed.
 *
 * Safe to call before {@link initialize}: the value is held and applied at initialization, and
 * an `appLanguage` passed to a later `initialize` call wins over it.
 * @param tag The language tag, or null to clear
 */
export function setAppLanguage(tag: string | null): void {
  languageWriteSeq += 1;
  if (isSdkUp()) {
    getNativeModule().setAppLanguage(tag);
    return;
  }
  parkedAppLanguage = {tag, seq: languageWriteSeq};
}

/** A debug link that arrived before the SDK was up. At most one: a newer link replaces it. */
let parkedDebugUrl: string | null = null;

const URL_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const DEBUG_LINK_HOST = 'amply-debug';
const DEBUG_LINK_PATH = '/campaign';
const DEBUG_LINK_TOKEN_PARAM = 't';

/**
 * True for `<any scheme>://amply-debug/campaign?t=<non-empty>`. Parsed by hand, without decoding,
 * so a malformed string is just "not a debug link" and can never throw.
 */
function isDebugLink(url: string): boolean {
  const scheme = URL_SCHEME_PREFIX.exec(url);
  if (scheme == null) {
    return false;
  }
  const rest = url.slice(scheme[0].length).split('#')[0];
  const queryStart = rest.indexOf('?');
  if (queryStart < 0) {
    return false;
  }
  const target = rest.slice(0, queryStart);
  const slash = target.indexOf('/');
  if (slash < 0 || target.slice(0, slash) !== DEBUG_LINK_HOST) {
    return false;
  }
  if (target.slice(slash).replace(/\/+$/, '') !== DEBUG_LINK_PATH) {
    return false;
  }
  return rest
    .slice(queryStart + 1)
    .split('&')
    .some(pair => {
      const eq = pair.indexOf('=');
      return eq > 0 && pair.slice(0, eq) === DEBUG_LINK_TOKEN_PARAM && eq < pair.length - 1;
    });
}

function flushParkedDebugUrl(): void {
  const url = parkedDebugUrl;
  parkedDebugUrl = null;
  if (url == null) {
    return;
  }
  try {
    getNativeModule().handleUrl?.(url);
  } catch (error) {
    console.warn('[Amply] Failed to replay a debug link parked until initialize', error);
  }
}

/**
 * Hand an incoming URL to Amply. Call it for every link your app is opened with — cold start
 * and while running — before your own routing; when it returns `true` Amply recognised the
 * link as its own and took it over, so your app should not route it.
 *
 * Safe to call before {@link initialize}, which is how a cold-start link arrives: an Amply debug
 * link is held (the newest one) and opened once initialization succeeds, and `true` is returned.
 *
 * Synchronous. Returns `false` for any other URL, for a non-string, and when the installed
 * native SDK predates this method; it never throws.
 * @param url The full incoming URL
 */
export function handleUrl(url: string): boolean {
  if (typeof url !== 'string') {
    return false;
  }
  try {
    if (!isSdkUp()) {
      if (!isDebugLink(url)) {
        return false;
      }
      parkedDebugUrl = url;
      return true;
    }
    const nativeModule = getNativeModule();
    if (typeof nativeModule.handleUrl !== 'function') {
      return false;
    }
    return nativeModule.handleUrl(url) === true;
  } catch {
    return false;
  }
}

/**
 * Set the user ID for analytics. Pass null to clear.
 * @param userId The user ID to set, or null to clear
 */
export function setUserId(userId: string | null): void {
  getNativeModule().setUserId(userId);
  emitSdkSignal('user-id-set');
}

/**
 * Set the log level at runtime.
 * @param level The log level: 'none' | 'error' | 'warn' | 'info' | 'debug'
 */
export function setLogLevel(level: LogLevel): void {
  if (level !== 'none') {
    ensureDebugLogListener();
  }
  getNativeModule().setLogLevel(level);
}

/**
 * Get the current log level.
 * @returns The current log level
 */
export function getLogLevel(): LogLevel {
  return getNativeModule().getLogLevel() as LogLevel;
}

export function isInitialized(): boolean {
  return getNativeModule().isInitialized();
}

/**
 * Records an event. Fire-and-forget: the promise resolves once the event has been handed
 * to the native SDK, not when a campaign finishes. A campaign matched by this event runs
 * on its own and never blocks the caller — use {@link trackGated} at a call site that has
 * to wait for a campaign's outcome before continuing.
 *
 * {@link trackEvent} is the same call with positional arguments.
 */
export async function track(payload: TrackEventPayload): Promise<void> {
  await getNativeModule().track(payload);
}

/**
 * Records an event that originated in another analytics SDK. Used by the analytics plugins;
 * `source` names the origin and is only logged. Rejects when the SDK is not initialized.
 */
export async function forwardEvent(payload: ForwardEventPayload): Promise<void> {
  await getNativeModule().forwardEvent(payload);
}

/**
 * Possible results a gate presenter can report. Re-exported from the
 * native spec for app presenters.
 */
export type {CampaignResult, GateDecision};

/**
 * Outcome of a gate presenter's presentation, reported back via {@link GateResolution}.
 */
export type GatePresenterResult = CampaignResult;

/**
 * Resolution token handed to a {@link GatePresenter}. The presenter MUST report
 * exactly one terminal result. Convenience helpers map to the underlying
 * {@link CampaignResult}.
 */
export type GateResolution = {
  /** The gate condition was satisfied (e.g. rewarded ad watched to completion). */
  completed: () => void;
  /** The user deliberately dismissed without satisfying the condition. */
  dismissed: () => void;
  /** Any non-user failure (no-fill, not-ready, failed-to-show). Fails open. */
  unavailable: () => void;
};

/**
 * A capability presenter for a gate (blocking) action, registered via
 * {@link registerGate} and keyed by the gate's `baseUrl`. Receives the parsed query
 * `params`, the enriched `info`, and a {@link GateResolution} token it must resolve
 * exactly once. Throwing synchronously is treated as `unavailable` (fail-open).
 */
export type GatePresenter = (
  params: Record<string, unknown>,
  info: Record<string, unknown>,
  resolution: GateResolution,
) => void;

/**
 * Options for {@link registerGate}.
 */
export type RegisterGateOptions = {
  /**
   * Abort policy when the user dismisses the gate without satisfying it.
   * - `'cancel'` → {@link trackGated} resolves `{ outcome: 'cancelled' }`.
   * - `'proceed'` → {@link trackGated} resolves `{ outcome: 'proceed', reason: 'failOpen' }`.
   * Defaults to `'cancel'`.
   */
  onAbort?: 'cancel' | 'proceed';
  /**
   * Max time (ms) the gate waits for a presenter result before failing open.
   * Defaults to the SDK's gate default.
   */
  timeoutMs?: number;
};

/**
 * Records an event — the positional-argument form of {@link track}, shaped like
 * {@link trackGated} so gated and non-gated call sites read the same. Behaviour is
 * identical to {@link track}: fire-and-forget, never blocks on a campaign.
 *
 * Both forms are supported; pick one and stay consistent within a codebase.
 *
 * A property may be a list of strings, recorded as a set: duplicates removed, at most 25 items
 * of at most 255 characters each. The SDK leaves out a list that breaks those rules and keeps
 * the rest of the event.
 */
export async function trackEvent(
  event: string,
  properties?: Record<string, unknown> | null,
): Promise<void> {
  await getNativeModule().track({name: event, properties: properties ?? {}});
}

/**
 * Gated track. Records the event; if a gate action matches AND a presenter is
 * registered for its `baseUrl`, the SDK dispatches the presentation and awaits its
 * outcome before resolving:
 * - `{ outcome: 'proceed', reason: 'completed' }` — the presenter satisfied the gate.
 * - `{ outcome: 'proceed', reason: 'failOpen' }` — no gate matched, not initialized,
 *   timeout, unavailable, infra failure, or dismiss under `onAbort=proceed`.
 * - `{ outcome: 'cancelled' }` — user dismiss under an `onAbort=cancel` gate.
 *
 * This NEVER rejects: any infra failure resolves to `{ outcome: 'proceed', reason:
 * 'failOpen' }` so the caller is never stranded.
 */
export async function trackGated(
  event: string,
  properties?: Record<string, unknown> | null,
): Promise<GateDecision> {
  const props = properties ?? {};
  try {
    const decision = (await getNativeModule().trackGated(event, props)) as Partial<GateDecision>;
    if (decision && decision.outcome === 'cancelled') {
      return {outcome: 'cancelled'};
    }
    if (decision && decision.outcome === 'proceed') {
      const reason = decision.reason === 'completed' ? 'completed' : 'failOpen';
      return {outcome: 'proceed', reason};
    }
    // Unexpected/malformed payload: fail open.
    console.warn('[Amply] trackGated returned an unexpected decision; failing open', decision);
    return {outcome: 'proceed', reason: 'failOpen'};
  } catch (error) {
    // Fail open: any bridge/SDK failure must proceed, never strand the caller.
    console.warn('[Amply] trackGated failed; proceeding (fail-open)', error);
    return {outcome: 'proceed', reason: 'failOpen'};
  }
}

/** An error class name is an identifier; anything else in `name` may be data, so it is not printed. */
const ERROR_CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

/**
 * The class of something host code threw, safe to print: never its message, and `name` only when
 * it looks like a class name. Total — a hostile `name` getter cannot make it throw.
 */
function hostErrorClass(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'non-Error value';
  }
  try {
    const name: unknown = error.name;
    return typeof name === 'string' && ERROR_CLASS_NAME.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

function trackCampaignPresenterSubscription(subscription?: {remove?: () => void}): () => void {
  let removed = false;
  const unsubscribe = () => {
    if (removed) {
      return;
    }
    removed = true;
    subscription?.remove?.();
    campaignPresenterSubscriptions.delete(unsubscribe);
  };
  campaignPresenterSubscriptions.add(unsubscribe);
  return unsubscribe;
}

/**
 * Register a gate presenter for a gate (blocking) action, keyed by its `baseUrl`.
 * The presenter is invoked when a matching gate is dispatched; it receives the parsed
 * query `params`, the enriched `info`, and a {@link GateResolution} it must resolve
 * exactly once (`completed`/`dismissed`/`unavailable`). The SDK collapses multi-step
 * ad lifecycles into the single result you report. A synchronous throw → `unavailable`
 * (fail-open).
 *
 * One presenter per `baseUrl`: registering the same URL again REPLACES the previous
 * presenter and re-applies the options, rather than adding a second one. Two presenters on
 * one URL would both be handed the same presentation, so both would show UI and the outcome
 * would be decided by whichever reported first.
 *
 * Safe to call before {@link initialize} — the registration is held and applied once the SDK
 * is up. Withdrawing before then cancels it instead.
 *
 * @returns an unsubscribe function. It withdraws the NATIVE gate as well as this
 * subscription; a gate left registered behind a departed presenter parks the next gated call
 * on that URL for its whole fail-open timeout, silently.
 */
export async function registerGate(
  baseUrl: string,
  presenter: GatePresenter,
  opts?: RegisterGateOptions,
): Promise<() => void> {
  const onAbort = opts?.onAbort ?? 'cancel';
  const timeoutMs = opts?.timeoutMs ?? 0;

  const registrationId = nextGateRegistrationId++;

  const attach = () => {
    // Evict at APPLY time, not at call time. Two registrations made before `initialize` are
    // both only queued, so a call-time eviction would find nothing in the registry to evict —
    // and both would then attach at replay, the second overwriting the map entry while the
    // first subscription stayed live. That is the duplicate-presenter defect on another path.
    withdrawGate(baseUrl);

    const nativeModule = getNativeModule();
    nativeModule.registerGate(baseUrl, onAbort, timeoutMs);

    let subscription: {remove?: () => void} | undefined;
    try {
      subscription = nativeModule.onCampaignPresent((event: CampaignPresentEvent) => {
      const {url, params, info, mediationId, baseUrl: matchedBaseUrl} = event;
      // Every gate shares the single onCampaignPresent channel. Native has already decided whose
      // presentation this is, and by its own rules (case, trailing slash, whole path), so its
      // answer is used; comparing the urls here is only for a native side that does not say.
      const isMine =
        typeof matchedBaseUrl === 'string'
          ? matchedBaseUrl === baseUrl
          : !(baseUrl && url && !url.startsWith(baseUrl));
      if (!isMine) {
        return;
      }

      let settled = false;
      const report = (result: CampaignResult) => {
        if (settled) {
          return;
        }
        settled = true;
        nativeModule.resolveCampaign(mediationId, result);
      };
      const resolution: GateResolution = {
        completed: () => report('Completed'),
        dismissed: () => report('Dismissed'),
        unavailable: () => report('Unavailable'),
      };

        try {
          presenter(
            (params ?? {}) as Record<string, unknown>,
            info as Record<string, unknown>,
            resolution,
          );
        } catch (error) {
          // Presenter failure is an infra failure, never a user dismiss → Unavailable.
          // The thrown value is host data (an `Error('Invalid email: …')` carries the address),
          // and a host's console often feeds crash-reporter breadcrumbs. Only its class goes out,
          // with debug on too — the rule the Amplitude plugin keeps for its callbacks.
          console.warn(
            `[Amply] gate presenter threw (${hostErrorClass(error)}); reporting Unavailable (fail-open)`,
          );
          report('Unavailable');
        }
      });
    } catch (error) {
      // The native gate is already registered at this point. Leaving it would be the exact
      // defect this whole change exists to remove — a gate with no presenter behind it — and
      // nothing would be tracked to withdraw it later, so withdraw it here.
      console.warn('[Amply] Failed to subscribe a gate presenter; withdrawing the gate', error);
      try {
        nativeModule.unregisterGate(baseUrl);
      } catch (withdrawError) {
        console.warn('[Amply] Failed to withdraw the gate after a failed subscribe', withdrawError);
      }
      throw error;
    }

    gateRegistrations.set(baseUrl, {
      id: registrationId,
      removeSubscription: () => subscription?.remove?.(),
    });
  };

  const cancelPending = applyWhenSdkIsUp(attach);

  let withdrawn = false;
  const unsubscribe = () => {
    if (withdrawn) {
      return;
    }
    withdrawn = true;
    cancelPending();
    // Only if THIS registration still holds the URL — see withdrawGate.
    withdrawGate(baseUrl, registrationId);
    campaignPresenterSubscriptions.delete(unsubscribe);
  };
  campaignPresenterSubscriptions.add(unsubscribe);
  return unsubscribe;
}

export async function getRecentEvents(limit: number): Promise<EventRecord[]> {
  return getNativeModule().getRecentEvents(limit);
}

/**
 * The campaign the user was most recently touched by — shown, or completed — at most `withinMs`
 * ago, or `null` if there was none.
 *
 * Use it to attribute a purchase (or any conversion) in your own analytics to the campaign that
 * preceded it, including one made from somewhere other than the campaign's link:
 *
 * ```ts
 * const touch = await Amply.getLastCampaignTouch(30 * 60 * 1000);
 * analytics.track('Purchase', {sku, amply_campaign_id: touch?.campaignId});
 * ```
 *
 * One touch per campaign, the newer of a show and a completion. `withinMs` is inclusive and
 * capped at 30 days by the SDK. Resolves `null` before {@link initialize}, while the SDK's storage
 * is off, and if the native call fails — it rejects only for a `withinMs` that is not a finite
 * number >= 0, which is a bug at the call site.
 */
export async function getLastCampaignTouch(withinMs: number): Promise<CampaignTouch | null> {
  assertValidWithinMs(withinMs);
  try {
    return toCampaignTouch(await getNativeModule().getLastCampaignTouch(withinMs));
  } catch (error) {
    // The SDK answers null for every state it can be in; a rejection here is the bridge itself
    // failing, and an analytics lookup must never break the purchase flow that asked.
    console.warn('[Amply] getLastCampaignTouch failed; resolving null', error);
    return null;
  }
}

/**
 * The Amply device id: the identifier the SDK sends with this device's sessions, persisted
 * across launches. Resolves `null` before {@link initialize}, while the SDK's storage is off, and
 * if the native call fails — it never rejects, so a paywall flow is never broken by it.
 *
 * Pass it to a third-party system that has to be matched with this device's Amply data, for
 * example as a RevenueCat subscriber attribute:
 *
 * ```ts
 * const deviceId = await Amply.getDeviceId();
 * if (deviceId) {
 *   Purchases.setAttributes({amply_device_id: deviceId});
 * }
 * ```
 */
export async function getDeviceId(): Promise<string | null> {
  try {
    // Before initialisation there is no id to give; asking native would only be a second way to say null.
    // Inside the try: an unlinked module makes getNativeModule() throw, and this must still resolve null.
    if (!getNativeModule().isInitialized()) {
      return null;
    }
    const deviceId = await getNativeModule().getDeviceId();
    if (deviceId == null) {
      return null;
    }
    if (typeof deviceId !== 'string' || deviceId === '') {
      console.warn('[Amply] getDeviceId: native returned a value that is not an id; resolving null', deviceId);
      return null;
    }
    return deviceId;
  } catch (error) {
    // The SDK answers null for every state it can be in; a rejection here is the bridge itself
    // failing, and an attribute lookup must never break the flow that asked.
    console.warn('[Amply] getDeviceId failed; resolving null', error);
    return null;
  }
}

export async function getDataSetSnapshot(type: DataSetType): Promise<DataSetSnapshot> {
  return getNativeModule().getDataSetSnapshot(type);
}

/**
 * Observes the links Amply opens — from DeepLink campaigns and mini-app buttons — with their
 * campaign context in `event.info`. An observer only, on both platforms: Amply still opens the link,
 * and the app receives it through `Linking`. Route there, not here, or the link is handled twice.
 */
export async function addDeepLinkListener(
  listener: (event: DeepLinkEvent) => void
): Promise<() => void> {
  await ensureDeepLinkRegistration();
  const subscription = getNativeModule().onDeepLink(listener);
  return trackDeepLinkSubscription(subscription);
}

export async function addSystemEventListener(
  listener: (event: EventRecord) => void
): Promise<() => void> {
  return addSystemEventListenerInternal(listener);
}

/**
 * Custom property value type: a string, a number, a boolean, or a set of strings.
 *
 * A set is passed as a list of strings. The SDK removes duplicates (keeping the first
 * occurrence), and the order of the items does not matter. A set holds at most 100 items of at
 * most 255 characters each, and at most 16 KB in all. A set that breaks a limit, or that holds
 * an empty string, is refused whole and the previous value stays. `[]` is a value of its own,
 * not the same as a property that is not set.
 */
export type CustomPropertyValue = string | number | boolean | string[];

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** A debug line for a value JS keeps from the bridge. Never throws, even through a patched console. */
function logDropped(message: string): void {
  try {
    console.debug(`[Amply] ${message}`);
  } catch {
    // Nowhere left to report it.
  }
}

/**
 * Only lists of strings may cross the bridge as a list: each platform would turn a number or a
 * null inside one into something different. Everything else (limits, duplicates) is the SDK's.
 */
function isAcceptedPropertyValue(key: string, value: unknown): boolean {
  if (!Array.isArray(value) || isStringList(value)) {
    return true;
  }
  logDropped(`Custom property '${key}' not set: a list value must hold only strings`);
  return false;
}

/**
 * Set a single custom property.
 * @param key The property key (max 32 characters)
 * @param value The property value: string (max 255 characters), number, boolean, or a list of
 * strings for a set (see {@link CustomPropertyValue})
 */
export function setCustomProperty(key: string, value: CustomPropertyValue): void {
  if (!isAcceptedPropertyValue(key, value)) {
    return;
  }
  getNativeModule().setCustomProperties({[key]: value});
}

/**
 * Set multiple custom properties at once. A list value that does not hold only strings is left
 * out; the other properties are still set.
 * @param properties Key-value map of properties to set
 */
export function setCustomProperties(properties: Record<string, CustomPropertyValue>): void {
  const accepted = Object.fromEntries(
    Object.entries(properties).filter(([key, value]) => isAcceptedPropertyValue(key, value)),
  );
  const isAnythingDropped = Object.keys(accepted).length < Object.keys(properties).length;
  if (isAnythingDropped && Object.keys(accepted).length === 0) {
    return;
  }
  getNativeModule().setCustomProperties(accepted);
}

/** The items of a set mutation, or null (logged) when they are not a list of strings. */
function acceptedSetItems(operation: string, key: string, values: unknown): string[] | null {
  if (isStringList(values)) {
    return values;
  }
  logDropped(`${operation}('${key}') ignored: values must be a list of strings`);
  return null;
}

/**
 * Add items to the set held by a custom property, in one step on the device: no read, no race
 * with another add. Calls apply in the order they are made. A key that is not set, or holds a single value, becomes a set. Items already
 * in the set are ignored. If the result would break a limit (see {@link CustomPropertyValue}),
 * nothing is added.
 * @param key The property key
 * @param values The items to add
 */
export function addToCustomPropertySet(key: string, values: string[]): void {
  const items = acceptedSetItems('addToCustomPropertySet', key, values);
  if (items) {
    getNativeModule().addToCustomPropertySet(key, items);
  }
}

/**
 * Remove items from the set held by a custom property, in one step on the device. Items not in
 * the set are ignored; removing the last item leaves an empty set. A key that is not set, or
 * holds a single value, is left as it is. Calls apply in the order they are made.
 * @param key The property key
 * @param values The items to remove
 */
export function removeFromCustomPropertySet(key: string, values: string[]): void {
  const items = acceptedSetItems('removeFromCustomPropertySet', key, values);
  if (items) {
    getNativeModule().removeFromCustomPropertySet(key, items);
  }
}

/**
 * Get a custom property value by key.
 * @param key The property key
 * @returns The property value (a string set comes back as `string[]`), or null if not found
 */
export async function getCustomProperty(key: string): Promise<CustomPropertyValue | null> {
  const result = await getNativeModule().getCustomProperty(key);
  const map = result as {value?: unknown};
  return (map.value as CustomPropertyValue) ?? null;
}

/**
 * Remove a custom property by key.
 * @param key The property key to remove
 */
export function removeCustomProperty(key: string): void {
  getNativeModule().removeCustomProperty(key);
}

/**
 * Remove all custom properties.
 */
export function clearCustomProperties(): void {
  getNativeModule().clearCustomProperties();
}

export function removeAllListeners(): void {
  deepLinkSubscriptions.forEach(unsubscribe => {
    try {
      unsubscribe();
    } catch (error) {
      console.warn('[Amply] Failed to remove deep link listener', error);
    }
  });
  deepLinkSubscriptions.clear();

  campaignPresenterSubscriptions.forEach(unsubscribe => {
    try {
      unsubscribe();
    } catch (error) {
      console.warn('[Amply] Failed to remove gate presenter', error);
    }
  });
  campaignPresenterSubscriptions.clear();

  // Each unsubscribe above withdraws its own gate. Anything still here was registered by a
  // path that did not go through registerGate's tracker; withdraw it too rather than just
  // forgetting it, which is what the old `registeredGates.clear()` did — leaving JS believing
  // nothing was registered while the gates were still live natively.
  Array.from(gateRegistrations.keys()).forEach(withdrawGate);
  pendingRegistrations.length = 0;
}

export type {
  DataSetSnapshot,
  DataSetType,
  DeepLinkEvent,
  EventRecord,
  LogLevel,
  CampaignPresentEvent,
  TrackEventPayload,
  ForwardEventPayload,
};

export function addSystemEventsListener(
  listener: (event: EventRecord) => void,
): Promise<() => void> {
  return addSystemEventListener(listener);
}

export const systemEvents = {
  addListener: addSystemEventsListener,
};

export default {
  initialize,
  isInitialized,
  track,
  forwardEvent,
  trackEvent,
  trackGated,
  registerGate,
  getRecentEvents,
  getLastCampaignTouch,
  getDeviceId,
  getDataSetSnapshot,
  addDeepLinkListener,
  addSystemEventListener,
  addSystemEventsListener,
  removeAllListeners,
  setUserId,
  setAppLanguage,
  handleUrl,
  setLogLevel,
  getLogLevel,
  setCustomProperty,
  setCustomProperties,
  getCustomProperty,
  removeCustomProperty,
  clearCustomProperties,
  addToCustomPropertySet,
  removeFromCustomPropertySet,
  systemEvents,
  configs,
};

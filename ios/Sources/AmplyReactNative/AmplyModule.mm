#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <os/lock.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTConvert.h>
// Not pulled in by RCTBridgeModule.h — the module conforms to RCTInvalidating so it can withdraw
// itself from the SDK's process-scoped Logger when the bridge is torn down.
#import <React/RCTInvalidating.h>
#import <React/RCTLog.h>
#import <ReactCommon/RCTTurboModule.h>
#import "AmplyReactNative/AmplyReactNative.h"
#import "AmplyBridgeValues.h"

// Import the KMP SDK
#import <AmplySDK/AmplySDK.h>

// AmplySDK comes from its Swift package as a static framework that the app binary links (see the
// podspec). A dynamic AmplyReactNative.framework would carry a second copy of it.
#if defined(AMPLY_RN_MACH_O_mh_dylib)
#error "AmplyReactNative must be built as a static library or static framework. Dynamic frameworks (use_frameworks! :linkage => :dynamic, or ios.useFrameworks \"dynamic\" in Expo) are not supported: they would put two copies of AmplySDK in the app."
#endif

using namespace facebook::react;

/// Mirrors DefaultAmplyClient.DEFAULT_GATE_TIMEOUT_MS on the Android bridge. Both exist because
/// the JS layer sends 0 for "unspecified", and 0 is not a usable deadline downstream.
static const int64_t AmplyDefaultGateTimeoutMs = 30000;

/**
 * Log level enum for SDK debug output.
 */
typedef NS_ENUM(NSInteger, AmplyLogLevel) {
    AmplyLogLevelNone = 0,
    AmplyLogLevelError = 1,
    AmplyLogLevelWarn = 2,
    AmplyLogLevelInfo = 3,
    AmplyLogLevelDebug = 4
};

static AmplyLogLevel AmplyLogLevelFromString(NSString *level) {
    if (!level) return AmplyLogLevelNone;
    NSString *lowercased = [level lowercaseString];
    if ([lowercased isEqualToString:@"none"]) return AmplyLogLevelNone;
    if ([lowercased isEqualToString:@"error"]) return AmplyLogLevelError;
    if ([lowercased isEqualToString:@"warn"]) return AmplyLogLevelWarn;
    if ([lowercased isEqualToString:@"info"]) return AmplyLogLevelInfo;
    if ([lowercased isEqualToString:@"debug"]) return AmplyLogLevelDebug;
    return AmplyLogLevelNone;
}

static NSString* AmplyLogLevelToString(AmplyLogLevel level) {
    switch (level) {
        case AmplyLogLevelNone: return @"none";
        case AmplyLogLevelError: return @"error";
        case AmplyLogLevelWarn: return @"warn";
        case AmplyLogLevelInfo: return @"info";
        case AmplyLogLevelDebug: return @"debug";
    }
    return @"none";
}

// Maps a JS-reported result string to the KMP CampaignResult enum. Strict semantics:
// anything other than a deliberate user "Dismissed" or explicit "Completed" fails open
// to Unavailable (proceed) — never strand the continuation on a malformed value.
static ASDKCampaignResult* AmplyCampaignResultFromString(NSString *result) {
    if ([result isEqualToString:@"Completed"]) return ASDKCampaignResult.completed;
    if ([result isEqualToString:@"Dismissed"]) return ASDKCampaignResult.dismissed;
    if ([result isEqualToString:@"Unavailable"]) return ASDKCampaignResult.unavailable;
    RCTLogWarn(@"[AmplyReactNative] Unknown campaign result '%@'; treating as Unavailable (fail-open)", result);
    return ASDKCampaignResult.unavailable;
}

// Gate-side protocol names confirmed against the published KMP 0.5.0-SNAPSHOT Obj-C header
// (AmplySDK.xcframework): ASDKCampaignPresenter (present(params:info:resolution:) + dismiss())
// and ASDKCampaignResolution (resolve(result:)).
@class AmplyGatePresenter;

// The module owns the GLOBAL routing table and the JS emitter; each registered gate gets its
// OWN AmplyGatePresenter instance (below) that owns the per-gate "current presentation" slot.
// RCTInvalidating is load-bearing, not decoration: the SDK's Logger is a process-scoped Kotlin
// object that holds this module STRONGLY, so -dealloc never runs while we are its listener.
// Unregistering has to happen on bridge teardown or it never happens at all.
@interface Amply : NativeAmplyModuleSpecBase <NativeAmplyModuleSpec, ASDKDeepLinkListener, ASDKSystemEventsListener, ASDKLogListener, ASDKConfigsListener, RCTInvalidating>
@property (nonatomic, strong) ASDKAmply *amplyInstance;
@property (nonatomic, assign) BOOL deepLinkListenerRegistered;
@property (nonatomic, assign) BOOL gateRegistered;
@property (nonatomic, assign) BOOL systemEventsListenerRegistered;
@property (nonatomic, assign) BOOL lifecycleObserversRegistered;
@property (nonatomic, assign) BOOL logListenerRegistered;
// The tokens the SDK handed us at registration. These are the ONLY things that can withdraw
// each seam: the SDK compares the token, not the listener object, because an ObjC object is
// adapted afresh on every crossing into Kotlin and so its identity does not survive the trip.
// Dropping one of these on the floor compiles cleanly and silently makes that seam
// un-withdrawable, which is what scripts/check-seam-tokens.sh exists to catch.
@property (nonatomic, strong) ASDKListenerToken *logListenerToken;
@property (nonatomic, strong) ASDKListenerToken *systemEventsListenerToken;
@property (nonatomic, strong) ASDKListenerToken *deepLinkListenerToken;
@property (nonatomic, strong) ASDKListenerToken *configsListenerToken;
// The instance each of these two tokens was issued by. A token only withdraws from the instance
// that issued it, and a second -initialize replaces amplyInstance, so withdrawal must go to the
// owner rather than to whatever amplyInstance is now.
@property (nonatomic, strong) ASDKAmply *systemEventsListenerOwner;
@property (nonatomic, strong) ASDKAmply *configsListenerOwner;
// Keyed by baseUrl, because withdrawal names a URL rather than a token, and because at most
// one gate per URL may be registered — the JS side evicts before it registers again.
@property (nonatomic, strong) NSMutableDictionary<NSString *, ASDKListenerToken *> *gateTokensByBaseUrl;
@property (nonatomic, assign) AmplyLogLevel currentLogLevel;
// Property calls made before initialize, replayed by it. Every entry is already @try-guarded
// (-applyPropertyOp:named:key:), and the drain guards each one again.
@property (nonatomic, strong) NSMutableArray<void (^)(id)> *pendingPropertyOps;
// Global routing table: mediationId -> the KMP CampaignResolution token awaiting a JS reply.
// Shared across every registered gate because resolveCampaign(mediationId) routes by exact id —
// that lookup is correct regardless of which gate minted the id. Guarded by @synchronized(self).
@property (nonatomic, strong) NSMutableDictionary<NSString *, id<ASDKCampaignResolution>> *pendingCompletions;
// Retains the per-gate presenter instances; the KMP gate registry does not keep them alive.
// Keyed by baseUrl so a withdrawal releases its presenter instead of leaking it for the life
// of the process.
@property (nonatomic, strong) NSMutableDictionary<NSString *, AmplyGatePresenter *> *gatePresentersByBaseUrl;

// Internal hooks used by AmplyGatePresenter (one instance per registerGate).
- (id<ASDKCampaignResolution>)takePendingCompletionForMediationId:(NSString *)mediationId;
- (void)parkPendingCompletion:(id<ASDKCampaignResolution>)resolution forMediationId:(NSString *)mediationId;
- (void)emitGatePresent:(NSDictionary *)payload;
@end

/**
 * One ASDKCampaignPresenter per registerGate registration (per url-pattern).
 *
 * Concurrency model: KMP presents at most one gate per url-pattern at a time (the gate is modal —
 * you cannot show two rewarded ads, or two presentations of the same pattern, at once). KMP's
 * -dismiss is parameterless and is dispatched to the SPECIFIC presenter instance registered for
 * that pattern. So the "which presentation does my dismiss() target" state must live PER-PRESENTER,
 * here in `activeMediationId` — NOT in one global slot on the module. With one global slot, an
 * overlap of two different-pattern gates (A present, B present, A dismiss) routes A's dismiss to
 * B's token. Per-instance state makes A's dismiss abandon only A's own live presentation.
 *
 * Concurrent presentations of the SAME url-pattern are not supported: a second -present overwrites
 * `activeMediationId`, so a later -dismiss targets the latest. That is acceptable and intended
 * given the modal contract above. The module's pendingCompletions stays global (lookup by exact id
 * is always correct), so a JS resolveCampaign for the overwritten id still settles its own token.
 */
@interface AmplyGatePresenter : NSObject <ASDKCampaignPresenter>
@property (nonatomic, weak) Amply *module;
@property (nonatomic, copy) NSString *baseUrl;
// The mediationId this presenter most recently -present'ed and has not yet resolved/abandoned.
// -dismiss targets exactly this id, so it can only ever release THIS gate's live presentation.
// Guarded by @synchronized(self); only ever holds a live id (cleared when its token is taken).
@property (nonatomic, copy) NSString *activeMediationId;
@end

@implementation Amply {
  // Held across every emit into the JS bridge, and taken by -invalidate.
  //
  // Withdrawal alone is not enough. It is a STORE: it stops the SDK acquiring this module for
  // any FUTURE callback, but a Kotlin coroutine thread may already be past its own load and
  // inside onLog/onEvent/onDeepLink right now. RN destroys the JSI object as soon as
  // -invalidate returns, and the emitter callback captured `this` by reference, so a call still
  // in flight then writes through a dangling pointer. Taking this lock in -invalidate IS the
  // join: on return, no emit is running and none can start.
  os_unfair_lock _emitLock;
  BOOL _withdrawn;
}

RCT_EXPORT_MODULE()

- (instancetype)init
{
  if (self = [super init]) {
    _emitLock = OS_UNFAIR_LOCK_INIT;
    _withdrawn = NO;
    _gateTokensByBaseUrl = [NSMutableDictionary new];
  }
  return self;
}

// A key counts as given only if something other than whitespace is left — the same rule the JS
// layer and the Android bridge apply. Nil-safe: messaging nil returns nil, whose length is 0.
static BOOL AmplyIsBlank(NSString *value)
{
  NSString *trimmed =
      [value stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
  return trimmed.length == 0;
}

- (void)initialize:(JS::NativeAmplyModule::AmplyInitializationConfig &)config
           resolve:(RCTPromiseResolveBlock)resolve
            reject:(RCTPromiseRejectBlock)reject
{
  @try {
    NSString *appId = config.appId();
    NSString *apiKeyPublic = config.apiKeyPublic();
    NSString *apiKeySecret = config.apiKeySecret();
    NSString *configBaseUrl = config.configBaseUrl();
    NSString *backendBaseUrl = config.backendBaseUrl();
    NSString *legacyEndpoint = config.endpoint();
    NSString *defaultConfig = config.defaultConfig();
    NSString *appLanguage = config.appLanguage();

    // `backendBaseUrl` wins over the deprecated `endpoint` when both are given:
    // a caller who names the new field has said what they mean.
    NSString *effectiveBackendBaseUrl =
        (backendBaseUrl && backendBaseUrl.length > 0) ? backendBaseUrl : legacyEndpoint;

    if (AmplyIsBlank(appId)) {
      if (reject) {
        reject(@"AMP_INVALID_CONFIG", @"'appId' is required", nil);
      }
      return;
    }

    if (AmplyIsBlank(apiKeyPublic)) {
      if (reject) {
        reject(@"AMP_INVALID_CONFIG", @"'apiKeyPublic' is required", nil);
      }
      return;
    }

    // Required like the two above. Dropped silently, it reached the KMP config builder, whose
    // requireNotNull threw a Kotlin exception across the Objective-C boundary: @try cannot catch
    // that, so the host app aborted at launch instead of getting this rejection.
    if (AmplyIsBlank(apiKeySecret)) {
      if (reject) {
        reject(@"AMP_INVALID_CONFIG", @"'apiKeySecret' is required", nil);
      }
      return;
    }

    // Build the Amply config using the builder pattern
    ASDKAmplyConfigBuilder *configBuilder = [[ASDKAmplyConfigBuilder alloc] init];

    // Configure API settings using the api block
    [configBuilder apiBlock:^(ASDKAmplyApiBuilder *apiBuilder) {
      apiBuilder.appId = appId;
      apiBuilder.apiKeyPublic = apiKeyPublic;
      apiBuilder.apiKeySecret = apiKeySecret;
    }];

    // Applied rather than merely accepted. These were never read at all here, so
    // an integrator pointing the app at a staging stack kept talking to
    // production — no error, no log, just their test traffic landing in real
    // analytics. The manifest and the event API live on different hosts, which
    // is why there are two of them.
    if ((configBaseUrl && configBaseUrl.length > 0) ||
        (effectiveBackendBaseUrl && effectiveBackendBaseUrl.length > 0)) {
      [configBuilder networkBlock:^(ASDKAmplyNetworkBuilder *networkBuilder) {
        if (configBaseUrl && configBaseUrl.length > 0) {
          networkBuilder.configBaseUrl = configBaseUrl;
        }
        if (effectiveBackendBaseUrl && effectiveBackendBaseUrl.length > 0) {
          networkBuilder.backendBaseUrl = effectiveBackendBaseUrl;
        }
      }];
    }

    // Set default config if provided
    if (defaultConfig && defaultConfig.length > 0) {
      configBuilder.defaultConfig = defaultConfig;
    }

    // Same as setAppLanguage at init; the SDK applies it while building the instance. Blank
    // names no language, so it is left out rather than handed over to be warned about.
    if (!AmplyIsBlank(appLanguage)) {
      configBuilder.appLanguage = appLanguage;
    }

    ASDKAmplyConfig *amplyConfig = [configBuilder build];

    // Parse debug and logLevel options BEFORE creating instance
    std::optional<bool> debugOpt = config.debug();
    BOOL debug = debugOpt.has_value() && debugOpt.value();
    NSString *logLevelStr = config.logLevel();

    // Resolve effective log level: logLevel takes precedence over debug
    if (logLevelStr && logLevelStr.length > 0) {
      self.currentLogLevel = AmplyLogLevelFromString(logLevelStr);
    } else if (debug) {
      self.currentLogLevel = AmplyLogLevelDebug;
    } else {
      self.currentLogLevel = AmplyLogLevelNone;
    }

    // Set log level and listener BEFORE creating Amply instance
    // so initialization logs are captured and forwarded to JS
    if (self.currentLogLevel != AmplyLogLevelNone) {
      // Registration comes FIRST. Logger.setLevel emits a log entry synchronously, so setting the
      // level before installing ourselves hands that entry to whatever listener the process had
      // before — on a reload, the module of the host that is going away. That is not the cause of
      // the crash this change fixes (a stale registration was reachable regardless), but it is
      // what made it reproduce on every single reload, and there is no reason to keep the inversion.
      if (!self.logListenerRegistered) {
        self.logListenerToken = [[ASDKLogger shared] setListenerListener:self];
        self.logListenerRegistered = YES;
        RCTLogInfo(@"[AmplyReactNative] Log listener registered");
      }

      RCTLogInfo(@"[AmplyReactNative] Setting log level to: %@ BEFORE instance creation", AmplyLogLevelToString(self.currentLogLevel));
      [[ASDKLogger shared] setLevelLevel:AmplyLogLevelToString(self.currentLogLevel)];
    }

    // Create Amply instance (this triggers initialization and config fetch)
    self.amplyInstance = [[ASDKAmply alloc] initWithConfig:amplyConfig];

    // Register system events listener
    [self registerSystemEventsListenerInternal];

    // Registered here rather than on the first JS subscription: the cached configs are installed
    // at start, and a later registration would miss that change.
    [self registerConfigsListenerInternal];

    // Register for app lifecycle notifications to manage session state
    [self registerLifecycleObservers];

    // Drain buffered property operations. Taken out of the list first and run one by one, each
    // inside its own @try: an op that raised used to abort the loop here, so every op after it was
    // never replayed, the list was never cleared, and initialize rejected while isInitialized
    // already answered YES. The Android bridge drains the same way (DefaultAmplyClient).
    if (self.pendingPropertyOps.count > 0) {
      NSArray<void (^)(id)> *ops = [self.pendingPropertyOps copy];
      [self.pendingPropertyOps removeAllObjects];
      RCTLogInfo(@"[AmplyReactNative] Draining %lu buffered property operations", (unsigned long)ops.count);
      AmplyRunEachGuarded(ops, self.amplyInstance, ^(NSUInteger index, NSException *exception) {
        RCTLogWarn(@"[AmplyReactNative] Buffered property operation #%lu failed: %@", (unsigned long)index, exception.reason);
      });
    }

    RCTLogInfo(@"[AmplyReactNative] Initialized with appId=%@", appId);

    if (resolve) {
      resolve(nil);
    }
  } @catch (NSException *exception) {
    RCTLogError(@"[AmplyReactNative] Failed to initialize: %@", exception.reason);
    if (reject) {
      reject(@"AMP_INIT_FAILED", exception.reason, nil);
    }
  }
}

- (NSNumber *)isInitialized
{
  return @(self.amplyInstance != nil);
}

- (void)track:(JS::NativeAmplyModule::TrackEventPayload &)payload
      resolve:(RCTPromiseResolveBlock)resolve
       reject:(RCTPromiseRejectBlock)reject
{
  if (!self.amplyInstance) {
    if (reject) {
      reject(@"AMP_NOT_INITIALIZED", @"Amply has not been initialized yet", nil);
    }
    return;
  }

  @try {
    NSString *eventName = payload.name();

    if (!eventName || eventName.length == 0) {
      if (reject) {
        reject(@"AMP_INVALID_EVENT", @"Event 'name' is required", nil);
      }
      return;
    }

    // Convert properties to NSDictionary
    NSDictionary *properties = @{};
    id<NSObject> propsObj = payload.properties();
    if (propsObj && [propsObj isKindOfClass:[NSDictionary class]]) {
      properties = (NSDictionary *)propsObj;
    }

    // Use the correct method signature: trackEvent:properties:
    [self.amplyInstance trackEvent:eventName properties:properties];

    RCTLogInfo(@"[AmplyReactNative] Tracked event: %@", eventName);

    if (resolve) {
      resolve(nil);
    }
  } @catch (NSException *exception) {
    RCTLogError(@"[AmplyReactNative] Failed to track event: %@", exception.reason);
    if (reject) {
      reject(@"AMP_TRACK_FAILED", exception.reason, nil);
    }
  }
}

- (void)forwardEvent:(JS::NativeAmplyModule::ForwardEventPayload &)payload
            resolve:(RCTPromiseResolveBlock)resolve
             reject:(RCTPromiseRejectBlock)reject
{
  if (!self.amplyInstance) {
    if (reject) {
      reject(@"AMP_NOT_INITIALIZED", @"Amply has not been initialized yet", nil);
    }
    return;
  }

  @try {
    NSString *source = payload.source();
    NSString *eventName = payload.name();

    if (!source || source.length == 0) {
      if (reject) {
        reject(@"AMP_INVALID_EVENT", @"Event 'source' is required", nil);
      }
      return;
    }
    if (!eventName || eventName.length == 0) {
      if (reject) {
        reject(@"AMP_INVALID_EVENT", @"Event 'name' is required", nil);
      }
      return;
    }

    NSDictionary *properties = @{};
    id<NSObject> propsObj = payload.properties();
    if (propsObj && [propsObj isKindOfClass:[NSDictionary class]]) {
      properties = (NSDictionary *)propsObj;
    }

    // Absent and null are off: only a payload that says `true` asks for sets. Off stays the call
    // it always was, KMP `trackForwarded(source, eventName, properties)` on the ASDKAmply facade.
    std::optional<bool> forwardArraysAsSetsOpt = payload.forwardArraysAsSets();
    BOOL forwardArraysAsSets = forwardArraysAsSetsOpt.has_value() && forwardArraysAsSetsOpt.value();
    if (forwardArraysAsSets) {
      [self.amplyInstance trackForwardedSource:source
                                     eventName:eventName
                                    properties:properties
                           forwardArraysAsSets:YES];
    } else {
      [self.amplyInstance trackForwardedSource:source eventName:eventName properties:properties];
    }

    RCTLogInfo(@"[AmplyReactNative] Forwarded event: %@", eventName);

    if (resolve) {
      resolve(nil);
    }
  } @catch (NSException *exception) {
    RCTLogError(@"[AmplyReactNative] Failed to forward event: %@", exception.reason);
    if (reject) {
      reject(@"AMP_TRACK_FAILED", exception.reason, nil);
    }
  }
}

// Maps the KMP GateDecision enum/sealed value to the JS-facing decision map:
//   { outcome: "proceed", reason: "completed" | "failOpen" } | { outcome: "cancelled" }
// The raw CampaignResult is never surfaced — the SDK collapses it into GateDecision.
static NSDictionary *AmplyGateDecisionToMap(ASDKGateDecision *decision) {
  // Proceed carries a `reason` (Completed / FailOpen); Cancelled carries nothing.
  if ([decision isKindOfClass:[ASDKGateDecisionProceed class]]) {
    ASDKGateDecisionProceed *proceed = (ASDKGateDecisionProceed *)decision;
    NSString *reason = @"failOpen";
    if (proceed.reason == ASDKProceedReason.completed) {
      reason = @"completed";
    }
    return @{@"outcome": @"proceed", @"reason": reason};
  }
  // Cancelled — or any unexpected shape — collapses to its terminal outcome. A
  // Cancelled value is the only non-proceed terminal in the frozen API.
  if ([decision isKindOfClass:[ASDKGateDecisionCancelled class]]) {
    return @{@"outcome": @"cancelled"};
  }
  // Defensive: an unknown decision subtype fails open rather than stranding the caller.
  RCTLogWarn(@"[AmplyReactNative] Unknown GateDecision subtype; failing open");
  return @{@"outcome": @"proceed", @"reason": @"failOpen"};
}

/**
 * Gated form of track. Backed by the K/N-generated async selector for the KMP
 * `suspend fun trackGated(event:props:): GateDecision`. The resolve block is settled
 * exactly once with the collapsed decision map; __block + a settled flag guards the
 * (defensive) double-settle. This NEVER rejects: not-initialized, a thrown exception,
 * or a K/N error all fail open to { outcome: "proceed", reason: "failOpen" }.
 */
- (void)trackGated:(NSString *)event
        properties:(NSDictionary *)properties
           resolve:(RCTPromiseResolveBlock)resolve
            reject:(RCTPromiseRejectBlock)reject
{
  if (!event || event.length == 0) {
    // Even an invalid event fails open rather than rejecting — the JS contract is
    // "trackGated never rejects".
    RCTLogWarn(@"[AmplyReactNative] trackGated with empty event; failing open");
    if (resolve) { resolve(@{@"outcome": @"proceed", @"reason": @"failOpen"}); }
    return;
  }

  NSDictionary *props = [properties isKindOfClass:[NSDictionary class]] ? properties : @{};

  // Contract: resolve EXACTLY ONCE, ON MAIN. Every settle path — fail-open before init, the
  // K/N success completion, the K/N error/cancellation completion, and the @catch — funnels
  // through here. We always hop to the main queue (which serializes the once-guard, so the
  // flag needs no further synchronization) and resolve at most once.
  __block BOOL settled = NO;
  void (^settle)(NSDictionary *) = ^(NSDictionary *decision) {
    dispatch_async(dispatch_get_main_queue(), ^{
      if (settled) { return; }
      settled = YES;
      if (resolve) {
        resolve(decision);
      }
    });
  };
  NSDictionary *failOpen = @{@"outcome": @"proceed", @"reason": @"failOpen"};

  if (!self.amplyInstance) {
    // Fail open: not initialized -> proceed immediately (KMP gate state-machine row 1).
    RCTLogWarn(@"[AmplyReactNative] trackGated before init; failing open");
    settle(failOpen);
    return;
  }

  @try {
    // Confirmed against the published KMP 0.5.0-SNAPSHOT header: the ASDKAmply facade's
    // `suspend fun trackGated(event:properties:)` projects to
    // `-trackGatedEvent:properties:completionHandler:` with a (ASDKGateDecision*, NSError*) handler.
    [self.amplyInstance trackGatedEvent:event
                             properties:props
                      completionHandler:^(ASDKGateDecision *decision, NSError *error) {
      if (error) {
        // A coroutine error/cancellation fails open — never strand the caller. settle() routes
        // this onto main with the same once-guard as the success path (resolve once, on main).
        RCTLogWarn(@"[AmplyReactNative] trackGated coroutine error; failing open: %@", error.localizedDescription);
        settle(failOpen);
        return;
      }
      // settle() already hops to main to match the deeplink/present delivery contract.
      settle(AmplyGateDecisionToMap(decision));
    }];
    RCTLogInfo(@"[AmplyReactNative] trackGated dispatched: %@", event);
  } @catch (NSException *exception) {
    RCTLogError(@"[AmplyReactNative] trackGated threw; failing open: %@", exception.reason);
    settle(failOpen);
  }
}

/**
 * Atomically removes and returns the token parked under `mediationId` from the GLOBAL routing
 * table. Returning the token to exactly one caller is what makes resolve and dismiss mutually-
 * exclusive and at-most-once: whoever takes the token first owns the outcome; every later path
 * gets nil and becomes a no-op. This is the single point that prevents the pending-resolution
 * leak on timeout/cancel/dismiss. (The per-gate "current presentation" slot lives on each
 * AmplyGatePresenter, not here — the presenter clears its own slot around -dismiss.)
 */
- (id<ASDKCampaignResolution>)takePendingCompletionForMediationId:(NSString *)mediationId
{
  if (!mediationId) { return nil; }
  @synchronized (self) {
    if (!self.pendingCompletions) { return nil; }
    id<ASDKCampaignResolution> token = self.pendingCompletions[mediationId];
    if (token) {
      [self.pendingCompletions removeObjectForKey:mediationId];
    }
    return token;
  }
}

/** Parks a resolution token in the global routing table under `mediationId`. */
- (void)parkPendingCompletion:(id<ASDKCampaignResolution>)resolution forMediationId:(NSString *)mediationId
{
  @synchronized (self) {
    if (!self.pendingCompletions) {
      self.pendingCompletions = [NSMutableDictionary new];
    }
    self.pendingCompletions[mediationId] = resolution;
  }
}

/** Surfaces a gate present dispatch to JS. Emitter delivery is async; hop to main to match deeplink. */
- (void)emitGatePresent:(NSDictionary *)payload
{
  // The withdrawn check is INSIDE the block on purpose. This hop is asynchronous, so the block
  // runs after -invalidate may already have returned and RN may already have destroyed the JSI
  // object — a check at the enqueue site would pass and then emit into freed memory. Weak self
  // for the same reason: nothing guarantees the module outlives the hop once the SDK has let go.
  __weak __typeof(self) weakSelf = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    __typeof(self) strongSelf = weakSelf;
    if (!strongSelf) return;
    os_unfair_lock_lock(&strongSelf->_emitLock);
    if (!strongSelf->_withdrawn) {
      [strongSelf emitOnCampaignPresent:payload];
    }
    os_unfair_lock_unlock(&strongSelf->_emitLock);
  });
}

- (void)resolveCampaign:(NSString *)mediationId
                 result:(NSString *)result
{
  id<ASDKCampaignResolution> completion = [self takePendingCompletionForMediationId:mediationId];
  if (!completion) {
    // Late/duplicate/unknown reply — the SDK token is the source of truth and is
    // already settled (or never existed). Ignore.
    RCTLogInfo(@"[AmplyReactNative] resolveCampaign for unknown/settled mediationId=%@; ignored", mediationId);
    return;
  }
  ASDKCampaignResult *mapped = AmplyCampaignResultFromString(result);
  RCTLogInfo(@"[AmplyReactNative] resolveCampaign mediationId=%@ result=%@", mediationId, result);
  // Confirmed against the published header: CampaignResolution.resolve(result:) projects to
  // -resolveResult:.
  [completion resolveResult:mapped];
}

/**
 * Register the bridge as the gate presenter for `baseUrl`. JS is the single capability
 * registry and routes by baseUrl on its side; the native gate carries the abort policy
 * and timeout.
 *
 * FLAG (native-compile gate): the frozen KMP 0.5.0 API is
 *   `registerGate(baseUrl, presenter, onAbort, timeoutMs)`.
 * The selector below is written to the documented K/N convention
 * (`-registerGateBaseUrl:presenter:onAbort:timeoutMs:`) and the ASDKAbortPolicy
 * enum-case names (.cancel / .proceed) are assumed. BOTH the selector and the
 * AbortPolicy projection MUST be confirmed against the published header before publish.
 *
 * Each registration gets its OWN AmplyGatePresenter instance owning its OWN "current
 * presentation" slot, so a dismiss() delivered to this gate's presenter can only abandon THIS
 * gate's live presentation — never one belonging to a different url-pattern's gate.
 */
- (void)registerGate:(NSString *)baseUrl
             onAbort:(NSString *)onAbort
           timeoutMs:(double)timeoutMs
{
  if (!self.amplyInstance) {
    RCTLogWarn(@"[AmplyReactNative] Cannot register gate - Amply not initialized");
    return;
  }
  if (!self.pendingCompletions) {
    self.pendingCompletions = [NSMutableDictionary new];
  }
  if (!self.gatePresentersByBaseUrl) {
    self.gatePresentersByBaseUrl = [NSMutableDictionary new];
  }

  // Defensive: JS evicts before it registers again, but a stale registration here would
  // otherwise be overwritten in the map and leak its token, so withdraw it properly first.
  [self unregisterGate:baseUrl];

  ASDKAbortPolicy *policy = [onAbort isEqualToString:@"proceed"]
      ? ASDKAbortPolicy.proceed
      : ASDKAbortPolicy.cancel;

  AmplyGatePresenter *presenter = [[AmplyGatePresenter alloc] init];
  presenter.module = self;
  presenter.baseUrl = baseUrl;
  // Retain the presenter — the KMP gate registry does not keep it alive.
  self.gatePresentersByBaseUrl[baseUrl] = presenter;

  // JS sends 0 when the caller omits opts.timeoutMs, and 0 does NOT mean "use the default"
  // downstream — KMP clamps it UP to its 1s minimum. Passing it through gave every RN iOS
  // integrator a one-second gate: the presenter's result arrived after the deadline and was
  // discarded, onAbort never applied, and a rewarded ad paid out on a skip. The Android
  // bridge has always mapped this; iOS did not, so the two platforms silently disagreed.
  int64_t effectiveTimeoutMs =
      timeoutMs > 0 ? (int64_t)timeoutMs : AmplyDefaultGateTimeoutMs;

  RCTLogInfo(@"[AmplyReactNative] Registering gate baseUrl=%@ onAbort=%@ timeoutMs=%lld",
             baseUrl, onAbort, effectiveTimeoutMs);
  ASDKListenerToken *gateToken = [self.amplyInstance registerGateBaseUrl:baseUrl
                                                              presenter:presenter
                                                                onAbort:policy
                                                              timeoutMs:effectiveTimeoutMs];
  // Kept so -invalidate can withdraw it. Without this the gate outlives its host: the registry
  // is process-scoped, so the next gated call on this URL would reach a presenter whose module
  // is gone, resolve nothing, and park the caller for the whole fail-open timeout.
  self.gateTokensByBaseUrl[baseUrl] = gateToken;
  self.gateRegistered = YES;
}

/**
 * Withdraws the gate registered for `baseUrl`, releasing both the KMP registration and the
 * presenter instance this module was retaining on its behalf. A no-op when nothing is
 * registered for that URL, so JS can call it without checking first.
 *
 * Withdrawal is by URL rather than by token because the token never crosses the bridge — and
 * it must exist at all because a gate outliving its presenter is invisible: the next gated
 * call on that URL parks for the whole fail-open timeout with no crash, no error and nothing
 * in the console.
 */
- (void)unregisterGate:(NSString *)baseUrl
{
  ASDKListenerToken *gateToken = self.gateTokensByBaseUrl[baseUrl];
  if (!gateToken) {
    return;
  }
  [self.gateTokensByBaseUrl removeObjectForKey:baseUrl];
  [self.gatePresentersByBaseUrl removeObjectForKey:baseUrl];

  // The instance can be gone already if the SDK was torn down between register and withdraw;
  // dropping our own bookkeeping above is still correct in that case.
  if (self.amplyInstance) {
    [self.amplyInstance unregisterGateToken:gateToken];
  }
  RCTLogInfo(@"[AmplyReactNative] Unregistered gate baseUrl=%@", baseUrl);

  if (self.gateTokensByBaseUrl.count == 0) {
    self.gateRegistered = NO;
  }
}

- (void)getRecentEvents:(double)limit
                resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject
{
  if (!self.amplyInstance) {
    if (reject) {
      reject(@"AMP_NOT_INITIALIZED", @"Amply has not been initialized yet", nil);
    }
    return;
  }

  // Use the async completion handler API
  [self.amplyInstance getRecentEventsLimit:(int32_t)limit completionHandler:^(NSArray<id<ASDKEventInterface>> *events, NSError *error) {
    if (error) {
      RCTLogError(@"[AmplyReactNative] Failed to get recent events: %@", error.localizedDescription);
      if (reject) {
        reject(@"AMP_EVENTS_FAILED", error.localizedDescription, error);
      }
      return;
    }

    NSMutableArray *result = [NSMutableArray array];

    for (id<ASDKEventInterface> event in events) {
      NSMutableDictionary *eventDict = [NSMutableDictionary dictionary];
      eventDict[@"name"] = event.name;
      eventDict[@"timestamp"] = @(event.timestamp);
      eventDict[@"type"] = event.type.name.lowercaseString;
      eventDict[@"properties"] = AmplyJSDictionaryFromNative(event.properties);
      [result addObject:eventDict];
    }

    RCTLogInfo(@"[AmplyReactNative] Fetched %lu recent events", (unsigned long)result.count);

    if (resolve) {
      resolve(result);
    }
  }];
}

// The JS spelling of a touch kind. A kind this bridge does not know is passed through lowercased
// rather than dropped here: the TS layer is the one place that decides what an unknown kind means.
static NSString *AmplyCampaignTouchKindToString(ASDKCampaignTouchKind *kind) {
  if ([kind isEqual:ASDKCampaignTouchKind.shown]) return @"shown";
  if ([kind isEqual:ASDKCampaignTouchKind.engaged]) return @"engaged";
  return kind.name.lowercaseString ?: @"";
}

- (void)getLastCampaignTouch:(double)withinMs
                     resolve:(RCTPromiseResolveBlock)resolve
                      reject:(RCTPromiseRejectBlock)reject
{
  // Not a rejection, unlike getRecentEvents: the SDK answers "not initialised" with null for this
  // query, and the bridge keeps that contract instead of inventing an error for it.
  if (!self.amplyInstance) {
    if (resolve) {
      resolve([NSNull null]);
    }
    return;
  }

  [self.amplyInstance getLastCampaignTouchWithinMs:(int64_t)withinMs
                                 completionHandler:^(ASDKCampaignTouch *touch, NSError *error) {
    if (error) {
      RCTLogError(@"[AmplyReactNative] Failed to get last campaign touch: %@", error.localizedDescription);
      if (reject) {
        reject(@"AMP_CAMPAIGN_TOUCH_FAILED", error.localizedDescription, error);
      }
      return;
    }
    if (!resolve) {
      return;
    }
    if (!touch) {
      resolve([NSNull null]);
      return;
    }
    resolve(@{
      @"campaignId": touch.campaignId ?: @"",
      @"campaignName": touch.campaignName ?: @"",
      @"kind": AmplyCampaignTouchKindToString(touch.kind),
      @"atMs": @(touch.atMs),
    });
  }];
}

- (void)getDeviceId:(RCTPromiseResolveBlock)resolve
            reject:(RCTPromiseRejectBlock)reject
{
  // Resolves null for every failure, never rejects: the SDK's contract for this query is "null
  // when there is no id", and a missing id must not break the flow that asked for it.
  if (!self.amplyInstance) {
    if (resolve) {
      resolve([NSNull null]);
    }
    return;
  }

  [self.amplyInstance getDeviceIdWithCompletionHandler:^(NSString *deviceId, NSError *error) {
    if (error) {
      RCTLogError(@"[AmplyReactNative] Failed to get device id: %@", error.localizedDescription);
      if (resolve) {
        resolve([NSNull null]);
      }
      return;
    }
    if (!resolve) {
      return;
    }
    resolve(deviceId ?: [NSNull null]);
  }];
}

// Parses an array of `{name, value}` dicts into native EventParam objects.
//
// Bad-shape entries (non-dict, missing/non-string name) are silently dropped — this
// matches Android's `toEventParams()`, which filters them at parse time without
// any signal. Entries whose name parsed cleanly but whose value is null/missing
// are also dropped from the result, but they additionally flip `outDroppedNullValue`
// to YES. Callers that need all-or-nothing semantics (i.e. `@events`) can use that
// flag to skip the surrounding event, matching Android's `toNativeEventOrNull()`.
static NSArray<ASDKDataSetTypeEventParam *> *AmplyEventParamsFromArray(id raw, BOOL *outDroppedNullValue) {
  if (outDroppedNullValue) *outDroppedNullValue = NO;
  if (![raw isKindOfClass:[NSArray class]]) {
    return @[];
  }
  NSArray *rawArray = (NSArray *)raw;
  NSMutableArray<ASDKDataSetTypeEventParam *> *result = [NSMutableArray arrayWithCapacity:rawArray.count];
  for (id item in rawArray) {
    if (![item isKindOfClass:[NSDictionary class]]) continue;
    NSDictionary *dict = item;
    NSString *name = dict[@"name"];
    if (![name isKindOfClass:[NSString class]]) continue;
    id value = dict[@"value"];
    if (value == nil || value == [NSNull null]) {
      if (outDroppedNullValue) *outDroppedNullValue = YES;
      continue;
    }
    // valueType:nil → SDK falls back to raw attribute columns (no typed coercion),
    // matching the Android bridge which relies on the Kotlin default.
    [result addObject:[[ASDKDataSetTypeEventParam alloc] initWithName:name value:value compareType:@"===" valueType:nil]];
  }
  return result;
}

static ASDKDataSetType *AmplyDataSetTypeFromDictionary(NSDictionary *type, NSString **outError) {
  if (![type isKindOfClass:[NSDictionary class]]) {
    if (outError) *outError = @"DataSetType payload must be an object";
    return nil;
  }
  NSString *kind = type[@"kind"];
  if (![kind isKindOfClass:[NSString class]]) {
    if (outError) *outError = @"DataSetType.kind is required";
    return nil;
  }

  if ([kind isEqualToString:@"@device"]) return ASDKDataSetTypeDevice.shared;
  if ([kind isEqualToString:@"@user"]) return ASDKDataSetTypeUser.shared;
  if ([kind isEqualToString:@"@custom"]) return ASDKDataSetTypeCustom.shared;
  if ([kind isEqualToString:@"@session"]) return ASDKDataSetTypeSession.shared;

  if ([kind isEqualToString:@"@triggeredEvent"]) {
    NSDictionary *data = type[@"data"];
    if (![data isKindOfClass:[NSDictionary class]]) {
      if (outError) *outError = @"TriggeredEvent data is required";
      return nil;
    }
    id strategyValue = data[@"countStrategy"];
    NSString *strategyName = [strategyValue isKindOfClass:[NSString class]] ? (NSString *)strategyValue : nil;
    ASDKDataSetTypeTriggeredEventCountStrategy *strategy = nil;
    if ([strategyName isEqualToString:@"global"]) {
      strategy = ASDKDataSetTypeTriggeredEventCountStrategy.global;
    } else if ([strategyName isEqualToString:@"session"]) {
      strategy = ASDKDataSetTypeTriggeredEventCountStrategy.session;
    } else {
      if (outError) *outError = @"TriggeredEvent.countStrategy must be 'global' or 'session'";
      return nil;
    }
    NSArray<ASDKDataSetTypeEventParam *> *params = AmplyEventParamsFromArray(data[@"params"], NULL);
    NSString *eventName = [data[@"eventName"] isKindOfClass:[NSString class]] ? data[@"eventName"] : nil;
    return [[ASDKDataSetTypeTriggeredEvent alloc] initWithCountStrategy:strategy
                                                                 params:params
                                                              eventName:eventName];
  }

  if ([kind isEqualToString:@"@events"]) {
    NSArray *data = type[@"data"];
    if (![data isKindOfClass:[NSArray class]]) {
      if (outError) *outError = @"Events data list is required";
      return nil;
    }
    NSMutableArray<ASDKDataSetTypeEventsEvent *> *events = [NSMutableArray array];
    for (id item in data) {
      if (![item isKindOfClass:[NSDictionary class]]) continue;
      NSDictionary *eventDict = item;
      NSString *eventNameStr = eventDict[@"name"];
      if (![eventNameStr isKindOfClass:[NSString class]]) continue;
      id typeValue = eventDict[@"type"];
      NSString *typeName = [typeValue isKindOfClass:[NSString class]] ? (NSString *)typeValue : nil;
      ASDKEventType *eventType = [typeName isEqualToString:@"system"] ? ASDKEventType.system : ASDKEventType.custom;
      // Match Android: if any supplied param had a non-null name but null/missing value,
      // drop the whole event (mirrors toNativeEventOrNull()'s size-mismatch check).
      BOOL droppedNullValue = NO;
      NSArray<ASDKDataSetTypeEventParam *> *params = AmplyEventParamsFromArray(eventDict[@"params"], &droppedNullValue);
      if (droppedNullValue) continue;
      // id:nil → id-less declaration (limits-style): not projected into
      // @events.aggregates, still fully queryable through @events.data.
      [events addObject:[[ASDKDataSetTypeEventsEvent alloc] initWithName:eventNameStr type:eventType params:params id:nil]];
    }
    return [[ASDKDataSetTypeEvents alloc] initWithData:events];
  }

  if (outError) *outError = [NSString stringWithFormat:@"Unknown dataset type: %@", kind];
  return nil;
}

- (void)getDataSetSnapshot:(NSDictionary *)type
                   resolve:(RCTPromiseResolveBlock)resolve
                    reject:(RCTPromiseRejectBlock)reject
{
  if (!self.amplyInstance) {
    if (reject) {
      reject(@"AMP_NOT_INITIALIZED", @"Amply has not been initialized yet", nil);
    }
    return;
  }

  NSString *parseError = nil;
  ASDKDataSetType *dataSetType = AmplyDataSetTypeFromDictionary(type, &parseError);
  if (!dataSetType) {
    if (reject) {
      reject(@"AMP_INVALID_TYPE", parseError ?: @"Invalid dataset type payload", nil);
    }
    return;
  }

  RCTLogInfo(@"[AmplyReactNative] getDataSetSnapshot called with kind: %@", type[@"kind"]);

  [self.amplyInstance getDataSetSnapshotType:dataSetType completionHandler:^(NSDictionary<NSString *, id> *snapshot, NSError *error) {
    if (error) {
      RCTLogError(@"[AmplyReactNative] Failed to get data set snapshot: %@", error.localizedDescription);
      if (reject) {
        reject(@"AMP_DATASET_FAILED", error.localizedDescription, error);
      }
      return;
    }

    RCTLogInfo(@"[AmplyReactNative] Got dataset snapshot, keys: %@", [snapshot allKeys]);

    if (resolve) {
      resolve(AmplyJSDictionaryFromNative(snapshot));
    }
  }];
}

/**
 * Registers a listener for deep links triggered by Amply SDK campaigns.
 *
 * This listener allows app developers to:
 * 1. Know that a deep link originated from Amply SDK (vs. external sources like
 *    push notifications, browser links, or other SDKs)
 * 2. Access campaign metadata via the `info` dictionary (campaign ID, variant, etc.)
 *    that is not available in the URL itself
 * 3. Track/log Amply-specific deep link events for analytics
 *
 * Example use case:
 *   // In JS:
 *   Amply.addDeepLinkListener(event => {
 *     // We know this deep link came from an Amply campaign, not from elsewhere
 *     analytics.track('Amply campaign triggered', { url: event.url, info: event.info });
 *   });
 *
 * The deep link flow:
 *   Campaign triggers → KMP SDK → onDeepLink callback → JS event emitted
 *                                      ↓ (then)
 *                              UIApplication.openURL() → Linking API
 *
 * Note: The listener is an observer, not a controller. The SDK will still open
 * the URL via system after emitting the event.
 *
 * This ensures feature parity with Android implementation.
 */
- (void)registerDeepLinkListener
{
  if (!self.amplyInstance) {
    RCTLogWarn(@"[AmplyReactNative] Cannot register deep link listener - Amply not initialized");
    return;
  }

  if (self.deepLinkListenerRegistered) {
    RCTLogInfo(@"[AmplyReactNative] Deep link listener already registered");
    return;
  }

  RCTLogInfo(@"[AmplyReactNative] Registering deep link listener");
  self.deepLinkListenerToken = [self.amplyInstance registerDeepLinkListenerListener:self];
  self.deepLinkListenerRegistered = YES;
}

#pragma mark - ASDKDeepLinkListener

/**
 * Called by KMP SDK when a campaign — a DeepLink campaign or a mini-app button — opens a link.
 *
 * The listener is an observer, exactly as on Android and as `Amply.addDeepLinkListener` is
 * documented: it hands the link and its campaign `info` to JS and returns NO, so the SDK still
 * opens the URL through the system (`UIApplication open:options:completionHandler:`) and the app
 * receives it through `Linking` like any other link.
 *
 * It used to return YES and open only http/https itself, on the belief that the SDK used the
 * deprecated `openURL:`. The SDK has long used the modern call; returning YES meant an app that
 * merely subscribed for attribution silently lost every link to its own scheme.
 */
- (BOOL)onDeepLinkUrl:(NSString *)url info:(NSDictionary<NSString *, id> *)info
{
  RCTLogInfo(@"[AmplyReactNative] Received deep link from Amply: url=%@", url);

  NSDictionary *payload = @{
    @"url": url ?: @"",
    @"info": AmplyJSDictionaryFromNative(info),
    @"consumed": @NO
  };

  os_unfair_lock_lock(&_emitLock);
  if (!_withdrawn) {
    [self emitOnDeepLink:payload];
  }
  os_unfair_lock_unlock(&_emitLock);

  return NO; // Observer only: the SDK opens the URL.
}

- (void)setCustomProperties:(NSDictionary *)properties
{
  NSString *keys = [properties.allKeys componentsJoinedByString:@", "];
  [self applyPropertyOp:^(ASDKAmply *instance) {
    for (NSString *key in properties) {
      id value = properties[key];
      if (value && ![value isKindOfClass:[NSNull class]]) {
        [instance setCustomPropertyKey:key value:value];
      }
    }
    RCTLogInfo(@"[AmplyReactNative] Custom properties set: %@", keys);
  } named:@"setCustomProperties" key:keys];
}

- (void)getCustomProperty:(NSString *)key
                   resolve:(RCTPromiseResolveBlock)resolve
                    reject:(RCTPromiseRejectBlock)reject
{
  if (!self.amplyInstance) {
    if (reject) {
      reject(@"AMP_NOT_INITIALIZED", @"Amply has not been initialized yet", nil);
    }
    return;
  }

  [self.amplyInstance getCustomPropertyKey:key completionHandler:^(id _Nullable_result value, NSError * _Nullable error) {
    if (error) {
      if (reject) {
        reject(@"AMP_CUSTOM_PROP_FAILED", error.localizedDescription, error);
      }
      return;
    }

    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    if (value && ![value isKindOfClass:[NSNull class]]) {
      result[@"value"] = AmplyJSValueFromNative(value);
    }

    if (resolve) {
      resolve(result);
    }
  }];
}

/**
 * The items of a set mutation as an immutable copy, or nil when [raw] is not an array of strings.
 * The whole call is refused rather than filtered, as the SDK refuses an invalid operand whole.
 */
static NSArray<NSString *> *AmplyStringItemsFromArray(id raw) {
  if (![raw isKindOfClass:[NSArray class]]) {
    return nil;
  }
  for (id item in (NSArray *)raw) {
    if (![item isKindOfClass:[NSString class]]) {
      return nil;
    }
  }
  return [(NSArray<NSString *> *)raw copy];
}

/**
 * Runs [apply] now, or parks it until initialize; @try keeps an ObjC exception out of the host app.
 * The one path for every buffered call — property, set, user id, language — so none of them can be
 * the unguarded one. [key] is only for the log line: nil for a call whose argument is not loggable
 * (a user id is often an email).
 */
- (void)applyPropertyOp:(void (^)(ASDKAmply *))apply named:(NSString *)name key:(NSString *)key
{
  NSString *label = key ? [NSString stringWithFormat:@"%@('%@')", name, key] : name;
  void (^guarded)(ASDKAmply *) = ^(ASDKAmply *instance) {
    @try {
      apply(instance);
    } @catch (NSException *exception) {
      RCTLogWarn(@"[AmplyReactNative] %@ failed: %@", label, exception.reason);
    }
  };

  if (self.amplyInstance) {
    guarded(self.amplyInstance);
  } else {
    RCTLogInfo(@"[AmplyReactNative] Buffering %@ until init", label);
    if (!self.pendingPropertyOps) self.pendingPropertyOps = [NSMutableArray new];
    [self.pendingPropertyOps addObject:guarded];
  }
}

- (void)addToCustomPropertySet:(NSString *)key values:(NSArray *)values
{
  NSArray<NSString *> *items = AmplyStringItemsFromArray(values);
  if (!items) {
    RCTLogWarn(@"[AmplyReactNative] addToCustomPropertySet('%@') ignored: values must be a list of strings", key);
    return;
  }
  [self applyPropertyOp:^(ASDKAmply *instance) {
    [instance addToCustomPropertySetKey:key values:items];
    RCTLogInfo(@"[AmplyReactNative] Custom property set items added: %@", key);
  } named:@"addToCustomPropertySet" key:key];
}

- (void)removeFromCustomPropertySet:(NSString *)key values:(NSArray *)values
{
  NSArray<NSString *> *items = AmplyStringItemsFromArray(values);
  if (!items) {
    RCTLogWarn(@"[AmplyReactNative] removeFromCustomPropertySet('%@') ignored: values must be a list of strings", key);
    return;
  }
  [self applyPropertyOp:^(ASDKAmply *instance) {
    [instance removeFromCustomPropertySetKey:key values:items];
    RCTLogInfo(@"[AmplyReactNative] Custom property set items removed: %@", key);
  } named:@"removeFromCustomPropertySet" key:key];
}

- (void)removeCustomProperty:(NSString *)key
{
  [self applyPropertyOp:^(ASDKAmply *instance) {
    [instance removeCustomPropertyKey:key];
    RCTLogInfo(@"[AmplyReactNative] Custom property removed: %@", key);
  } named:@"removeCustomProperty" key:key];
}

- (void)clearCustomProperties
{
  [self applyPropertyOp:^(ASDKAmply *instance) {
    [instance clearCustomProperties];
    RCTLogInfo(@"[AmplyReactNative] All custom properties cleared");
  } named:@"clearCustomProperties" key:nil];
}

#pragma mark - Configs

// Synchronous reads. Before initialize there is no instance, and every read answers "absent".
// A value travels as {value}: a sync method cannot return an arbitrary JSON value. Absent is {}.
// JSON null and absent both read as null in JS, so one read of the snapshot is enough.
- (NSDictionary *)configsGet:(NSString *)path
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || path == nil) {
    return @{};
  }
  id value = AmplyJSValueFromNative([instance.configs getPath:path]);
  if (value == nil || value == (id)kCFNull) {
    return @{};
  }
  return @{@"value": value};
}

- (NSNumber *)configsHas:(NSString *)path
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || path == nil) {
    return @NO;
  }
  return @([instance.configs hasPath:path]);
}

- (NSString *)configsGetString:(NSString *)path defaultValue:(NSString *)defaultValue
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || path == nil || defaultValue == nil) {
    return defaultValue ?: @"";
  }
  return [instance.configs getStringPath:path default:defaultValue];
}

- (NSNumber *)configsGetNumber:(NSString *)path defaultValue:(double)defaultValue
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || path == nil) {
    return @(defaultValue);
  }
  return @([instance.configs getNumberPath:path default:defaultValue]);
}

- (NSNumber *)configsGetBool:(NSString *)path defaultValue:(BOOL)defaultValue
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || path == nil) {
    return defaultValue ? @YES : @NO;
  }
  return [instance.configs getBoolPath:path default:defaultValue] ? @YES : @NO;
}

- (NSArray<NSString *> *)configsKeys
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil) {
    return @[];
  }
  return [[instance.configs keys] copy] ?: @[];
}

- (NSDictionary *)configsRevision:(NSString *)key
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || key == nil) {
    return @{};
  }
  ASDKInt *revision = [instance.configs revisionKey:key];
  // Re-boxed as a plain NSNumber; the Kotlin box is a subclass React Native need not know.
  return revision != nil ? @{@"value": @(revision.intValue)} : @{};
}

- (NSNumber *)configsIsPreview:(NSString *)key
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || key == nil) {
    return @NO;
  }
  return @([instance.configs isPreviewKey:key]);
}

- (NSDictionary *)configsDefaultsRevision
{
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil) {
    return @{};
  }
  ASDKLong *revision = instance.configs.defaultsRevision;
  // Re-boxed as a plain NSNumber, as in configsRevision.
  return revision != nil ? @{@"value": @(revision.longLongValue)} : @{};
}

#pragma mark - ASDKConfigsListener

// Called on an SDK thread, like the other seams, and guarded by the same emit barrier.
- (void)onConfigsUpdatedKeys:(NSArray<NSString *> *)keys
{
  NSDictionary *payload = @{@"keys": [keys copy] ?: @[]};

  os_unfair_lock_lock(&_emitLock);
  if (!_withdrawn) {
    @try {
      [self emitOnConfigsUpdated:payload];
    } @catch (NSException *exception) {
      RCTLogWarn(@"[AmplyReactNative] Dropped a configs update: %@", exception.reason);
    }
  }
  os_unfair_lock_unlock(&_emitLock);
}

- (void)addListener:(NSString *)eventName
{
  // Required by RN EventEmitter contracts.
  RCTLogInfo(@"[AmplyReactNative] addListener called for event: %@", eventName);
}

- (void)removeListeners:(double)count
{
  // Required by RN EventEmitter contracts.
  RCTLogInfo(@"[AmplyReactNative] removeListeners called with count: %f", count);
}

- (void)setUserId:(NSString *)userId
{
  // Buffered like the property calls above rather than dropped: an app that identifies the
  // user before `initialize` resolves used to lose that id on iOS without a word.
  // No value in any log line: ids are often emails, and the Amplitude plugin calls this on every
  // login.
  [self applyPropertyOp:^(ASDKAmply *instance) {
    [instance setUserIdUserId:userId];
    RCTLogInfo(@"[AmplyReactNative] User ID %@", userId ? @"set" : @"cleared");
  } named:@"setUserId" key:nil];
}

- (void)setAppLanguage:(NSString *)tag
{
  // Buffered like setUserId. The JS layer already holds a pre-init call and folds it into the
  // config, so this only catches a call that reaches native before the instance exists anyway.
  [self applyPropertyOp:^(ASDKAmply *instance) {
    [instance setAppLanguageTag:tag];
    RCTLogInfo(@"[AmplyReactNative] App language set to: %@", tag ?: @"<null>");
  } named:@"setAppLanguage" key:tag];
}

- (void)setLogLevel:(NSString *)level
{
  self.currentLogLevel = AmplyLogLevelFromString(level);
  RCTLogInfo(@"[AmplyReactNative] Log level set to: %@", level);

  // Register BEFORE setting the level, for the reason spelled out in -initialize:.
  if (self.currentLogLevel != AmplyLogLevelNone && !self.logListenerRegistered) {
    self.logListenerToken = [[ASDKLogger shared] setListenerListener:self];
    self.logListenerRegistered = YES;
    RCTLogInfo(@"[AmplyReactNative] Log listener registered via setLogLevel");
  }

  [[ASDKLogger shared] setLevelLevel:level];
}

- (NSNumber *)handleUrl:(NSString *)url
{
  // Not buffered: a link is only meaningful to a live SDK, and the answer is needed right now.
  ASDKAmply *instance = self.amplyInstance;
  if (instance == nil || url == nil) {
    return @NO;
  }
  return @([instance handleUrlUrl:url]);
}

- (NSString *)getLogLevel
{
  return AmplyLogLevelToString(self.currentLogLevel);
}

#pragma mark - Internal Listener Registration

- (void)registerSystemEventsListenerInternal
{
  if (!self.amplyInstance) {
    return;
  }
  if (self.systemEventsListenerRegistered && self.systemEventsListenerOwner == self.amplyInstance) {
    return;
  }
  // Registered on an earlier instance (a repeated -initialize): withdraw it there first.
  [self withdrawSystemEventsListener];
  self.systemEventsListenerToken = [self.amplyInstance setSystemEventsListenerListener:self];
  self.systemEventsListenerOwner = self.amplyInstance;
  self.systemEventsListenerRegistered = YES;
  RCTLogInfo(@"[AmplyReactNative] System events listener registered");
}

- (void)withdrawSystemEventsListener
{
  if (self.systemEventsListenerToken) {
    [self.systemEventsListenerOwner clearSystemEventsListenerToken:self.systemEventsListenerToken];
  }
  self.systemEventsListenerToken = nil;
  self.systemEventsListenerOwner = nil;
  self.systemEventsListenerRegistered = NO;
}

- (void)registerConfigsListenerInternal
{
  if (!self.amplyInstance) {
    return;
  }
  if (self.configsListenerToken != nil && self.configsListenerOwner == self.amplyInstance) {
    return;
  }
  // Registered on an earlier instance (a repeated -initialize): withdraw it there first.
  [self withdrawConfigsListener];
  self.configsListenerToken = [self.amplyInstance.configs addListenerListener:self];
  self.configsListenerOwner = self.amplyInstance;
  RCTLogInfo(@"[AmplyReactNative] Configs listener registered");
}

- (void)withdrawConfigsListener
{
  if (self.configsListenerToken) {
    [self.configsListenerOwner.configs removeListenerToken:self.configsListenerToken];
  }
  self.configsListenerToken = nil;
  self.configsListenerOwner = nil;
}

#pragma mark - App Lifecycle Management

- (void)registerLifecycleObservers
{
  if (self.lifecycleObserversRegistered) {
    return;
  }

  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(handleAppDidEnterBackground:)
                                               name:UIApplicationDidEnterBackgroundNotification
                                             object:nil];

  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(handleAppWillEnterForeground:)
                                               name:UIApplicationWillEnterForegroundNotification
                                             object:nil];

  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(handleAppWillTerminate:)
                                               name:UIApplicationWillTerminateNotification
                                             object:nil];

  self.lifecycleObserversRegistered = YES;
  RCTLogInfo(@"[AmplyReactNative] App lifecycle observers registered");
}

- (void)handleAppDidEnterBackground:(NSNotification *)notification
{
  RCTLogInfo(@"[AmplyReactNative] App entered background - pausing session");
  if (self.amplyInstance) {
    [self.amplyInstance pauseSession];
  }
}

- (void)handleAppWillEnterForeground:(NSNotification *)notification
{
  RCTLogInfo(@"[AmplyReactNative] App entering foreground - resuming session");
  if (self.amplyInstance) {
    [self.amplyInstance resumeSession];
  }
}

- (void)handleAppWillTerminate:(NSNotification *)notification
{
  RCTLogInfo(@"[AmplyReactNative] App terminating - stopping session");
  if (self.amplyInstance) {
    [self.amplyInstance stopSession];
  }
}

- (void)invalidate
{
  // The bridge is going away, and with it the JS emitter every callback below writes into. The
  // SDK, however, is process-scoped and keeps running — its background coroutines (the events
  // ticker, the campaign loader) go on logging. If we are still installed at that point, each of
  // those calls reaches a module whose emitter has been destroyed, and the fault is a memory
  // access, not an exception: no @try and no Kotlin try can intercept it.
  //
  // Withdrawal is by TOKEN. It used to pass `self`, and that never matched: an ObjC object is
  // adapted afresh on every crossing into Kotlin, so the SDK's identity compare found nothing to
  // remove and the withdrawal silently did nothing at all. Measured, not deduced — the retain
  // count did not fall across the call.
  if (self.logListenerToken) {
    [[ASDKLogger shared] clearListenerToken:self.logListenerToken];
    self.logListenerToken = nil;
  }

  // Every seam, not just the logger. The deeplink registration APPENDS, so leaving it behind does
  // not merely leak this module — every reload adds another dead listener and each future deeplink
  // is fanned out to all of them.
  [self withdrawSystemEventsListener];
  if (self.deepLinkListenerToken) {
    [self.amplyInstance removeDeepLinkListenerToken:self.deepLinkListenerToken];
    self.deepLinkListenerToken = nil;
  }
  [self withdrawConfigsListener];

  // Gates too, which had no withdrawal at all before. The registry is process-scoped: a gate left
  // registered by a module that is going away parks the next gated call on that URL for the whole
  // fail-open timeout, silently.
  for (ASDKListenerToken *gateToken in self.gateTokensByBaseUrl.allValues) {
    [self.amplyInstance unregisterGateToken:gateToken];
  }
  [self.gateTokensByBaseUrl removeAllObjects];
  [self.gatePresentersByBaseUrl removeAllObjects];

  [[NSNotificationCenter defaultCenter] removeObserver:self];
  self.logListenerRegistered = NO;
  self.deepLinkListenerRegistered = NO;
  self.systemEventsListenerRegistered = NO;
  self.gateRegistered = NO;

  // Settle anything a gate left in flight, HERE rather than in -dealloc. -dealloc could not do
  // this job: the SDK held this module strongly precisely because withdrawal never worked, so it
  // never ran. Android has always settled from its own invalidate path; this brings iOS level.
  [self settlePendingCompletionsFailingOpen];

  // THE JOIN, and it must come last. Everything above is a store — it stops the SDK acquiring
  // this module for anything new. It cannot stop a Kotlin coroutine thread that is already past
  // its own load and inside an emit right now. Taking the lock waits for that call to finish;
  // setting the flag under it stops any later one from starting. RN destroys the JSI object as
  // soon as this method returns, so without this there is still a window where a call in flight
  // writes through the emitter's dangling captured pointer.
  os_unfair_lock_lock(&_emitLock);
  _withdrawn = YES;
  os_unfair_lock_unlock(&_emitLock);
}

/**
 * Fails open every gate presentation still awaiting a JS reply, so no caller is left hanging.
 *
 * Idempotent: pendingCompletions is emptied under @synchronized, so the second pass from -dealloc
 * finds nothing to do.
 */
- (void)settlePendingCompletionsFailingOpen
{
  NSArray<id<ASDKCampaignResolution>> *inFlight = nil;
  @synchronized (self) {
    inFlight = self.pendingCompletions.allValues;
    [self.pendingCompletions removeAllObjects];
  }
  for (id<ASDKCampaignResolution> completion in inFlight) {
    @try {
      [completion resolveResult:ASDKCampaignResult.unavailable];
    } @catch (NSException *exception) {
      // Best-effort cleanup during teardown.
    }
  }
}

- (void)dealloc
{
  // Belt and braces. Unlike before, this CAN now run: once the token withdrawal above actually
  // removes us, the SDK stops holding this module and it is released on schedule.
  if (self.logListenerToken) {
    [[ASDKLogger shared] clearListenerToken:self.logListenerToken];
  }
  [[NSNotificationCenter defaultCenter] removeObserver:self];
  [self settlePendingCompletionsFailingOpen];
}

#pragma mark - ASDKSystemEventsListener

- (void)onEventEvent:(id<ASDKEventInterface>)event
{
  RCTLogInfo(@"[AmplyReactNative] System event received: %@", event.name);

  NSDictionary *payload = @{
    @"name": event.name ?: @"",
    @"type": @"system",
    @"timestamp": @(event.timestamp),
    @"properties": AmplyJSDictionaryFromNative(event.properties)
  };

  // Same boundary, same hazard as -onLogEntry:. The system-events channel is also called from
  // Kotlin background coroutines and also writes into the JS emitter, so it can outlive the
  // bridge in exactly the same way. Guarded here rather than waiting for the second crash report.
  os_unfair_lock_lock(&_emitLock);
  if (!_withdrawn) {
    @try {
      [self emitOnSystemEvent:payload];
    } @catch (NSException *exception) {
      RCTLogWarn(@"[AmplyReactNative] Dropped a system event: %@", exception.reason);
    }
  }
  os_unfair_lock_unlock(&_emitLock);
}

#pragma mark - ASDKLogListener

- (void)onLogEntry:(ASDKLogEntry *)entry
{
  // Forward log entries to JS as DebugLog events via the system event channel
  NSString *levelStr = @"debug";
  ASDKLogLevel *level = entry.level;
  if (level == ASDKLogLevel.error) {
    levelStr = @"error";
  } else if (level == ASDKLogLevel.warn) {
    levelStr = @"warn";
  } else if (level == ASDKLogLevel.info) {
    levelStr = @"info";
  }

  NSMutableDictionary *properties = [NSMutableDictionary dictionary];
  properties[@"level"] = levelStr;
  properties[@"category"] = entry.category ?: @"sdk";
  properties[@"message"] = entry.message ?: @"";
  if (entry.details) {
    properties[@"details"] = AmplyJSDictionaryFromNative(entry.details);
  }

  NSDictionary *payload = @{
    @"name": @"DebugLog",
    @"type": @"log",
    @"timestamp": @(entry.timestamp),
    @"properties": properties
  };

  // This method is called FROM Kotlin/Native, across the ObjC boundary. An NSException raised
  // here does not unwind back into Kotlin — the runtime's terminate handler kills the process,
  // which is why a dead JS emitter shows up as std::terminate with no app frame in the stack.
  // A Kotlin-side try/catch cannot catch this; it has to be stopped on this side.
  os_unfair_lock_lock(&_emitLock);
  if (!_withdrawn) {
    @try {
      [self emitOnSystemEvent:payload];
    } @catch (NSException *exception) {
      // Deliberately not routed back through the SDK logger: that would re-enter this method.
      RCTLogWarn(@"[AmplyReactNative] Dropped a log entry: %@", exception.reason);
    }
  }
  os_unfair_lock_unlock(&_emitLock);
}

- (std::shared_ptr<TurboModule>)getTurboModule:(const ObjCTurboModule::InitParams &)params
{
  return std::make_shared<NativeAmplyModuleSpecJSI>(params);
}

@end

#pragma mark - AmplyGatePresenter (one instance per registerGate / url-pattern)

@implementation AmplyGatePresenter

/**
 * Called by the KMP SDK when this gate dispatches its (blocking) presentation. We mint a
 * mediationId, park the resolution token in the module's GLOBAL routing table, record it as
 * THIS presenter's current presentation, and surface the dispatch to JS. JS later replies via
 * resolveCampaign:result: (which routes by exact id, so it is unaffected by overlap).
 *
 * Confirmed against the published header: the presenter signature is
 *   `present(params:info:resolution:)` -> `-presentParams:info:resolution:`,
 * with params projected as NSDictionary<NSString *, NSString *>.
 */
- (void)presentParams:(NSDictionary<NSString *, NSString *> *)params
                 info:(NSDictionary<NSString *, id> *)info
           resolution:(id<ASDKCampaignResolution>)resolution
{
  Amply *module = self.module;
  if (!module) {
    // Module gone (teardown race) — drop the token so the SDK's own abort machinery proceeds.
    RCTLogWarn(@"[AmplyReactNative] Gate[%@] present after module teardown; dropping", self.baseUrl);
    return;
  }

  NSString *mediationId = [[NSUUID UUID] UUIDString];
  [module parkPendingCompletion:resolution forMediationId:mediationId];
  // Record THIS gate's live presentation so -dismiss releases exactly this token on abandon. A
  // second present() on this same presenter overwrites it (concurrent same-pattern not supported;
  // latest wins) — the prior id still lives in the global table for its own JS reply.
  @synchronized (self) {
    self.activeMediationId = mediationId;
  }

  // `info` carries the action url under @"url"; surface it for JS-side baseUrl routing.
  NSString *url = [info[@"url"] isKindOfClass:[NSString class]] ? info[@"url"] : @"";

  RCTLogInfo(@"[AmplyReactNative] Gate[%@] dispatching present mediationId=%@ url=%@", self.baseUrl, mediationId, url);

  NSDictionary *payload = @{
    @"url": url,
    @"params": AmplyJSDictionaryFromNative(params),
    @"info": AmplyJSDictionaryFromNative(info),
    @"mediationId": mediationId,
    // The gate this belongs to, spelled as it was registered; JS routes by it.
    @"baseUrl": self.baseUrl ?: @""
  };

  [module emitGatePresent:payload];
}

/**
 * Tear down any UI this presenter put on screen WITHOUT producing a result. Called by the SDK
 * when THIS gate's caller coroutine is cancelled/times out and the resolution token is abandoned.
 *
 * Presentation lives entirely in JS here (no native gate UI), so there is nothing to tear down —
 * BUT the parked token MUST be released or the global pendingCompletions leaks on every
 * timeout/cancel. We take THIS presenter's current presentation's token (at-most-once via
 * -takePendingCompletionForMediationId:) and simply drop it: the SDK's own abort machinery owns
 * the outcome here, so we must NOT also resolve it. A subsequent JS resolveCampaign: for the same
 * id finds nothing and is a harmless no-op. Crucially, because the active id is per-presenter, an
 * overlapping different-pattern gate's presentation can never be the one we abandon here.
 */
- (void)dismiss
{
  NSString *activeId = nil;
  @synchronized (self) {
    activeId = self.activeMediationId;
    self.activeMediationId = nil;
  }
  if (!activeId) {
    RCTLogInfo(@"[AmplyReactNative] Gate[%@] dismiss() with no active presentation", self.baseUrl);
    return;
  }
  Amply *module = self.module;
  id<ASDKCampaignResolution> abandoned = [module takePendingCompletionForMediationId:activeId];
  RCTLogInfo(@"[AmplyReactNative] Gate[%@] dismiss() releasing mediationId=%@ (token %@)",
             self.baseUrl, activeId, abandoned ? @"dropped" : @"already settled");
}

@end

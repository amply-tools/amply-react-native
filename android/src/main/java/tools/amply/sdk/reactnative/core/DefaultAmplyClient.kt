package tools.amply.sdk.reactnative.core

import android.app.Activity
import android.app.Application
import android.os.Handler
import android.os.Looper
import tools.amply.sdk.reactnative.model.AmplyInitializationOptions
import tools.amply.sdk.reactnative.model.CampaignTouchPayload
import tools.amply.sdk.reactnative.model.DataSetType
import tools.amply.sdk.reactnative.model.DeepLinkPayload
import tools.amply.sdk.reactnative.model.EventEnvelope
import tools.amply.sdk.reactnative.model.CampaignPresentPayload
import tools.amply.sdk.reactnative.model.toNativeDataSetType
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import java.util.UUID
import java.lang.ref.WeakReference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import tools.amply.sdk.Amply
import tools.amply.sdk.actions.AbortPolicy
import tools.amply.sdk.actions.CampaignPresenter
import tools.amply.sdk.actions.CampaignResolution
import tools.amply.sdk.actions.CampaignResult
import tools.amply.sdk.actions.DeepLinkListener
import tools.amply.sdk.campaigns.CampaignTouch
import tools.amply.sdk.campaigns.CampaignTouchKind
import tools.amply.sdk.core.GateDecision as KmpGateDecision
import tools.amply.sdk.core.ProceedReason as KmpProceedReason
import tools.amply.sdk.config.AmplyConfig
import tools.amply.sdk.config.amplyConfig
import tools.amply.sdk.configs.AmplyConfigs
import tools.amply.sdk.configs.ConfigsListener
import tools.amply.sdk.core.AmplySDKInterface
import tools.amply.sdk.events.EventInterface
import tools.amply.sdk.events.SystemEventsListener
import tools.amply.sdk.core.ListenerToken
import tools.amply.sdk.session.ActivityState
import tools.amply.sdk.session.PlatformSessionTracker
import tools.amply.sdk.logging.LogEntry
import tools.amply.sdk.logging.LogListener

class DefaultAmplyClient(
  private val application: Application,
) : AmplyClient {

  private val mutex = Mutex()
  @Volatile private var amplyInstance: Amply? = null
  private val propertyLock = Any()
  private val pendingPropertyOps = mutableListOf<(Amply) -> Unit>()
  private val deepLinkRegistered = AtomicBoolean(false)
  private val systemEventsRegistered = AtomicBoolean(false)
  private val gatePresenterRegistered = AtomicBoolean(false)
  private val deepLinkSequence = AtomicLong(0L)
  private val campaignPresentSequence = AtomicLong(0L)
  // Global routing table: mediationId -> the resolution token awaiting a JS reply. Shared
  // across every registered gate because resolveCampaign(mediationId) routes by exact id —
  // that lookup is correct regardless of which gate minted the id.
  private val pendingCompletions = ConcurrentHashMap<String, OwnedResolution>()
  private val lastResumedActivity = AtomicReference<WeakReference<Activity>?>(null)
  private val sessionPrimed = AtomicBoolean(false)
  private val mainHandler = Handler(Looper.getMainLooper())

  // The tokens the SDK hands back at registration. These are the ONLY things that can withdraw
  // each seam. shutdown() used to withdraw NOTHING at all: the log and system-event slots
  // happened to be overwritten by the next initialize(), but the deeplink list is append-only, so
  // it grew by one dead listener per reload for the life of the process and every deeplink was
  // fanned out to all of them. Gates had no withdrawal in the SDK to call.
  private val logListenerToken = AtomicReference<ListenerToken?>(null)
  private val systemEventsToken = AtomicReference<ListenerToken?>(null)
  private val deepLinkToken = AtomicReference<ListenerToken?>(null)
  private val configsListenerToken = AtomicReference<ListenerToken?>(null)
  // Keyed by baseUrl: withdrawal names a URL, not a token, and at most one gate per URL may
  // be registered — the JS side evicts before it registers again.
  private val gateTokensByBaseUrl = java.util.concurrent.ConcurrentHashMap<String, ListenerToken>()

  private val _deepLinkEvents = MutableSharedFlow<DeepLinkPayload>(
    replay = 1,
    extraBufferCapacity = 16,
  )
  override val deepLinkEvents: SharedFlow<DeepLinkPayload> = _deepLinkEvents.asSharedFlow()
  private val _systemEvents = MutableSharedFlow<EventEnvelope>(
    replay = 32,
    extraBufferCapacity = 128,
  )
  override val systemEvents: SharedFlow<EventEnvelope> = _systemEvents.asSharedFlow()

  private val _logEvents = MutableSharedFlow<EventEnvelope>(
    replay = 64,
    extraBufferCapacity = 64,
  )
  override val logEvents: SharedFlow<EventEnvelope> = _logEvents.asSharedFlow()

  private val _campaignPresents = MutableSharedFlow<CampaignPresentPayload>(
    replay = 0,
    extraBufferCapacity = 16,
  )
  override val campaignPresents: SharedFlow<CampaignPresentPayload> = _campaignPresents.asSharedFlow()

  // Replayed so the changes between registration (inside initialize) and the module starting to
  // collect (right after it) are not lost: the cached copy is installed at start.
  private val _configsUpdates = MutableSharedFlow<List<String>>(
    replay = 16,
    extraBufferCapacity = 64,
  )
  override val configsUpdates: SharedFlow<List<String>> = _configsUpdates.asSharedFlow()

  override suspend fun initialize(options: AmplyInitializationOptions) {
    var createdInstance = false
    mutex.withLock {
      if (amplyInstance == null) {
        val config = buildConfig(options)
        android.util.Log.i(
          "AmplyReactNative",
          "Initializing Amply with appId=${options.appId} apiKeyPublic=${options.apiKeyPublic.takeIf { it.isNotEmpty() } ?: "<empty>"}"
        )

        // The LISTENER goes in before the LEVEL. Logger.setLevel emits a log entry
        // synchronously, so setting the level first hands that entry to whatever listener the
        // process had before — on a reload, the client of the host that is going away.
        val effectiveLogLevel = options.getEffectiveLogLevel()

        // Set up log listener to forward logs to JS
        logListenerToken.set(tools.amply.sdk.logging.Logger.setListener(object : LogListener {
          override fun onLog(entry: LogEntry) {
            val envelope = EventEnvelope(
              id = null,
              name = "DebugLog",
              type = "log",
              timestamp = entry.timestamp,
              properties = buildMap {
                put("level", entry.level.toString().lowercase())
                put("category", entry.category)
                put("message", entry.message)
                entry.details?.let { put("details", it) }
              }
            )
            _logEvents.tryEmit(envelope)
          }
        }))

        tools.amply.sdk.logging.Logger.setLevel(effectiveLogLevel.toString())
        android.util.Log.i("AmplyReactNative", "Pre-init log level set to: $effectiveLogLevel")

        val instance = withContext(Dispatchers.Default) {
          Amply(config, application)
        }

        ensureSystemEventsListener(instance)
        ensureConfigsListener(instance)

        // Drain buffered property operations under propertyLock
        synchronized(propertyLock) {
          amplyInstance = instance
          if (pendingPropertyOps.isNotEmpty()) {
            // Taken out of the list before running, and each op guarded: one throwing op used to
            // abort the drain after amplyInstance was already set, so the rest were never
            // replayed and initialize rejected while isInitialized() reported true.
            val ops = pendingPropertyOps.toList()
            pendingPropertyOps.clear()
            android.util.Log.i("AmplyReactNative", "Draining ${ops.size} buffered property operations")
            ops.forEach { op ->
              runCatching { op(instance) }
                .onFailure { android.util.Log.w("AmplyReactNative", "Buffered property operation failed", it) }
            }
          }
        }

        createdInstance = true
      }
    }
    if (createdInstance) {
      maybePrimeSessionTracker()
    }
  }

  override fun isInitialized(): Boolean = amplyInstance != null

  override fun configsOrNull(): AmplyConfigs? = amplyInstance?.configs

  override suspend fun track(name: String, properties: Map<String, Any?>?) {
    val instance = awaitInstance()
    withContext(Dispatchers.IO) {
      android.util.Log.d("AmplyReactNative", "Tracking event '$name'")
      instance.track(name, properties?.toNonNullMap() ?: emptyMap())
    }
  }

  override suspend fun forwardEvent(
    source: String,
    name: String,
    properties: Map<String, Any?>?,
    forwardArraysAsSets: Boolean,
  ) {
    val instance = awaitInstance()
    withContext(Dispatchers.IO) {
      android.util.Log.d("AmplyReactNative", "Forwarding event '$name' from '$source'")
      val nonNullProperties = properties?.toNonNullMap() ?: emptyMap()
      if (forwardArraysAsSets) {
        instance.trackForwarded(source, name, nonNullProperties, forwardArraysAsSets = true)
      } else {
        // Off stays the call it always was.
        instance.trackForwarded(source, name, nonNullProperties)
      }
    }
  }

  override suspend fun trackGated(
    name: String,
    properties: Map<String, Any?>?,
  ): GateDecision {
    // An initialize still running is waited for, briefly; none at all fails open immediately.
    val instance = withTimeoutOrNull(GATE_INIT_WAIT_MS) { instanceAfterInit() }
    if (instance == null) {
      // Fail open: not initialized yet -> proceed immediately (mirrors KMP row 1).
      android.util.Log.w(
        "AmplyReactNative",
        "trackGated('$name') before init; failing open"
      )
      return GateDecision.FAIL_OPEN
    }
    android.util.Log.d("AmplyReactNative", "trackGated('$name')")
    return try {
      // KMP: `suspend fun trackGated(event, props): GateDecision`. The bridge collapses
      // the raw decision into its own GateDecision; the CampaignResult never surfaces here.
      val decision = instance.trackGated(name, properties?.toNonNullMap() ?: emptyMap())
      decision.toBridgeDecision()
    } catch (cancellation: kotlinx.coroutines.CancellationException) {
      // Respect structured-concurrency cancellation, but the bridge contract is
      // "never throw" — a cancelled gate fails open.
      android.util.Log.w("AmplyReactNative", "trackGated('$name') cancelled; failing open")
      GateDecision.FAIL_OPEN
    } catch (throwable: Throwable) {
      android.util.Log.w("AmplyReactNative", "trackGated('$name') failed; failing open", throwable)
      GateDecision.FAIL_OPEN
    }
  }

  override fun registerGate(baseUrl: String, onAbort: String, timeoutMs: Long) {
    val instance = requireInstance()
    gatePresenterRegistered.set(true)
    val policy = when (onAbort) {
      "proceed" -> AbortPolicy.Proceed
      else -> AbortPolicy.Cancel
    }
    android.util.Log.i(
      "AmplyReactNative",
      "Registering gate baseUrl=$baseUrl onAbort=$onAbort timeoutMs=$timeoutMs"
    )
    // JS is the single capability registry and routes by baseUrl on its side; the
    // native gate carries the abort policy and timeout. Each registerGate registration
    // gets its OWN presenter instance owning its OWN "current presentation" slot, so a
    // dismiss() delivered to this gate's presenter can only abandon THIS gate's live
    // presentation — never one belonging to a different url-pattern's gate.
    // Defensive: JS evicts before registering again, but overwriting the map entry without
    // withdrawing would leak the previous token for the life of the process.
    unregisterGate(baseUrl)

    gateTokensByBaseUrl[baseUrl] =
      instance.registerGate(
        baseUrl = baseUrl,
        presenter = GatePresenter(baseUrl),
        onAbort = policy,
        timeoutMs = if (timeoutMs > 0L) timeoutMs else DEFAULT_GATE_TIMEOUT_MS,
      )
  }

  /**
   * Withdraws the gate registered for [baseUrl]. A no-op when none is registered, so JS can
   * call it without checking first.
   *
   * By URL rather than by token because the token never crosses the bridge. It has to exist
   * at all because a gate outliving its presenter is invisible: the next gated call on that
   * URL parks for the whole fail-open timeout with no crash and nothing in the log.
   */
  override fun unregisterGate(baseUrl: String) {
    val token = gateTokensByBaseUrl.remove(baseUrl) ?: return
    // The instance can already be gone if the bridge was torn down between register and
    // withdraw; dropping our own bookkeeping above is still correct in that case.
    amplyInstance?.unregisterGate(token)
    android.util.Log.i("AmplyReactNative", "Unregistered gate baseUrl=$baseUrl")
    if (gateTokensByBaseUrl.isEmpty()) {
      gatePresenterRegistered.set(false)
    }
  }

  override fun resolveCampaign(mediationId: String, result: String) {
    val owner = pendingCompletions[mediationId]
    if (owner == null) {
      // Late/duplicate/unknown reply — the SDK token is the source of truth and is
      // already settled (or never existed). Ignore.
      android.util.Log.i(
        "AmplyReactNative",
        "resolveCampaign for unknown/settled mediationId=$mediationId result=$result; ignored"
      )
      return
    }
    val mapped = result.toCampaignResult()
    android.util.Log.i(
      "AmplyReactNative",
      "resolveCampaign mediationId=$mediationId result=$result -> $mapped"
    )
    // settle() is at-most-once: a duplicate JS reply or a dismiss()/resolve() race is a no-op.
    owner.settle(mapped)
  }

  override suspend fun getRecentEvents(limit: Int): List<EventEnvelope> {
    val instance = awaitInstance()
    return withContext(Dispatchers.IO) {
      val events = instance.getRecentEvents(limit)
      android.util.Log.i(
        "AmplyReactNative",
        "Fetched ${events.size} recent events (limit=$limit)"
      )
      events.map { it.toEventEnvelope() }
    }
  }

  override suspend fun getLastCampaignTouch(withinMs: Long): CampaignTouchPayload? {
    // Not requireInstance(): "not initialised" is an answer here (null), as it is in the SDK.
    val instance = amplyInstance ?: return null
    return withContext(Dispatchers.IO) {
      instance.getLastCampaignTouch(withinMs)?.toPayload()
    }
  }

  override suspend fun getDeviceId(): String? {
    // Not requireInstance(): "not initialised" is an answer here (null), as it is in the SDK.
    val instance = amplyInstance ?: return null
    return withContext(Dispatchers.IO) { instance.getDeviceId() }
  }

  private fun CampaignTouch.toPayload(): CampaignTouchPayload = CampaignTouchPayload(
    campaignId = campaignId,
    campaignName = campaignName,
    // Exhaustive on purpose: a kind added to the SDK must fail this build, not reach JS as a
    // value the TS type does not admit.
    kind = when (kind) {
      CampaignTouchKind.SHOWN -> "shown"
      CampaignTouchKind.ENGAGED -> "engaged"
    },
    atMs = atMs,
  )

  override suspend fun getDataSetSnapshot(type: DataSetType): Map<String, Any?> {
    val instance = awaitInstance()
    val nativeType = type.toNativeDataSetType()
    return withContext(Dispatchers.IO) {
      val snapshot = instance.getDataSetSnapshot(nativeType)
      android.util.Log.i(
        "AmplyReactNative",
        "DataSetSnapshot(${type.javaClass.simpleName}) keys=${snapshot.keys}"
      )
      snapshot.toNullableValues()
    }
  }

  /**
   * Registers a listener for deep links triggered by Amply SDK campaigns.
   *
   * This listener allows app developers to:
   * 1. Know that a deep link originated from Amply SDK (vs. external sources like
   *    push notifications, browser links, or other SDKs)
   * 2. Access campaign metadata via the `info` map (campaign ID, variant, etc.)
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
   *                              startActivity(Intent.ACTION_VIEW) → Linking API
   *
   * Note: The listener is an observer, not a controller. The SDK will still open
   * the URL via system after emitting the event.
   */
  override fun registerDeepLinkListener() {
    val instance = requireInstance()
    if (!deepLinkRegistered.compareAndSet(false, true)) {
      return
    }
    android.util.Log.i("AmplyReactNative", "Registering deep link listener")

    deepLinkToken.set(instance.registerDeepLinkListener(object : DeepLinkListener {
      override fun onDeepLink(url: String, info: Map<String, Any>): Boolean {
        android.util.Log.i(
          "AmplyReactNative",
          "Received deep link from Amply url=$url infoKeys=${info.keys}"
        )
        val payload = DeepLinkPayload(
          sequenceId = deepLinkSequence.incrementAndGet(),
          url = url,
          info = info.mapValues { it.value },
          consumed = false
        )
        if (!_deepLinkEvents.tryEmit(payload)) {
          android.util.Log.w(
            "AmplyReactNative",
            "Dropping deep link event due to backpressure sequenceId=${payload.sequenceId}"
          )
        }
        return false
      }
    }))
  }

  override fun registerSystemEventListener() {
    val instance = requireInstance()
    android.util.Log.i(
      "AmplyReactNative",
      "registerSystemEventListener() called; alreadyRegistered=${systemEventsRegistered.get()}"
    )
    ensureSystemEventsListener(instance)
  }

  override fun setUserId(userId: String?) {
    // Buffered like the property calls below. It used to requireInstance(), and this runs from a
    // void TurboModule method, so the IllegalStateException never reached JS: calling setUserId
    // before a successful initialize (for example after initialize rejected over a missing key)
    // crashed the host app.
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.setUserId(userId)
        // No value: ids are often emails, and the Amplitude plugin calls this on every login.
        android.util.Log.d("AmplyReactNative", "User ID ${if (userId == null) "cleared" else "set"}")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering setUserId until init")
        pendingPropertyOps.add { it.setUserId(userId) }
      }
    }
  }

  override fun setAppLanguage(tag: String?) {
    // Buffered like setUserId. The JS layer already holds a pre-init call and folds it into the
    // config, so this only catches a call that reaches native before the instance exists anyway.
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.setAppLanguage(tag)
        android.util.Log.i("AmplyReactNative", "App language set to: ${tag ?: "<null>"}")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering setAppLanguage until init")
        pendingPropertyOps.add { it.setAppLanguage(tag) }
      }
    }
  }

  override fun handleUrl(url: String): Boolean {
    // Not buffered: a link is only meaningful to a live SDK, and the answer is needed right now.
    val instance = amplyInstance ?: return false
    return instance.handleUrl(url)
  }

  override fun setCustomProperty(key: String, value: Any) {
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.setCustomProperty(key, value)
        android.util.Log.i("AmplyReactNative", "Custom property set: $key")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering setCustomProperty until init: $key")
        pendingPropertyOps.add { it.setCustomProperty(key, value) }
      }
    }
  }

  override fun setCustomProperties(properties: Map<String, Any?>) {
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.setCustomProperties(properties.toNonNullMap())
        android.util.Log.i("AmplyReactNative", "Custom properties set: ${properties.keys}")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering setCustomProperties until init: ${properties.keys}")
        val snapshot = properties.toNonNullMap()
        pendingPropertyOps.add { it.setCustomProperties(snapshot) }
      }
    }
  }

  override fun addToCustomPropertySet(key: String, values: List<String>) {
    val snapshot = values.toList()
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.addToCustomPropertySet(key, snapshot)
        android.util.Log.i("AmplyReactNative", "Custom property set items added: $key")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering addToCustomPropertySet until init: $key")
        pendingPropertyOps.add { it.addToCustomPropertySet(key, snapshot) }
      }
    }
  }

  override fun removeFromCustomPropertySet(key: String, values: List<String>) {
    val snapshot = values.toList()
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.removeFromCustomPropertySet(key, snapshot)
        android.util.Log.i("AmplyReactNative", "Custom property set items removed: $key")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering removeFromCustomPropertySet until init: $key")
        pendingPropertyOps.add { it.removeFromCustomPropertySet(key, snapshot) }
      }
    }
  }

  override fun removeCustomProperty(key: String) {
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.removeCustomProperty(key)
        android.util.Log.i("AmplyReactNative", "Custom property removed: $key")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering removeCustomProperty until init: $key")
        pendingPropertyOps.add { it.removeCustomProperty(key) }
      }
    }
  }

  override fun clearCustomProperties() {
    synchronized(propertyLock) {
      val instance = amplyInstance
      if (instance != null) {
        instance.clearCustomProperties()
        android.util.Log.i("AmplyReactNative", "All custom properties cleared")
      } else {
        android.util.Log.i("AmplyReactNative", "Buffering clearCustomProperties until init")
        pendingPropertyOps.add { it.clearCustomProperties() }
      }
    }
  }

  override suspend fun getCustomProperty(key: String): Any? {
    val instance = awaitInstance()
    return withContext(Dispatchers.IO) {
      instance.getCustomProperty(key)
    }
  }

  override fun setLogLevel(level: tools.amply.sdk.reactnative.model.LogLevel) {
    val instance = amplyInstance ?: return
    instance.setLogLevel(level.toString())
    android.util.Log.i("AmplyReactNative", "Log level set to: $level")
  }

  override fun getLogLevel(): tools.amply.sdk.reactnative.model.LogLevel {
    val instance = amplyInstance ?: return tools.amply.sdk.reactnative.model.LogLevel.NONE
    val kmpLevel = instance.getLogLevel()
    return tools.amply.sdk.reactnative.model.LogLevel.fromString(kmpLevel.toString())
  }

  override fun onHostResume(activity: Activity?) {
    if (activity != null) {
      lastResumedActivity.set(WeakReference(activity))
    }
    maybePrimeSessionTracker()
  }

  override fun shutdown() {
    // Withdraw every seam FIRST, while the instance is still reachable.
    //
    // This used to withdraw nothing at all. The log and system-event slots happened to be
    // overwritten by the next initialize(), which hid the omission; the deeplink list is
    // append-only, so it grew by one dead listener per reload for the life of the process and
    // every deeplink was fanned out to all of them. Gates had no withdrawal in the SDK to call,
    // so a gate registered by a host that went away parked the next gated call on that URL for
    // the whole fail-open timeout.
    //
    // Ordered before `amplyInstance = null` because three of the four withdrawals go through it.
    val instance = amplyInstance
    logListenerToken.getAndSet(null)?.let { tools.amply.sdk.logging.Logger.clearListener(it) }
    if (instance != null) {
      systemEventsToken.getAndSet(null)?.let { instance.clearSystemEventsListener(it) }
      deepLinkToken.getAndSet(null)?.let { instance.removeDeepLinkListener(it) }
      configsListenerToken.getAndSet(null)?.let { instance.configs.removeListener(it) }
      gateTokensByBaseUrl.values.forEach { instance.unregisterGate(it) }
    }
    gateTokensByBaseUrl.clear()

    runBlocking {
      mutex.withLock {
        amplyInstance = null
      }
    }
    deepLinkRegistered.set(false)
    systemEventsRegistered.set(false)
    gatePresenterRegistered.set(false)
    android.util.Log.i("AmplyReactNative", "Amply client shutdown; deep link listener cleared")
    deepLinkSequence.set(0L)
    campaignPresentSequence.set(0L)
    sessionPrimed.set(false)
    lastResumedActivity.set(null)
    // Fail open any in-flight mediated actions so no continuation is left hanging. Each
    // OwnedResolution clears its owning presenter's current-id slot as it settles.
    val inFlight = pendingCompletions.values.toList()
    inFlight.forEach { owner ->
      try {
        owner.settle(CampaignResult.Unavailable)
      } catch (error: Throwable) {
        android.util.Log.w("AmplyReactNative", "Error settling gate presentation on shutdown: ${error.message}")
      }
    }
    _deepLinkEvents.resetReplayCache()
    _systemEvents.resetReplayCache()
    _configsUpdates.resetReplayCache()
  }

  /**
   * The instance, waiting for an `initialize` that is already running: it holds [mutex] until the
   * instance is published. JS commonly calls `initialize` and `track` back to back without
   * awaiting, and those first events used to be rejected. Null when nothing is initializing.
   */
  private suspend fun instanceAfterInit(): Amply? = amplyInstance ?: mutex.withLock { amplyInstance }

  private suspend fun awaitInstance(): Amply = instanceAfterInit() ?: requireInstance()

  private fun requireInstance(): Amply {
    return amplyInstance ?: throw IllegalStateException("Amply has not been initialized yet")
  }

  private fun buildConfig(options: AmplyInitializationOptions): AmplyConfig {
    val backend = options.effectiveBackendBaseUrl()
    return amplyConfig {
      api {
        appId = options.appId
        apiKeyPublic = options.apiKeyPublic
        options.apiKeySecret?.let { apiKeySecret = it }
      }
      // Applied rather than merely accepted. These were parsed out of the JS
      // config and then dropped on the floor, so an integrator who pointed the
      // app at a staging stack kept talking to production — no error, no log,
      // just their test traffic landing in real analytics.
      if (options.configBaseUrl != null || backend != null) {
        network {
          options.configBaseUrl?.let { configBaseUrl = it }
          backend?.let { backendBaseUrl = it }
        }
      }
      options.defaultConfig?.let { defaultConfig = it }
      // Same as setAppLanguage at init; the SDK applies it while building the instance.
      options.appLanguage?.let { appLanguage = it }
    }
  }

  private fun Map<String, Any?>.toNonNullMap(): Map<String, Any> =
    entries.mapNotNull { (key, value) -> value?.let { key to it } }.toMap()

  // Maps the JS-reported result string to the KMP enum. Strict semantics: anything
  // that isn't a deliberate user 'Dismissed' or an explicit 'Completed' fails open to
  // Unavailable (proceed) — never strand the continuation on a malformed value.
  private fun String.toCampaignResult(): CampaignResult =
    when (this) {
      "Completed" -> CampaignResult.Completed
      "Dismissed" -> CampaignResult.Dismissed
      "Unavailable" -> CampaignResult.Unavailable
      else -> {
        android.util.Log.w(
          "AmplyReactNative",
          "Unknown campaign result '$this'; treating as Unavailable (fail-open)"
        )
        CampaignResult.Unavailable
      }
    }

  // Collapses the KMP GateDecision into the bridge GateDecision. Verified against published
  // KMP 0.5.0-SNAPSHOT: `tools.amply.sdk.core.GateDecision = Proceed(reason: ProceedReason) |
  // Cancelled`, where `ProceedReason` is a TOP-LEVEL enum { Completed, FailOpen }.
  private fun KmpGateDecision.toBridgeDecision(): GateDecision =
    when (this) {
      is KmpGateDecision.Proceed ->
        when (reason) {
          KmpProceedReason.Completed -> GateDecision.COMPLETED
          KmpProceedReason.FailOpen -> GateDecision.FAIL_OPEN
        }
      is KmpGateDecision.Cancelled -> GateDecision.Cancelled
    }

  private fun Map<String, Any>.toNullableValues(): Map<String, Any?> =
    mapValues { it.value }

  private fun EventInterface.toEventEnvelope(): EventEnvelope =
    EventEnvelope(
      id = null,
      name = name,
      type = type.name.lowercase(),
      timestamp = timestamp,
      properties = properties.mapValues { it.value }
    )

  private fun ensureSystemEventsListener(instance: Amply) {
    if (!systemEventsRegistered.compareAndSet(false, true)) {
      android.util.Log.i(
        "AmplyReactNative",
        "System events listener already registered; skipping setSystemEventsListener"
      )
      return
    }
    systemEventsToken.set(instance.setSystemEventsListener(object : SystemEventsListener {
      override fun onEvent(event: EventInterface) {
        android.util.Log.i(
          "AmplyReactNative",
          "System event ${event.name} ts=${event.timestamp} props=${event.properties.keys}"
        )
        val envelope = event.toEventEnvelope()
        if (!_systemEvents.tryEmit(envelope)) {
          android.util.Log.w(
            "AmplyReactNative",
            "Dropping system event due to backpressure name=${event.name}"
          )
        }
      }
    }))
  }

  private fun ensureConfigsListener(instance: Amply) {
    if (configsListenerToken.get() != null) {
      return
    }
    configsListenerToken.set(instance.configs.addListener(object : ConfigsListener {
      override fun onConfigsUpdated(keys: List<String>) {
        if (!_configsUpdates.tryEmit(keys.toList())) {
          android.util.Log.w("AmplyReactNative", "Dropping configs update due to backpressure keys=$keys")
        }
      }
    }))
  }

  private fun maybePrimeSessionTracker() {
    if (sessionPrimed.get()) {
      return
    }
    val instance = amplyInstance ?: return
    val activity = lastResumedActivity.get()?.get() ?: return
    if (Looper.myLooper() != Looper.getMainLooper()) {
      mainHandler.post { maybePrimeSessionTracker() }
      return
    }

    try {
      val coreField = Amply::class.java.getDeclaredField("amplyCore").apply {
        isAccessible = true
      }
      val core = coreField.get(instance) as? AmplySDKInterface ?: return
      val sessionManager = core.getSessionManager()
      val trackerField = sessionManager.javaClass.getDeclaredField("sessionTracker").apply {
        isAccessible = true
      }
      val sessionTracker = trackerField.get(sessionManager)
      if (sessionTracker is PlatformSessionTracker && !missedStart(sessionTracker)) {
        sessionPrimed.set(true)
        return
      }
      if (sessionTracker is Application.ActivityLifecycleCallbacks) {
        sessionTracker.onActivityCreated(activity, null)
        sessionTracker.onActivityStarted(activity)
        sessionTracker.onActivityResumed(activity)
        sessionPrimed.set(true)
        android.util.Log.i(
          "AmplyReactNative",
          "Primed Amply session tracker with activity=${activity::class.java.simpleName}"
        )
      }
    } catch (error: Throwable) {
      android.util.Log.w(
        "AmplyReactNative",
        "Unable to prime Amply session tracker: ${error.message}"
      )
    }
  }

  /**
   * Whether [tracker] is unaware of the activity on screen, which is the only case to prime it.
   *
   * The tracker lives as long as the process, this client only as long as the JS runtime. After a
   * reload the tracker has already counted the activity; feeding it the same start again left the
   * count at one for good, so leaving the app never ended the session. An activity it last saw
   * stopped is in the background: its next start reaches the tracker by itself.
   */
  private fun missedStart(tracker: PlatformSessionTracker): Boolean {
    val last = tracker.asActivityObservable().value ?: return true
    if (last.first == ActivityState.STOPPED || last.first == ActivityState.DESTROYED) return false
    val started = PlatformSessionTracker::class.java.getDeclaredField("startedActivitiesCount").apply {
      isAccessible = true
    }
    return started.getInt(tracker) == 0
  }

  /**
   * One KMP [CampaignPresenter] per [registerGate] registration (per url-pattern).
   *
   * Concurrency model: KMP presents at most one gate per url-pattern at a time (the gate is
   * modal — you cannot show two rewarded ads, or two presentations of the same pattern, at
   * once). KMP's [dismiss] is parameterless and is dispatched to the SPECIFIC presenter
   * instance registered for that pattern. So the "which presentation does my dismiss() target"
   * state must live PER-PRESENTER, here in [currentMediationId] — NOT in one global slot on the
   * client. With one global slot, an overlap of two different-pattern gates (A present, B
   * present, A dismiss) routes A's dismiss to B's token. Per-instance state makes A's dismiss
   * abandon only A's own live presentation.
   *
   * Concurrent presentations of the SAME url-pattern are not supported: a second present() on
   * this instance overwrites [currentMediationId], so a later dismiss() targets the latest. That
   * is acceptable and intended given the modal contract above. [pendingCompletions] stays global
   * (lookup by exact id is always correct), so a JS resolveCampaign for the overwritten id still
   * settles its own token directly.
   */
  private inner class GatePresenter(private val baseUrl: String) : CampaignPresenter {
    // The mediationId this presenter most recently present()ed and has not yet resolved/abandoned.
    // dismiss() targets exactly this id, so it can only ever release THIS gate's live presentation.
    private val currentMediationId = AtomicReference<String?>(null)

    override fun dismiss() {
      // The SDK calls dismiss() when this gate's caller coroutine is cancelled/times out and the
      // resolution token is abandoned. Presentation UI lives in JS (nothing native to tear down),
      // but the parked token MUST be released so pendingCompletions does not leak. Abandon exactly
      // THIS presenter's current presentation; the owner's at-most-once guard means a later JS
      // reply (resolveCampaign) becomes a harmless no-op.
      val id = currentMediationId.get()
      if (id == null) {
        android.util.Log.i("AmplyReactNative", "Gate[$baseUrl] dismiss() with no active presentation")
        return
      }
      val owner = pendingCompletions[id]
      android.util.Log.i("AmplyReactNative", "Gate[$baseUrl] dismiss() releasing mediationId=$id")
      owner?.abandon()
    }

    override fun present(
      params: Map<String, String>,
      info: Map<String, Any>,
      resolution: CampaignResolution,
    ) {
      val mediationId = UUID.randomUUID().toString()
      val owner = OwnedResolution(mediationId, resolution, this)
      pendingCompletions[mediationId] = owner
      currentMediationId.set(mediationId)
      val url = (info["url"] as? String).orEmpty()
      android.util.Log.i(
        "AmplyReactNative",
        "Gate[$baseUrl] dispatching present mediationId=$mediationId url=$url infoKeys=${info.keys}"
      )
      val payload = CampaignPresentPayload(
        sequenceId = campaignPresentSequence.incrementAndGet(),
        mediationId = mediationId,
        baseUrl = baseUrl,
        url = url,
        params = params.mapValues { it.value },
        info = info.mapValues { it.value },
      )
      if (!_campaignPresents.tryEmit(payload)) {
        // Backpressure / no collector: fail open by reporting Unavailable so the
        // gate still proceeds rather than hanging until timeout.
        android.util.Log.w(
          "AmplyReactNative",
          "Gate[$baseUrl] dropping present mediationId=$mediationId; reporting Unavailable (fail-open)"
        )
        owner.settle(CampaignResult.Unavailable)
      }
    }

    /** Clears the current-presentation slot iff it still points at [mediationId]. */
    fun clearIfCurrent(mediationId: String) {
      currentMediationId.compareAndSet(mediationId, null)
    }
  }

  /**
   * Owns one [CampaignResolution] token for the lifetime of a single gate presentation.
   *
   * Knows its own [mediationId] so it can remove itself from [pendingCompletions] no matter
   * which path settles it — a JS reply ([resolveCampaign]), the SDK abandoning the presentation
   * ([CampaignPresenter.dismiss]), a backpressure fail-open, or [shutdown]. The [done] guard makes
   * resolve and abandon mutually-exclusive and at-most-once: whichever fires first wins, the rest
   * are no-ops. This is what prevents the pending-resolution leak on timeout/cancel/dismiss.
   *
   * Holds a reference to its owning [GatePresenter] so settling also clears that presenter's
   * current-presentation slot (per-presenter, not global — see [GatePresenter]).
   */
  private inner class OwnedResolution(
    val mediationId: String,
    private val resolution: CampaignResolution,
    private val owner: GatePresenter,
  ) {
    private val done = AtomicBoolean(false)

    /** Resolve the underlying token exactly once and stop tracking this presentation. */
    fun settle(result: CampaignResult) {
      if (!done.compareAndSet(false, true)) return
      cleanup()
      resolution.resolve(result)
    }

    /**
     * The SDK abandoned the presentation (dismiss): drop the parked token without resolving.
     * The SDK's own timeout/cancel machinery owns the abort outcome here, so we must NOT also
     * resolve — we only release our reference so the map cannot leak.
     */
    fun abandon() {
      if (!done.compareAndSet(false, true)) return
      cleanup()
    }

    private fun cleanup() {
      pendingCompletions.remove(mediationId, this)
      owner.clearIfCurrent(mediationId)
    }
  }

  private companion object {
    // Fallback when JS passes timeoutMs = 0 (i.e. "use a sensible default").
    const val DEFAULT_GATE_TIMEOUT_MS = 30_000L

    /** How long a gated call waits for an `initialize` in progress before it fails open. */
    const val GATE_INIT_WAIT_MS = 2_000L
  }
}

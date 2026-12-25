package tools.amply.sdk.reactnative

import android.app.Application
import tools.amply.sdk.reactnative.core.AmplyClient
import tools.amply.sdk.reactnative.core.DefaultAmplyClient
import tools.amply.sdk.reactnative.core.GateDecision
import tools.amply.sdk.reactnative.model.AmplyInitializationOptions
import tools.amply.sdk.reactnative.model.CampaignTouchPayload
import tools.amply.sdk.reactnative.model.DataSetType
import tools.amply.sdk.reactnative.model.DataSetType.EventParam
import tools.amply.sdk.reactnative.model.DataSetType.Events
import tools.amply.sdk.reactnative.model.DataSetType.TriggeredEvent
import tools.amply.sdk.reactnative.model.EventEnvelope
import tools.amply.sdk.reactnative.model.LogLevel
import tools.amply.sdk.reactnative.NativeAmplyModuleSpec
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Dynamic
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import com.facebook.soloader.SoLoader

class AmplyModule(reactContext: ReactApplicationContext) :
  NativeAmplyModuleSpec(reactContext), LifecycleEventListener {

  private val client: AmplyClient =
    DefaultAmplyClient(reactApplicationContext.applicationContext as Application)
  private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  private var deepLinkJob: Job? = null
  private var lastEmittedDeepLinkId: Long? = null
  private var lifecycleRegistered = false
  private var systemEventsJob: Job? = null
  private var logEventsJob: Job? = null
  private var campaignPresenterJob: Job? = null
  private var configsUpdatesJob: Job? = null

  override fun getName(): String = NAME

  override fun initialize() {
    super.initialize()
    if (!lifecycleRegistered) {
      reactApplicationContext.addLifecycleEventListener(this)
      lifecycleRegistered = true
    }
    client.onHostResume(reactApplicationContext.currentActivity)
  }

  // ---- methods, объявленные в NativeAmplyModuleSpec, реализация твоя ----

  override fun initialize(config: ReadableMap, promise: Promise) {
    scope.launch {
      try {
        val options = config.toInitializationOptions()

        client.initialize(options)
        ensureSystemEventCollection()
        ensureLogEventCollection()
        ensureConfigsUpdatesCollection()

        promise.resolve(null)
      } catch (throwable: Throwable) {
        promise.reject(INIT_ERROR, throwable)
      }
    }
  }

  override fun isInitialized(): Boolean = client.isInitialized()

  override fun track(payload: ReadableMap, promise: Promise) {
    val name = payload.getString("name")
    if (name.isNullOrBlank()) {
      promise.reject(ARGUMENT_ERROR, "Event 'name' is required")
      return
    }

    val properties = payload.getMap("properties")?.toHashMap()

    scope.launch {
      try {
        client.track(name, properties)
        promise.resolve(null)
      } catch (throwable: Throwable) {
        promise.reject(TRACK_ERROR, throwable)
      }
    }
  }

  override fun forwardEvent(payload: ReadableMap, promise: Promise) {
    val source = payload.getString("source")
    if (source.isNullOrBlank()) {
      promise.reject(ARGUMENT_ERROR, "Event 'source' is required")
      return
    }
    val name = payload.getString("name")
    if (name.isNullOrBlank()) {
      promise.reject(ARGUMENT_ERROR, "Event 'name' is required")
      return
    }

    val properties = payload.getMap("properties")?.toHashMap()
    // Absent, null and non-boolean are off: only a payload that says `true` asks for sets.
    val forwardArraysAsSets = payload.hasKey(FORWARD_ARRAYS_AS_SETS_KEY) &&
      payload.getType(FORWARD_ARRAYS_AS_SETS_KEY) == ReadableType.Boolean &&
      payload.getBoolean(FORWARD_ARRAYS_AS_SETS_KEY)

    scope.launch {
      try {
        client.forwardEvent(source, name, properties, forwardArraysAsSets)
        promise.resolve(null)
      } catch (throwable: Throwable) {
        promise.reject(TRACK_ERROR, throwable)
      }
    }
  }

  override fun trackGated(event: String, properties: ReadableMap, promise: Promise) {
    if (event.isBlank()) {
      // The JS contract is "trackGated never rejects" — fail open instead.
      android.util.Log.w(TAG, "trackGated with blank event; failing open")
      promise.resolve(GateDecision.FAIL_OPEN.toWritableMap())
      return
    }
    val props = properties.toHashMap()
    scope.launch {
      // client.trackGated never throws (it collapses every error path to FAIL_OPEN),
      // but guard defensively so the promise can never reject.
      val decision = try {
        client.trackGated(event, props)
      } catch (throwable: Throwable) {
        android.util.Log.w(TAG, "trackGated failed; failing open", throwable)
        GateDecision.FAIL_OPEN
      }
      promise.resolve(decision.toWritableMap())
    }
  }

  override fun resolveCampaign(mediationId: String, result: String) {
    client.resolveCampaign(mediationId, result)
  }

  override fun registerGate(baseUrl: String, onAbort: String, timeoutMs: Double) {
    if (campaignPresenterJob == null) {
      campaignPresenterJob = scope.launch {
        client.campaignPresents.collect { payload ->
          android.util.Log.i(
            TAG,
            "Emitting gate present to JS mediationId=${payload.mediationId} url=${payload.url}"
          )
          emitCampaignPresent(payload.mediationId, payload.baseUrl, payload.url, payload.params, payload.info)
        }
      }
      android.util.Log.i(TAG, "Started gate present collection job")
    }
    client.registerGate(baseUrl, onAbort, timeoutMs.toLong())
  }

  override fun unregisterGate(baseUrl: String) {
    // The present-collection job stays: it is per-module, not per-gate, and a later
    // registerGate on any URL would need it again.
    client.unregisterGate(baseUrl)
  }

  override fun getRecentEvents(limit: Double, promise: Promise) {
    scope.launch {
      try {
        val events = client.getRecentEvents(limit.toInt())
        promise.resolve(events.toWritableArray())
      } catch (throwable: Throwable) {
        promise.reject(EVENTS_ERROR, throwable)
      }
    }
  }

  override fun getLastCampaignTouch(withinMs: Double, promise: Promise) {
    scope.launch {
      try {
        promise.resolve(client.getLastCampaignTouch(withinMs.toLong())?.toWritableMap())
      } catch (throwable: Throwable) {
        promise.reject(CAMPAIGN_TOUCH_ERROR, throwable)
      }
    }
  }

  override fun getDeviceId(promise: Promise) {
    scope.launch {
      try {
        promise.resolve(client.getDeviceId())
      } catch (throwable: Throwable) {
        // JS maps this rejection to null. A cancellation is rejected too, never resolved as a value.
        promise.reject(DEVICE_ID_ERROR, throwable)
      }
    }
  }

  override fun getDataSetSnapshot(type: ReadableMap, promise: Promise) {
    val datasetType = try {
      type.toDataSetType()
    } catch (error: IllegalArgumentException) {
      promise.reject(ARGUMENT_ERROR, error)
      return
    }

    scope.launch {
      try {
        val snapshot = client.getDataSetSnapshot(datasetType)
        promise.resolve(snapshot.toWritableMap())
      } catch (throwable: Throwable) {
        promise.reject(DATASET_ERROR, throwable)
      }
    }
  }

  override fun registerDeepLinkListener() {
    if (deepLinkJob == null) {
      deepLinkJob = scope.launch {
        client.deepLinkEvents.collectLatest { payload ->
          if (payload.sequenceId == lastEmittedDeepLinkId) {
            return@collectLatest
          }
          lastEmittedDeepLinkId = payload.sequenceId
          android.util.Log.i(
            TAG,
            "Emitting deep link to JS sequenceId=${payload.sequenceId} url=${payload.url}"
          )
          emitDeepLink(payload.url, payload.info, payload.consumed)
        }
      }
      android.util.Log.i(TAG, "Started deep link collection job")
    }
    client.registerDeepLinkListener()
  }

  override fun setUserId(userId: String?) {
    client.setUserId(userId)
  }

  override fun setAppLanguage(tag: String?) {
    client.setAppLanguage(tag)
  }

  override fun handleUrl(url: String): Boolean = client.handleUrl(url)

  override fun setLogLevel(level: String) {
    val newLevel = LogLevel.fromString(level)
    client.setLogLevel(newLevel)
  }

  override fun getLogLevel(): String {
    return client.getLogLevel().toString()
  }

  override fun setCustomProperties(properties: ReadableMap) {
    val props = properties.toHashMap()
    client.setCustomProperties(props)
  }

  override fun getCustomProperty(key: String, promise: Promise) {
    scope.launch {
      try {
        val value = client.getCustomProperty(key)
        val result = Arguments.createMap()
        if (value != null) {
          result.putDynamic("value", value)
        }
        promise.resolve(result)
      } catch (throwable: Throwable) {
        promise.reject(CUSTOM_PROP_ERROR, throwable)
      }
    }
  }

  override fun addToCustomPropertySet(key: String, values: ReadableArray) {
    val items = values.toStringItems()
    if (items == null) {
      android.util.Log.w(TAG, "addToCustomPropertySet('$key') ignored: values must be a list of strings")
      return
    }
    client.addToCustomPropertySet(key, items)
  }

  override fun removeFromCustomPropertySet(key: String, values: ReadableArray) {
    val items = values.toStringItems()
    if (items == null) {
      android.util.Log.w(TAG, "removeFromCustomPropertySet('$key') ignored: values must be a list of strings")
      return
    }
    client.removeFromCustomPropertySet(key, items)
  }

  override fun removeCustomProperty(key: String) {
    client.removeCustomProperty(key)
  }

  override fun clearCustomProperties() {
    client.clearCustomProperties()
  }

  // ---- configs: synchronous reads; "absent" (empty map, false, the default) before init ----

  // A value travels as {value}: a sync method cannot return an arbitrary JSON value. Absent is {}.
  // JSON null and absent both read as null in JS, so one read of the snapshot is enough.
  override fun configsGet(path: String): WritableMap = Arguments.createMap().also { map ->
    client.configsOrNull()?.get(path)?.let { map.putDynamic("value", it) }
  }

  override fun configsHas(path: String): Boolean = client.configsOrNull()?.has(path) ?: false

  override fun configsGetString(path: String, defaultValue: String): String =
    client.configsOrNull()?.getString(path, defaultValue) ?: defaultValue

  override fun configsGetNumber(path: String, defaultValue: Double): Double =
    client.configsOrNull()?.getNumber(path, defaultValue) ?: defaultValue

  override fun configsGetBool(path: String, defaultValue: Boolean): Boolean =
    client.configsOrNull()?.getBool(path, defaultValue) ?: defaultValue

  override fun configsKeys(): WritableArray = Arguments.createArray().also { array ->
    client.configsOrNull()?.keys()?.forEach { array.pushString(it) }
  }

  override fun configsRevision(key: String): WritableMap = Arguments.createMap().also { map ->
    client.configsOrNull()?.revision(key)?.let { map.putInt("value", it) }
  }

  override fun configsIsPreview(key: String): Boolean = client.configsOrNull()?.isPreview(key) ?: false

  override fun configsDefaultsRevision(): WritableMap = Arguments.createMap().also { map ->
    // A Double crosses the bridge exactly for any revision below 2^53.
    client.configsOrNull()?.defaultsRevision?.let { map.putDouble("value", it.toDouble()) }
  }

  override fun addListener(eventName: String) {
    // Required by RN EventEmitter contracts. The native TurboModule infrastructure
    // handles the actual listener bookkeeping through the C++ event emitter.
    // This method is called by the TurboModule infrastructure but we don't need
    // to do anything here as event emission is managed at the C++ level.
    android.util.Log.d(TAG, "addListener called for event: $eventName")
  }

  override fun removeListeners(count: Double) {
    // Required by RN EventEmitter contracts. The native TurboModule infrastructure
    // handles removing listeners through the C++ event emitter.
    // This is called when JavaScript explicitly removes listeners.
    android.util.Log.d(TAG, "removeListeners called with count: $count")
  }

  // ---- lifecycle / cleanup ----

  override fun invalidate() {
    super.invalidate()
    if (lifecycleRegistered) {
      reactApplicationContext.removeLifecycleEventListener(this)
      lifecycleRegistered = false
    }
    scope.cancel()
    deepLinkJob = null
    systemEventsJob?.cancel()
    systemEventsJob = null
    logEventsJob?.cancel()
    logEventsJob = null
    campaignPresenterJob?.cancel()
    campaignPresenterJob = null
    configsUpdatesJob?.cancel()
    configsUpdatesJob = null
    lastEmittedDeepLinkId = null
    client.shutdown()
  }

  private fun emitDeepLink(url: String, info: Map<String, Any?>, consumed: Boolean) {
    val map = Arguments.createMap().apply {
      putString("url", url)
      putMap("info", info.toWritableMap())
      putBoolean("consumed", consumed)
    }
    // метод emitOnDeepLink приходит из NativeAmplyModuleSpec (codegen)
    android.util.Log.d(TAG, "emitDeepLink called: url=$url, consumed=$consumed")
    emitOnDeepLink(map)
    android.util.Log.d(TAG, "emitOnDeepLink completed")
  }

  private fun emitCampaignPresent(
    mediationId: String,
    baseUrl: String,
    url: String,
    params: Map<String, Any?>,
    info: Map<String, Any?>,
  ) {
    val map = Arguments.createMap().apply {
      putString("url", url)
      putMap("params", params.toWritableMap())
      putMap("info", info.toWritableMap())
      putString("mediationId", mediationId)
      putString("baseUrl", baseUrl)
    }
    // emitOnCampaignPresent comes from NativeAmplyModuleSpec (codegen).
    emitOnCampaignPresent(map)
  }

  // Renders the bridge GateDecision into the JS-facing map:
  //   { outcome: "proceed", reason: "completed" | "failOpen" } | { outcome: "cancelled" }
  private fun GateDecision.toWritableMap(): WritableMap = Arguments.createMap().apply {
    when (this@toWritableMap) {
      is GateDecision.Proceed -> {
        putString("outcome", "proceed")
        putString("reason", reason.wire)
      }
      GateDecision.Cancelled -> putString("outcome", "cancelled")
    }
  }

  private fun emitSystemEvent(event: EventEnvelope) {
    emitOnSystemEvent(event.toWritableMap())
  }

  private fun ensureSystemEventCollection() {
    if (systemEventsJob == null) {
      systemEventsJob = scope.launch {
        client.systemEvents.collectLatest { event ->
          emitSystemEvent(event)
        }
      }
      client.registerSystemEventListener()
    }
  }

  private fun ensureConfigsUpdatesCollection() {
    if (configsUpdatesJob == null) {
      configsUpdatesJob = scope.launch {
        client.configsUpdates.collect { keys ->
          val payload = Arguments.createMap().apply {
            putArray("keys", Arguments.createArray().also { array -> keys.forEach { array.pushString(it) } })
          }
          // emitOnConfigsUpdated comes from NativeAmplyModuleSpec (codegen).
          emitOnConfigsUpdated(payload)
        }
      }
    }
  }

  private fun ensureLogEventCollection() {
    if (logEventsJob == null) {
      logEventsJob = scope.launch {
        client.logEvents.collect { event ->
          emitOnSystemEvent(event.toWritableMap())
        }
      }
    }
  }

  // ---- твои helper-методы без изменений ----

  private fun ReadableMap.requiredString(key: String): String {
    val value = if (hasKey(key)) getString(key) else null
    if (value.isNullOrBlank()) throw IllegalArgumentException("'$key' is required")
    return value
  }

  private fun ReadableMap.toInitializationOptions(): AmplyInitializationOptions {
    // All three keys are required, blank included: a blank secret used to pass straight through
    // and sign every request with an empty key, which the backend refuses — a silent failure
    // instead of this rejection.
    val appId = requiredString("appId")
    val apiKeyPublic = requiredString("apiKeyPublic")
    val apiKeySecret = requiredString("apiKeySecret")

    val configBaseUrl = if (hasKey("configBaseUrl")) getString("configBaseUrl") else null
    val backendBaseUrl = if (hasKey("backendBaseUrl")) getString("backendBaseUrl") else null
    val endpoint = if (hasKey("endpoint")) getString("endpoint") else null
    val defaultConfig = if (hasKey("defaultConfig")) getString("defaultConfig") else null
    // `null` means "not set", the same as leaving the option out: getBoolean throws on it.
    val debug = if (hasKey("debug") && !isNull("debug")) getBoolean("debug") else null
    val logLevel = if (hasKey("logLevel") && !isNull("logLevel")) LogLevel.fromString(getString("logLevel")) else null
    // Blank names no language: left out rather than handed to the SDK to be warned about.
    val appLanguage = (if (hasKey("appLanguage")) getString("appLanguage") else null)
      ?.takeIf { it.isNotBlank() }

    return AmplyInitializationOptions(
      appId = appId,
      apiKeyPublic = apiKeyPublic,
      apiKeySecret = apiKeySecret,
      configBaseUrl = configBaseUrl,
      backendBaseUrl = backendBaseUrl,
      endpoint = endpoint,
      defaultConfig = defaultConfig,
      debug = debug,
      logLevel = logLevel,
      appLanguage = appLanguage,
    )
  }

  private fun ReadableMap.toDataSetType(): DataSetType {
    val kind = getString("kind") ?: throw IllegalArgumentException("DataSetType.kind is required")
    return when (kind) {
      "@device" -> DataSetType.Device
      "@user" -> DataSetType.User
      "@custom" -> DataSetType.Custom
      "@session" -> DataSetType.Session
      "@triggeredEvent" -> {
        val data = getMap("data") ?: throw IllegalArgumentException("TriggeredEvent data is required")
        val countStrategy = TriggeredEvent.CountStrategy.fromWireName(data.getString("countStrategy"))
          ?: throw IllegalArgumentException("TriggeredEvent.countStrategy is required")
        val params = data.getArray("params")?.toEventParams().orEmpty()
        val eventName = if (data.hasKey("eventName")) data.getString("eventName") else null
        DataSetType.TriggeredEvent(countStrategy, params, eventName)
      }
      "@events" -> {
        val data = getArray("data") ?: throw IllegalArgumentException("Events data list is required")
        DataSetType.Events(data.toEvents())
      }
      else -> throw IllegalArgumentException("Unsupported DataSetType kind: $kind")
    }
  }

  private fun ReadableArray.toEventParams(): List<EventParam> = buildList {
    for (index in 0 until size()) {
      val map = getMap(index) ?: continue
      val name = map.getString("name") ?: continue
      val value = if (map.hasKey("value")) map.getDynamic("value")?.toAny() else null
      add(EventParam(name, value))
    }
  }

  private fun ReadableArray.toEvents(): List<Events.Event> = buildList {
    for (index in 0 until size()) {
      val map = getMap(index) ?: continue
      val name = map.getString("name") ?: continue
      val type = Events.EventType.fromWireName(map.getString("type")) ?: Events.EventType.CUSTOM
      val params = map.getArray("params")?.toEventParams().orEmpty()
      add(Events.Event(name, type, params))
    }
  }

  private fun EventEnvelope.toWritableMap(): WritableMap =
    Arguments.createMap().apply {
      id?.let { putString("id", it) }
      putString("name", name)
      putString("type", type)
      putDouble("timestamp", timestamp.toDouble())
      putMap("properties", properties.toWritableMap())
    }

  private fun CampaignTouchPayload.toWritableMap(): WritableMap =
    Arguments.createMap().apply {
      putString("campaignId", campaignId)
      putString("campaignName", campaignName)
      putString("kind", kind)
      putDouble("atMs", atMs.toDouble())
    }

  private fun List<EventEnvelope>.toWritableArray(): WritableArray {
    val array = Arguments.createArray()
    forEach { event ->
      array.pushMap(event.toWritableMap())
    }
    return array
  }

  private fun Map<String, Any?>.toWritableMap(): WritableMap = Arguments.createMap().also { map ->
    forEach { (key, value) -> map.putDynamic(key, value) }
  }

  private fun List<*>.toWritableDynamicArray(): WritableArray = Arguments.createArray().also { array ->
    forEach { array.pushDynamic(it) }
  }

  private fun WritableMap.putDynamic(key: String, value: Any?) {
    when (value) {
      null -> putNull(key)
      is Boolean -> putBoolean(key, value)
      is Number -> putDouble(key, value.toDouble())
      is String -> putString(key, value)
      is Map<*, *> -> putMap(key, (value as? Map<String, Any?>)?.toWritableMap())
      is List<*> -> putArray(key, value.toWritableDynamicArray())
      else -> putString(key, value.toString())
    }
  }

  private fun WritableArray.pushDynamic(value: Any?) {
    when (value) {
      null -> pushNull()
      is Boolean -> pushBoolean(value)
      is Number -> pushDouble(value.toDouble())
      is String -> pushString(value)
      is Map<*, *> -> pushMap((value as? Map<String, Any?>)?.toWritableMap())
      is List<*> -> pushArray(value.toWritableDynamicArray())
      else -> pushString(value.toString())
    }
  }

  private fun Dynamic.toAny(): Any? =
    when (type) {
      ReadableType.Null -> null
      ReadableType.Boolean -> asBoolean()
      ReadableType.Number -> asDouble().toNormalizedNumber()
      ReadableType.String -> asString()
      ReadableType.Map -> asMap()?.toHashMap()
      ReadableType.Array -> asArray()?.toNativeList()
      else -> null
    }

  private fun ReadableArray.toNativeList(): List<Any?> = buildList {
    for (index in 0 until size()) {
      add(
        when (getType(index)) {
          ReadableType.Null -> null
          ReadableType.Boolean -> getBoolean(index)
          ReadableType.Number -> getDouble(index).toNormalizedNumber()
          ReadableType.String -> getString(index)
          ReadableType.Map -> getMap(index)?.toHashMap()
          ReadableType.Array -> getArray(index)?.toNativeList()
          else -> null
        }
      )
    }
  }

  /** The items as strings, or null when any of them is not a string (the whole call is refused). */
  private fun ReadableArray.toStringItems(): List<String>? {
    val items = ArrayList<String>(size())
    for (index in 0 until size()) {
      if (getType(index) != ReadableType.String) return null
      items.add(getString(index) ?: return null)
    }
    return items
  }

  private fun Double.toNormalizedNumber(): Number {
    val longValue = toLong()
    return if (this == longValue.toDouble()) {
      if (longValue in Int.MIN_VALUE..Int.MAX_VALUE) longValue.toInt() else longValue
    } else {
      this
    }
  }

  // ---- LifecycleEventListener ----

  override fun onHostResume() {
    client.onHostResume(reactApplicationContext.currentActivity)
  }

  override fun onHostPause() {
    // No-op; Amply session tracker responds to primed lifecycle callbacks.
  }

  override fun onHostDestroy() {
    // No-op.
  }

  companion object {
    init {
      SoLoader.loadLibrary("AmplyReactNative")
    }

    // ВАЖНО: это имя должно совпадать с тем, что запрашивает JS через TurboModuleRegistry.get(...)
    const val NAME = "Amply"
    private const val TAG = "AmplyReactNative"

    private const val INIT_ERROR = "AMP_INIT_FAILED"
    private const val ARGUMENT_ERROR = "AMP_INVALID_ARGUMENT"
    private const val TRACK_ERROR = "AMP_TRACK_FAILED"
    private const val EVENTS_ERROR = "AMP_EVENTS_FAILED"
    private const val CAMPAIGN_TOUCH_ERROR = "AMP_CAMPAIGN_TOUCH_FAILED"
    private const val DEVICE_ID_ERROR = "AMP_DEVICE_ID_FAILED"
    private const val DATASET_ERROR = "AMP_DATASET_FAILED"
    private const val CUSTOM_PROP_ERROR = "AMP_CUSTOM_PROP_FAILED"

    private const val FORWARD_ARRAYS_AS_SETS_KEY = "forwardArraysAsSets"
  }
}

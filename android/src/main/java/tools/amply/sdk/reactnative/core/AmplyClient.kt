package tools.amply.sdk.reactnative.core

import android.app.Activity
import tools.amply.sdk.reactnative.model.AmplyInitializationOptions
import tools.amply.sdk.reactnative.model.CampaignTouchPayload
import tools.amply.sdk.reactnative.model.DataSetType
import tools.amply.sdk.reactnative.model.DeepLinkPayload
import tools.amply.sdk.reactnative.model.EventEnvelope
import tools.amply.sdk.reactnative.model.LogLevel
import tools.amply.sdk.reactnative.model.CampaignPresentPayload
import kotlinx.coroutines.flow.SharedFlow
import tools.amply.sdk.configs.AmplyConfigs

interface AmplyClient {
  val deepLinkEvents: SharedFlow<DeepLinkPayload>
  val systemEvents: SharedFlow<EventEnvelope>
  val logEvents: SharedFlow<EventEnvelope>

  /**
   * Stream of campaign present (blocking) action dispatches awaiting a JS-reported result.
   * Each emission carries a unique `mediationId` to be echoed back via
   * [resolveCampaign].
   */
  val campaignPresents: SharedFlow<CampaignPresentPayload>

  /** The keys of the configs that changed, once per change. Listened to from initialization on. */
  val configsUpdates: SharedFlow<List<String>>

  /** The SDK's configs, or null before initialization (reads then answer "absent"). */
  fun configsOrNull(): AmplyConfigs?

  suspend fun initialize(options: AmplyInitializationOptions)

  fun isInitialized(): Boolean

  suspend fun track(name: String, properties: Map<String, Any?>?)

  /**
   * [forwardArraysAsSets] `true` asks the native SDK to keep lists as string sets; `false` is the
   * joined `"a,b,c"` string, through exactly the call made before the option existed.
   */
  suspend fun forwardEvent(
    source: String,
    name: String,
    properties: Map<String, Any?>?,
    forwardArraysAsSets: Boolean = false,
  )

  /**
   * Gated form of track. Wraps the KMP `suspend fun trackGated(event, props): GateDecision`:
   * records the event, evaluates campaigns, and (if a gate action matched and a presenter
   * is registered) dispatches the gate presentation and awaits its outcome. Returns the
   * collapsed [GateDecision]. Never throws — every error path returns
   * [GateDecision.Proceed] with reason [GateDecision.ProceedReason.FAIL_OPEN].
   */
  suspend fun trackGated(
    name: String,
    properties: Map<String, Any?>?,
  ): GateDecision

  /**
   * Register the bridge's JS-backed gate presenter with the KMP SDK for [baseUrl], so a
   * dispatched gate presentation is surfaced to JS via [campaignPresents].
   *
   * @param onAbort `"cancel"` or `"proceed"`.
   * @param timeoutMs gate timeout in ms; `0` means use the SDK default.
   */
  fun registerGate(baseUrl: String, onAbort: String, timeoutMs: Long)

  /**
   * Withdraw the gate registered for [baseUrl]. A no-op when none is registered.
   *
   * Without it a gate outlives its presenter: the registry is process-scoped, so the next
   * gated call on that URL parks for the whole fail-open timeout, silently.
   */
  fun unregisterGate(baseUrl: String)

  /**
   * Report the terminal result (one of `Completed` / `Dismissed` / `Unavailable`) for
   * a previously dispatched campaign present. Idempotent — late/duplicate or unknown
   * `mediationId`s are ignored.
   */
  fun resolveCampaign(mediationId: String, result: String)

  suspend fun getRecentEvents(limit: Int): List<EventEnvelope>

  /**
   * The SDK's `getLastCampaignTouch(withinMs)`: the newest campaign touch at most [withinMs] ago
   * (clamped by the SDK to [0, 30 days]). Null when there is none, and also before
   * initialisation — the SDK answers null there rather than throwing, and so does the bridge.
   */
  suspend fun getLastCampaignTouch(withinMs: Long): CampaignTouchPayload?

  /**
   * The SDK's `getDeviceId()`: the persisted device id. Null before initialisation, while storage
   * is off, and when the SDK cannot read or create it.
   */
  suspend fun getDeviceId(): String?

  suspend fun getDataSetSnapshot(type: DataSetType): Map<String, Any?>

  fun registerDeepLinkListener()
  fun registerSystemEventListener()

  fun setUserId(userId: String?)

  fun setAppLanguage(tag: String?)

  /** True when the SDK recognised [url] as its own and took it over; false otherwise or when not initialised. */
  fun handleUrl(url: String): Boolean

  fun setLogLevel(level: LogLevel)
  fun getLogLevel(): LogLevel

  fun setCustomProperty(key: String, value: Any)
  fun setCustomProperties(properties: Map<String, Any?>)
  /** The SDK's atomic set mutations. Buffered until initialisation like the other property calls. */
  fun addToCustomPropertySet(key: String, values: List<String>)
  fun removeFromCustomPropertySet(key: String, values: List<String>)
  fun removeCustomProperty(key: String)
  fun clearCustomProperties()
  suspend fun getCustomProperty(key: String): Any?

  fun onHostResume(activity: Activity?)

  fun shutdown()
}

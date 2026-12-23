import type {EventRecord} from './nativeSpecs/NativeAmplyModule';

/** Android replays at most 32 events to a new listener, so this remembers far more than it needs. */
const REMEMBERED = 500;

/**
 * Tells an event delivered twice from two events that merely share a name and a millisecond — a
 * batch of custom properties emits several of those.
 */
export class RepeatedEvents {
  private readonly seen = new Set<string>();

  /** True when this very event was already passed in; remembers it otherwise. */
  isRepeat(event: EventRecord): boolean {
    const key = `${event.name}-${event.timestamp}-${JSON.stringify(event.properties)}`;
    if (this.seen.has(key)) {
      return true;
    }
    this.seen.add(key);
    if (this.seen.size > REMEMBERED) {
      // A Set iterates in insertion order: the first key is the oldest.
      this.seen.delete(this.seen.values().next().value as string);
    }
    return false;
  }

  clear(): void {
    this.seen.clear();
  }
}

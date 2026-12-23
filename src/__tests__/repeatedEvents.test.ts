import {RepeatedEvents} from '../repeatedEvents';
import type {EventRecord} from '../nativeSpecs/NativeAmplyModule';

const changed = (key: string, timestamp = 1000): EventRecord => ({
  name: 'CustomPropertyChanged',
  type: 'system',
  timestamp,
  properties: {key},
});

describe('RepeatedEvents', () => {
  it('keeps two different events of the same name and millisecond', () => {
    const repeated = new RepeatedEvents();
    expect([changed('plan'), changed('seats')].map(e => repeated.isRepeat(e))).toEqual([false, false]);
  });

  it('recognises the same event delivered twice', () => {
    const repeated = new RepeatedEvents();
    expect([changed('plan'), changed('plan')].map(e => repeated.isRepeat(e))).toEqual([false, true]);
  });

  it('remembers the newest 500 and forgets the oldest', () => {
    const repeated = new RepeatedEvents();
    for (let i = 0; i <= 500; i++) {
      repeated.isRepeat(changed('plan', i));
    }
    expect(repeated.isRepeat(changed('plan', 500))).toBe(true);
    expect(repeated.isRepeat(changed('plan', 0))).toBe(false);
  });
});

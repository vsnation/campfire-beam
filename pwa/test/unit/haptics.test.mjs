// Haptics: a buzz where the device allows one (Android), never an error elsewhere; iPhones are told apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { haptic, isIos } from '../../src/lib/haptics.js';

test('haptic buzzes through the Vibration API where there is one, and never throws', () => {
  const calls = [];
  haptic('medium', { vibrate: (ms) => calls.push(ms) });
  haptic('nope', { vibrate: (ms) => calls.push(ms) });
  assert.deepEqual(calls, [14, 8]);
  // an outcome is a short pattern: success two soft taps, an error two firmer ones
  const out = [];
  haptic('success', { vibrate: (p) => out.push(p) });
  haptic('error', { vibrate: (p) => out.push(p) });
  assert.deepEqual(out, [[10, 60, 14], [24, 50, 24]]);
  haptic('light', {}); // an iPhone: no Vibration API
  haptic('light', { vibrate: () => { throw new Error('blocked'); } });
  haptic('light', undefined);
});

test('an iPhone or iPad is recognised (an iPad says Macintosh, with touch points)', () => {
  assert.equal(isIos({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 }), true);
  assert.equal(isIos({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }), true);
  assert.equal(isIos({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }), false);
  assert.equal(isIos({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)', maxTouchPoints: 5 }), false);
});

// Haptics: the small taps a phone gives under the finger, as native messengers do.
//
// What a web app may use (2026):
// - Android (Chrome and installed apps): the Vibration API, any time. haptic() uses it.
// - iPhone: Safari has no Vibration API. Since iOS 18 a native switch (<input type="checkbox" switch>) ticks the
//   Taptic Engine when it is toggled, and since iOS 26.5 only when a finger's own tap lands on it (a script
//   toggling it no longer ticks). So on an iPhone a tap on a button can tick, through an invisible switch laid
//   over it (tickOnTap), but a double tap, a long press or a swipe cannot: none of those is a tap on a switch.
import { h } from './dom.js';

const PATTERNS = { light: 8, medium: 14, select: 5 };

/** Whether this is an iPhone or iPad browser (an iPad says "Macintosh" but has touch points). */
export function isIos(nav = globalThis.navigator) {
  if (!nav) return false;
  return /iP(hone|ad|od)/.test(nav.userAgent || '') || (/Macintosh/.test(nav.userAgent || '') && nav.maxTouchPoints > 1);
}

/** A short buzz where the device allows one (Android); nothing elsewhere. Never throws. */
export function haptic(kind = 'light', nav = globalThis.navigator) {
  try {
    if (nav && typeof nav.vibrate === 'function') nav.vibrate(PATTERNS[kind] || PATTERNS.light);
  } catch {
    // a browser that refuses (no user gesture yet, or turned off): silence is fine
  }
}

/**
 * On an iPhone, a tap on `btn` ticks like a native switch: an invisible switch lies over the button and takes
 * the finger's tap; the click then reaches the button as before. Elsewhere it changes nothing. Returns btn.
 */
export function tickOnTap(btn, nav = globalThis.navigator) {
  if (!btn || !isIos(nav)) return btn;
  const sw = h('input', { type: 'checkbox', class: 'tick-switch', tabindex: '-1', 'aria-hidden': 'true' });
  // the attribute itself: Safari reads the attribute, and a reflected property can be dropped
  sw.setAttribute('switch', '');
  btn.classList.add('has-tick');
  btn.appendChild(sw);
  return btn;
}

// "Your own key" does not work in WebKit yet (R252): there, a framed page's storage and BroadcastChannel are split by
// the site in the address bar, so the app's hidden vault frame never sees a key saved in the Keys window. Until the
// Keys window is opened from inside the frame (M2), the app and the Keys page say so instead of failing silently.
// Dependency-free: used by the app and by the vault bundle.

/**
 * True for Safari and for every browser on iPhone and iPad (they all run WebKit, whatever their name). Chrome, Edge,
 * Opera and Android browsers also say "AppleWebKit" and are told apart by their own tokens; on iPhone and iPad those
 * tokens are CriOS, EdgiOS, FxiOS and OPiOS, which are not matched here on purpose.
 */
export function isWebKitBrowser(userAgent: string): boolean {
  if (/\b(iPhone|iPad|iPod)\b/.test(userAgent)) return true;
  return /AppleWebKit\//.test(userAgent) && !/\b(Chrome|Chromium|Edg|OPR|Android)\b/.test(userAgent);
}

export const WEBKIT_BROWSERS_TO_USE = 'Use Chrome, Edge or Firefox on a computer instead';

/** Shown at the "Your own key" choice. */
export const OWN_KEY_WEBKIT_NOTE = `"Your own key" does not work in Safari, or in any browser on iPhone and iPad, yet. ${WEBKIT_BROWSERS_TO_USE}`;

/** Shown on the Keys page when the app opened it. */
export const KEYS_PAGE_WEBKIT_NOTE = `Keys saved here do not reach Review-MD in Safari, or in any browser on iPhone and iPad, yet. ${WEBKIT_BROWSERS_TO_USE}.`;

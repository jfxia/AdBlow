/**
 * In-player ad handling on `/watch`: the pure decision layer.
 *
 * Why this is not "click the skip button": YouTube ignores clicks whose `isTrusted` is false, and
 * a script cannot produce a trusted click. Measured by the user: 20 synthetic clicks on
 * `.ytp-ad-skip-button-modern` changed nothing, so a click-only design cannot work. `playbackRate`
 * and `volume` are ordinary properties, though: assigning them takes effect with no event at all.
 * The click is kept as an auxiliary attempt (one line, harmless) in case trusted-click handling
 * ever changes.
 *
 * There is no user switch: the handler is always on for watch pages, so the end detection is
 * tightened instead (150 ms re-check, `video.src` observation, restore-before-decide).
 *
 * Product boundaries are recorded next to the decisions, because all of them are easy to
 * "improve" into a broken page:
 *   - `video.currentTime` is never written and the player/ad containers are never hidden: YouTube
 *     serves most in-stream ads server-side (SSAI), in the same stream as the content, so seeking
 *     skips the real video too, and hiding the player takes the video away with it.
 *   - No request (`youtubei/v1/player` included) is intercepted: the player then fails to start.
 *   - The media override only runs while **two independent signals** agree that an ad is on
 *     screen (see isAdActive in content/adSkip.ts), and the original values are restored exactly
 *     when the ad state ends, so the real video is never sped past or muted.
 */

/** Hosts whose watch page carries the player's own ad UI. */
export const AD_SKIP_HOSTS: readonly string[] = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
];

/** The only path this feature runs on. */
export const AD_SKIP_PATH = '/watch';

/**
 * Skip-button candidates, highest priority first.
 *
 * Several are listed because the player's markup differs across YouTube versions and
 * experiments; the first match that is visible (and, for a click, enabled) wins. The last entry
 * is a loose fallback, kept last on purpose: it is the one that could match a non-ad "skip"
 * control, so it must never win over an exact class.
 */
export const AD_SKIP_SELECTORS: readonly string[] = [
  '.ytp-ad-skip-button',
  '.ytp-ad-skip-button-modern',
  '.ytp-skip-ad-button',
  'button[class*="skip-button"]',
];

/**
 * Ad UI that proves an ad is on screen even before the skip button is rendered.
 *
 * This is the second signal of the "only act on two independent signals" rule: the countdown and
 * the "Ad" badge are part of the player's ad overlay, not of the content UI.
 */
export const AD_COUNTDOWN_SELECTORS: readonly string[] = [
  '.ytp-ad-duration-remaining',
  '.ytp-ad-simple-ad-badge',
];

/** The player reports "an ad is on screen" through this class. */
export const AD_SHOWING_SELECTOR = '#movie_player.ad-showing';

/** Playback rate applied while an ad is on screen. */
export const AD_SPEED_PLAYBACK_RATE = 16;

/** Volume applied while an ad is on screen. */
export const AD_SPEED_VOLUME = 0;

/**
 * Re-check cadence while the ad state is active.
 *
 * 150 ms, not 500: the feature is always on (no user switch), so the blind window between "the
 * ad ended without a DOM mutation" and "we restore" is what decides how much of the real video
 * can be fast-forwarded. At 16× a 150 ms window is at most 2.4 s of content; the observers cover
 * the normal paths synchronously.
 */
export const AD_CHECK_INTERVAL_MS = 150;

/** First check once the ad state appears — no reason to idle for a full interval. */
export const AD_FIRST_CHECK_MS = 0;

/**
 * Auxiliary synthetic clicks per ad.
 *
 * Not a success path (see the module doc): it exists so a change in how the page treats
 * synthetic clicks can be adopted, and it is bounded so a page that ignores the click is not
 * spammed. A whole-page click budget is deliberately gone: clicks are not the mechanism.
 */
export const AD_CLICKS_PER_AD = 2;

/**
 * Hard cap on one continuous ad state.
 *
 * If the page leaves `ad-showing` and its ad UI in place (a pause, a bug, a redesign), the
 * runner would otherwise keep the media sped up and muted forever. At the cap it restores the
 * original values and stops for the rest of the page load.
 */
export const AD_WATCHDOG_MS = 5 * 60_000;

/** Whether a host belongs to YouTube (exact list: `music.`, `nocookie` and others excluded). */
export function isAdSkipHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return AD_SKIP_HOSTS.includes(normalized);
}

/** Whether a path belongs to the watch page (`/watch`, optionally with a trailing slash). */
export function isAdSkipPath(pathname: string): boolean {
  // Query and hash are stripped for callers that pass a full URL path by mistake.
  const path = (pathname.split(/[?#]/)[0] ?? '').replace(/\/+$/, '');
  return path === AD_SKIP_PATH;
}

/** The scope gate: host + path. `false` means idle, never "act on something else". */
export function shouldRunAdSkip(host: string, pathname: string): boolean {
  return isAdSkipHost(host) && isAdSkipPath(pathname);
}

export type SkipStyle = {
  display?: string;
  visibility?: string;
};

export type SkipRect = {
  width: number;
  height: number;
};

/**
 * Everything the visibility decision needs from an element.
 *
 * Collected by the caller (content/adSkip.ts) so this stays a pure function; tests construct
 * shapes directly.
 */
export type SkipCandidateShape = {
  /** `disabled === true` on the element. Div-shaped controls report `false` (undefined). */
  disabled: boolean;
  /** Computed style; `null` when it cannot be read — then the candidate is refused. */
  style: SkipStyle | null;
  /** Bounding box; `null` when it cannot be read — then the candidate is refused. */
  rect: SkipRect | null;
};

/**
 * "Is this control on screen?"
 *
 * Visible means: has area, and is not `display:none` / `visibility:hidden|collapse`. A missing
 * style or box counts as "not visible": acting on what cannot be seen is the mistake this
 * feature must not make, and an unreadable style cannot prove the control is rendered.
 */
export function isVisibleSkipControl(shape: SkipCandidateShape): boolean {
  const style = shape.style;
  if (!style) return false;
  if (style.display === 'none') return false;
  const visibility = style.visibility ?? 'visible';
  if (visibility === 'hidden' || visibility === 'collapse') return false;
  if (!shape.rect) return false;
  return shape.rect.width > 0 && shape.rect.height > 0;
}

/**
 * "Should this control be clicked?"
 *
 * Visible **and** not disabled. Only the auxiliary click uses this; the ad-state signal accepts a
 * disabled (but visible) control, because it still proves the ad UI is on screen.
 */
export function isClickableSkipCandidate(shape: SkipCandidateShape): boolean {
  if (shape.disabled) return false;
  return isVisibleSkipControl(shape);
}

/** The per-ad click budget check, kept here so the limit is documented and testable. */
export function isClickBudgetSpent(clicks: number, max: number = AD_CLICKS_PER_AD): boolean {
  return clicks >= max;
}

/**
 * Player containers whose contents must stay visible on a watch page.
 *
 * Why this exists (measured on a realistic watch-page structure): the player carries the class
 * `ad-showing` while an ad plays, and every ad overlay/control is ad-named, so the naming tier
 * hid the player itself and all 8 descendants — the page's skip button among them. The button is
 * one of the two ad signals, so hiding it would put the runner to sleep on the site it targets.
 */
export const AD_SKIP_PLAYER_SELECTOR = '#movie_player, .html5-video-player';

/** Host answer per document: a single-page navigation cannot change the host. */
const adSkipHostCache = new WeakMap<Document, boolean>();

/** Is this document a YouTube watch page, i.e. inside this feature's scope? */
export function isAdSkipPage(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  let watchHost = adSkipHostCache.get(doc);
  if (watchHost === undefined) {
    let host = '';
    try {
      host = doc.location?.hostname ?? '';
    } catch {
      host = '';
    }
    watchHost = isAdSkipHost(host);
    adSkipHostCache.set(doc, watchHost);
  }
  if (!watchHost) return false;
  try {
    // Re-read every time on purpose: YouTube is a single-page app, so a document loaded on
    // `/watch` can move to `/shorts` without being replaced.
    return isAdSkipPath(doc.location?.pathname ?? '');
  } catch {
    return false;
  }
}

/**
 * Is this element part of the player UI that must stay visible?
 *
 * The scope is deliberately narrow (YouTube watch pages only): on every other page the existing
 * hiding behaviour is unchanged.
 */
export function isPlayerUiProtected(el: Element): boolean {
  let doc: Document | null = null;
  try {
    doc = el.ownerDocument;
  } catch {
    return false;
  }
  if (!isAdSkipPage(doc)) return false;
  try {
    return el.closest(AD_SKIP_PLAYER_SELECTOR) !== null;
  } catch {
    return false;
  }
}

/**
 * In-player ad skip on `/watch`: the pure decision layer.
 *
 * Everything here is data or arithmetic on already-collected values, so every branch is
 * testable without a DOM. The element lookup and the short-lived timer live in
 * content/adSkip.ts — the same split as engine/cookieConsent.ts + content/consent.ts.
 *
 * Product boundaries are recorded next to the decisions, because both are easy to "improve"
 * into a broken page:
 *   - Only the page's own skip button is ever clicked. `video.currentTime` is never written,
 *     `mute()` is never called, the player and ad containers are never hidden, and no request
 *     (`youtubei/v1/player` included) is intercepted. YouTube serves most in-stream ads
 *     server-side (SSAI): the ad and the content share one media stream, so seeking past the
 *     ad also skips the real video, muting it removes the ad's audio but leaves its picture,
 *     hiding the player takes the video away with it, and blocking the player request keeps
 *     the player from starting at all.
 *   - Nothing runs outside the watch page: `/shorts` and the home page are out of scope, and
 *     the whole feature yields to the existing per-site kill switch (`disabled:<host>`).
 */

/** Hosts whose watch page carries the player's own skip button. */
export const AD_SKIP_HOSTS: readonly string[] = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
];

/** The only path this feature runs on. */
export const AD_SKIP_PATH = '/watch';

/**
 * Candidate selectors, highest priority first.
 *
 * Several are listed because the player's markup differs across YouTube versions and
 * experiments; the first match that is visible and enabled is the one to click. The last
 * entry is a looser fallback, kept last on purpose: it is the one that could match a
 * non-ad "skip" control, so it must never win over an exact class.
 */
export const AD_SKIP_SELECTORS: readonly string[] = [
  '.ytp-ad-skip-button',
  '.ytp-ad-skip-button-modern',
  '.ytp-skip-ad-button',
  'button[class*="skip-button"]',
];

/** The player reports "an ad is on screen" through one of these two states. */
export const AD_SHOWING_SELECTOR = '#movie_player.ad-showing';
export const AD_OVERLAY_SELECTOR = '.ytp-ad-player-overlay';

/**
 * Check cadence while an ad is on screen.
 *
 * Short because the skip button appears part-way through the ad; the runner stops as soon as
 * the ad state goes away, so this never becomes a permanent poll.
 */
export const AD_SKIP_INTERVAL_MS = 500;

/** First check once the ad state appears — no reason to idle for a full interval. */
export const AD_SKIP_FIRST_DELAY_MS = 0;

/**
 * Minimum gap before the same element may be clicked again.
 *
 * YouTube reuses one button node across the ads of a break (hiding it between them), so
 * "each element at most once, ever" would skip only the first ad. This gap is the
 * anti-double-click guard; the page-wide cap below is the hard bound.
 */
export const AD_SKIP_REPEAT_MS = 3000;

/** Whole-page click budget: a page that keeps producing buttons must not be clicked forever. */
export const AD_SKIP_MAX_CLICKS = 20;

/**
 * Hard cap on how long one continuous "an ad is on screen" period may keep a timer alive.
 *
 * Defence in depth for the "no permanent poll" rule: if a site ever leaves `ad-showing` or the
 * overlay element in the DOM after the ad (a bug, a redesign, a paused break), the existence
 * check alone would keep a 500 ms timer running forever. Real ad breaks are far shorter than
 * this, and the runner still stops immediately when the flag goes away.
 */
export const AD_SKIP_MAX_WATCH_MS = 5 * 60_000;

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

/** The scope gate: host + path. `false` means idle, never "click something else". */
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
 * Everything the clickability decision needs from an element.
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
 * "Should this candidate be clicked?"
 *
 * Visible means: has area, and is not `display:none` / `visibility:hidden|collapse`. A
 * missing style or box is treated as "not clickable": clicking blindly is the one mistake
 * this feature must not make, and an unreadable style cannot prove the button is on screen.
 */
export function isClickableSkipCandidate(shape: SkipCandidateShape): boolean {
  if (shape.disabled) return false;
  const style = shape.style;
  if (!style) return false;
  if (style.display === 'none') return false;
  const visibility = style.visibility ?? 'visible';
  if (visibility === 'hidden' || visibility === 'collapse') return false;
  if (!shape.rect) return false;
  return shape.rect.width > 0 && shape.rect.height > 0;
}

/** The page-wide budget check, kept here so the limit is documented and testable. */
export function isClickLimitReached(clicks: number, max: number = AD_SKIP_MAX_CLICKS): boolean {
  return clicks >= max;
}

/**
 * Player containers whose contents must stay visible on a watch page.
 *
 * Why this exists (measured on a realistic watch-page structure): the player carries the class
 * `ad-showing` while an ad plays, and every ad overlay/control is ad-named, so the naming tier
 * hid the player itself and all 8 descendants — the page's skip button among them. A hidden
 * control cannot be clicked by the user or by content/adSkip.ts (which refuses to click what it
 * cannot see), so the whole feature would be dead on the site it targets.
 */
export const AD_SKIP_PLAYER_SELECTOR = '#movie_player, .html5-video-player';

/** Host answer per document: a single-page navigation cannot change the host. */
const adSkipHostCache = new WeakMap<Document, boolean>();

/** Is this document a YouTube watch page, i.e. inside the auto-skip feature's scope? */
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
 * Is this element part of the player UI that must stay visible for the skip control?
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

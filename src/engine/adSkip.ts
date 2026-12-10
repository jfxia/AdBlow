/**
 * In-player ad handling on `/watch`: the pure decision layer.
 *
 * Two mechanisms, chosen by what YouTube itself says about the ad:
 *   - **Skippable ad** (`#movie_player.ad-showing` **and a visible skip button**): seek to the
 *     ad's end. For such an ad the player's current media *is* the ad, so `video.duration` is the
 *     ad's duration and `currentTime = duration` ends it; the real video then plays from the
 *     start. This is the working equivalent of the skip button, which cannot be clicked from a
 *     script: YouTube ignores clicks whose `isTrusted` is false (user-verified with 20 clicks).
 *   - **Not skippable** (no visible skip button): 16× playback + `video.muted`. Seeking is
 *     forbidden there because `duration` can be the whole stream, and a seek would jump the real
 *     video to its end.
 * The synthetic click is kept only as a bounded auxiliary attempt where the seek cannot be used.
 *
 * There is no user switch: the handler is always on for watch pages, so the end detection is
 * tightened instead (150 ms re-check, `video.src` observation, restore-before-decide).
 *
 * Product boundaries are recorded next to the decisions, because all of them are easy to
 * "improve" into a broken page:
 *   - `video.currentTime` is written **only** for the skippable-ad seek above; the timeline is
 *     never used to jump into content. The player/ad containers are never hidden: hiding the
 *     player takes the video away with it, and the skip button lives inside.
 *   - No request (`youtubei/v1/player` included) is intercepted: the player then fails to start.
 *   - The media override only runs while **two independent signals** agree that an ad is on
 *     screen (see isAdActive in content/adSkip.ts), and the original values are restored exactly
 *     when the ad state ends, so the real video is never left sped up or muted.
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

/** Playback rate applied to a **not skippable** ad. */
export const AD_SPEED_PLAYBACK_RATE = 16;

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
 * Only used where the seek cannot be: no visible skip button (nothing clickable), or a player
 * whose `duration` is not finite. Clicks are not the mechanism — YouTube ignores them — but they
 * cost nothing and would start working if trusted-click handling ever changed.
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

/**
 * After seeking to the ad's end, resume playback when the player is left paused at the very
 * start (the user script's `playAfterAd`: `paused && currentTime < 1`).
 */
export const AD_RESUME_MAX_CURRENT_TIME = 1;

/** Should the runner call `play()` after seeking to the ad's end? */
export function shouldResumeAfterSeek(media: {
  paused: boolean;
  currentTime: number;
}): boolean {
  return media.paused === true && media.currentTime < AD_RESUME_MAX_CURRENT_TIME;
}

/**
 * A seek that ended the *content* instead of the ad leaves the media parked at its very end.
 *
 * Guard for the one dangerous case of the seek mechanism: the ad UI is still up while the media
 * has already switched to the real video, so `duration` was the content's length. After the ad
 * state ends, a position at ≥95 % of the duration *and* within 2 s of it means we very likely
 * pushed the real video to its end (a normally skipped ad leaves the content near 0). The caller
 * then restores the position it recorded before seeking.
 */
export const AD_ROLLBACK_MIN_RATIO = 0.95;
export const AD_ROLLBACK_MAX_REMAINING_SECONDS = 2;

/** Does this position look like "the media was pushed to its end"? */
export function looksLikeSeekOvershot(media: {
  currentTime: number;
  duration: number;
}): boolean {
  const duration = Number(media.duration);
  const currentTime = Number(media.currentTime);
  if (!Number.isFinite(duration) || duration <= 0) return false;
  if (!Number.isFinite(currentTime)) return false;
  if (currentTime < duration * AD_ROLLBACK_MIN_RATIO) return false;
  return duration - currentTime <= AD_ROLLBACK_MAX_REMAINING_SECONDS;
}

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

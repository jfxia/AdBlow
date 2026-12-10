import {
  AD_CHECK_INTERVAL_MS,
  AD_CLICKS_PER_AD,
  AD_COUNTDOWN_SELECTORS,
  AD_FIRST_CHECK_MS,
  AD_SHOWING_SELECTOR,
  AD_SKIP_SELECTORS,
  AD_SPEED_PLAYBACK_RATE,
  AD_WATCHDOG_MS,
  isClickBudgetSpent,
  isClickableSkipCandidate,
  isVisibleSkipControl,
  looksLikeSeekOvershot,
  shouldResumeAfterSeek,
  shouldRunAdSkip,
  type SkipCandidateShape,
  type SkipRect,
  type SkipStyle,
} from '../engine/adSkip.ts';

/**
 * YouTube `/watch` ad handling: seek past a skippable ad, or speed it up when it is not skippable.
 *
 * Why the seek is the main path: for an ad with a visible skip button YouTube treats the ad as the
 * current media, so `video.duration` is the ad's duration and `currentTime = duration` ends the ad
 * and the real video then plays from the start. A synthetic click is useless here (YouTube ignores
 * `isTrusted === false`), which is why the click is only a bounded auxiliary attempt.
 *
 * The seek is gated on **two** signals: `#movie_player.ad-showing` **and** a *visible* skip button.
 * The visible button is what proves YouTube itself considers this a skippable ad, and only then is
 * `duration` the ad's length. Without it, `duration` can be the whole stream, so seeking would
 * jump the real video to its end — those ads get the 16× + muted treatment instead.
 *
 * Other decisions:
 *   - Muting uses `video.muted` (the user script's approach), not `volume = 0`: some players
 *     re-assert volume, while `muted` survives that; the original value is restored exactly.
 *   - `video.currentTime` is only written for the seek-to-end above; the timeline is never used to
 *     jump into content, the player/ad containers are never hidden, and no request is intercepted.
 *   - One seek per ad; if the seek cannot be applied the runner falls back to 16× for that ad.
 *   - A seek that may have pushed the *content* to its end is undone when the ad ends: the
 *     position before the seek is remembered, and if the media is still parked at ≥95 % of its
 *     duration (within 2 s of the end) once the ad state clears, it is restored (see
 *     looksLikeSeekOvershot in engine/adSkip.ts). This covers the "ad UI lingered while the
 *     stream had already switched to the real video" case, where `duration` was not the ad's.
 *   - The end detection stays tight: 150 ms checks, a `video.src` observer, restore-before-decide,
 *     and a 5-minute watchdog. After a media boundary the runner waits for the ad state to clear
 *     instead of re-applying to a possibly stale player.
 *   - Everything is injected (clock, timer, style/box readers, click, observers) so the runner is
 *     testable under jsdom without real waiting.
 */

/** The media properties the runner changes. Kept structural so tests can pass a plain object. */
export type AdSkipMedia = {
  playbackRate: number;
  muted: boolean;
  currentTime: number;
  duration: number;
  paused: boolean;
  play?: () => unknown;
};

/** Read the `src` attribute; `null` when the media has none (MSE/blob players). */
function mediaSrcOf(media: AdSkipMedia): string | null {
  const el = media as unknown as { getAttribute?: (name: string) => string | null };
  try {
    return typeof el.getAttribute === 'function' ? el.getAttribute('src') : null;
  } catch {
    return null;
  }
}

export type AdSkipDomContext = {
  /** Defaults to `getComputedStyle`; tests inject it (jsdom performs no layout). */
  styleOf?: (el: Element) => SkipStyle | null;
  /** Defaults to `getBoundingClientRect`; tests inject it (jsdom reports zeros). */
  rectOf?: (el: Element) => SkipRect | null;
};

/** Minimal timer seam, same shape as the consent runner's. */
export type AdSkipTimer = {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
};

const defaultTimer: AdSkipTimer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type AdSkipStats = {
  /** Ads this runner actually acted on (one per continuous ad state, never per click). */
  handled: number;
  /** Auxiliary synthetic clicks made (≤ AD_CLICKS_PER_AD per ad). */
  clicks: number;
  /** Seeks undone because they looked like they hit the real video's end (internal). */
  rollbacks: number;
  /** The media override is currently applied. */
  active: boolean;
  /** A check is currently scheduled, i.e. the ad state is active. */
  watching: boolean;
  stopped: boolean;
  reason: string;
};

/** Observe one media element's `src` attribute; returns a disconnect function. */
export type AdSkipMediaObserver = (
  media: AdSkipMedia,
  onMutation: () => void,
) => () => void;

export type AdSkipControllerOptions = {
  /** The document whose player is watched. Its `location` also drives the scope gate. */
  doc: Document;
  /** Performs the auxiliary click; separate so tests can record instead of clicking. */
  click: (button: Element) => void;
  /** Called once per ad the runner actually acted on — the site-stats hook. */
  onHandled?: () => void;
  /** The per-site kill switch: `false` restores the player and idles the runner. */
  isEnabled?: () => boolean;
  timer?: AdSkipTimer;
  now?: () => number;
  intervalMs?: number;
  firstDelayMs?: number;
  watchdogMs?: number;
  clicksPerAd?: number;
  dom?: AdSkipDomContext;
  observeMedia?: AdSkipMediaObserver;
  log?: (message: string) => void;
};

export interface AdSkipController {
  /** Initial look: starts watching only if the ad state is already active. */
  start(): void;
  /** Feed a DOM mutation; cheap while idle, and restores the media when the ad is gone. */
  notifyMutation(): void;
  /** Feed a `video.src` change (the dedicated media observer calls this). */
  notifyMediaMutation(): void;
  /** One check (also used by tests). */
  tick(): void;
  /** Stop permanently; safe to call repeatedly. Restores the media. */
  stop(reason: string): void;
  stats(): AdSkipStats;
}

const defaultStyleOf = (el: Element): SkipStyle | null => {
  const view = el.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') return null;
  try {
    const style = view.getComputedStyle(el);
    return { display: style.display, visibility: style.visibility };
  } catch {
    return null;
  }
};

const defaultRectOf = (el: Element): SkipRect | null => {
  try {
    const rect = el.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  } catch {
    return null;
  }
};

/** Read one element's shape for the pure visibility decision (engine/adSkip.ts). */
export function skipCandidateShape(
  el: Element,
  ctx: AdSkipDomContext = {},
): SkipCandidateShape {
  const styleOf = ctx.styleOf ?? defaultStyleOf;
  const rectOf = ctx.rectOf ?? defaultRectOf;
  let style: SkipStyle | null = null;
  let rect: SkipRect | null = null;
  try {
    style = styleOf(el);
  } catch {
    style = null;
  }
  try {
    rect = rectOf(el);
  } catch {
    rect = null;
  }
  const disabled = (el as unknown as { disabled?: unknown }).disabled === true;
  return { disabled, style, rect };
}

const isVisible = (el: Element, ctx: AdSkipDomContext): boolean =>
  isVisibleSkipControl(skipCandidateShape(el, ctx));

/** The visible skip control, disabled or not — the ad-state signal only needs to see it. */
export function findVisibleSkipButton(
  doc: Document,
  ctx: AdSkipDomContext = {},
): Element | null {
  for (const selector of AD_SKIP_SELECTORS) {
    let matches: Element[];
    try {
      matches = Array.from(doc.querySelectorAll(selector));
    } catch {
      // A malformed selector must not take the whole pass down.
      continue;
    }
    for (const el of matches) if (isVisible(el, ctx)) return el;
  }
  return null;
}

/** The button the auxiliary click may use: visible **and** enabled. */
export function findSkipButton(doc: Document, ctx: AdSkipDomContext = {}): Element | null {
  for (const selector of AD_SKIP_SELECTORS) {
    let matches: Element[];
    try {
      matches = Array.from(doc.querySelectorAll(selector));
    } catch {
      continue;
    }
    for (const el of matches) {
      if (isClickableSkipCandidate(skipCandidateShape(el, ctx))) return el;
    }
  }
  return null;
}

/** A visible ad countdown / "Ad" badge — the signal that does not depend on the skip button. */
export function findVisibleAdCountdown(
  doc: Document,
  ctx: AdSkipDomContext = {},
): Element | null {
  for (const selector of AD_COUNTDOWN_SELECTORS) {
    let matches: Element[];
    try {
      matches = Array.from(doc.querySelectorAll(selector));
    } catch {
      continue;
    }
    for (const el of matches) if (isVisible(el, ctx)) return el;
  }
  return null;
}

/**
 * Both signals: the player says "an ad is on screen" **and** the ad UI proves it.
 *
 * Why two: `ad-showing` alone can survive a pause or a stale class, and acting on the content by
 * mistake (16× playback, muted) is exactly what must not happen. Ad UI alone also appears in
 * places that are not the watch player.
 */
export function isAdActive(doc: Document, ctx: AdSkipDomContext = {}): boolean {
  try {
    if (doc.querySelector(AD_SHOWING_SELECTOR) === null) return false;
  } catch {
    return false;
  }
  return findVisibleSkipButton(doc, ctx) !== null || findVisibleAdCountdown(doc, ctx) !== null;
}

/**
 * The media element the player is driving.
 *
 * Scoped to the player on purpose: a page can hold other videos (previews, recommendations), and
 * changing their playback rate would be a visible bug. Missing player → null, and the runner
 * simply has no media to change.
 */
export function findPlayerMedia(doc: Document): AdSkipMedia | null {
  try {
    const el = doc.querySelector(
      '#movie_player video, .html5-video-player video, video.html5-main-video',
    );
    return (el as unknown as AdSkipMedia) ?? null;
  } catch {
    return null;
  }
}

/**
 * Click the page's own control.
 *
 * Kept as an auxiliary attempt only: the page currently ignores synthetic clicks. `click()` keeps
 * the page's own handler in charge; the dispatch fallback covers non-HTMLElement nodes. Nothing
 * else is touched — no `currentTime`, no `mute()`, no style writes.
 */
export function clickSkipButton(button: Element): void {
  const clickable = button as unknown as { click?: () => void };
  if (typeof clickable.click === 'function') {
    clickable.click();
    return;
  }
  button.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
}

/**
 * Watch the mutations that start or end an ad.
 *
 * `attributes` + `attributeFilter: ['class']` is required: `#movie_player.ad-showing` is a class
 * change and raises no childList record, so a childList-only observer would only notice an ad when
 * some unrelated node happened to be inserted.
 *
 * Returns a disconnect function (and a no-op when no observer is available).
 */
export function attachAdSkipObserver(doc: Document, onMutation: () => void): () => void {
  type ObserverLike = {
    observe: (target: Node, init: MutationObserverInit) => void;
    disconnect: () => void;
  };
  const view = doc.defaultView as unknown as {
    MutationObserver?: new (callback: () => void) => ObserverLike;
  } | null;
  const fallback = (globalThis as unknown as {
    MutationObserver?: new (callback: () => void) => ObserverLike;
  }).MutationObserver;
  const Ctor = view?.MutationObserver ?? fallback;
  const root = doc.documentElement;
  if (!Ctor || !root) return () => {};

  const observer = new Ctor(() => onMutation());
  try {
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  } catch {
    return () => {};
  }
  return () => observer.disconnect();
}

/**
 * Watch the **media element's** `src` attribute.
 *
 * Covers the case the document observer cannot: the ad ends by switching the stream while the ad
 * UI (and `ad-showing`) stays in place for a moment. Only the video element is watched, so image
 * `src` churn on a busy page costs nothing.
 */
export function attachAdSkipMediaObserver(
  media: AdSkipMedia,
  onMutation: () => void,
): () => void {
  type ObserverLike = {
    observe: (target: Node, init: MutationObserverInit) => void;
    disconnect: () => void;
  };
  const el = media as unknown as Element;
  const doc = el?.ownerDocument ?? null;
  const view = doc?.defaultView as unknown as {
    MutationObserver?: new (callback: () => void) => ObserverLike;
  } | null;
  const fallback = (globalThis as unknown as {
    MutationObserver?: new (callback: () => void) => ObserverLike;
  }).MutationObserver;
  const Ctor = view?.MutationObserver ?? fallback;
  if (!Ctor) return () => {};

  const observer = new Ctor(() => onMutation());
  try {
    observer.observe(el, { attributes: true, attributeFilter: ['src'] });
  } catch {
    return () => {};
  }
  return () => observer.disconnect();
}

/** Read a numeric media property, tolerating an environment without it. */
function readMediaNumber(media: AdSkipMedia, key: keyof AdSkipMedia, fallback: number): number {
  try {
    const value = Number(media[key]);
    return Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

/** The top document owns the player; an ad iframe is not ours to drive. */
export function isTopDocument(doc: Document): boolean {
  const view = doc.defaultView;
  if (!view) return false;
  try {
    return view.top === view;
  } catch {
    return false;
  }
}

/**
 * One page, one runner.
 *
 * States: idle (no ad state), active (two signals agree, a check is scheduled and the media
 * override applied), waiting (a media boundary happened while the ad UI is still up: do not
 * re-apply until the ad state clears), stopped (watchdog fired, or the kill switch did).
 */
export function createAdSkipController(options: AdSkipControllerOptions): AdSkipController {
  const doc = options.doc;
  const timer = options.timer ?? defaultTimer;
  const now = options.now ?? (() => Date.now());
  const intervalMs = Math.max(1, options.intervalMs ?? AD_CHECK_INTERVAL_MS);
  const firstDelayMs = Math.max(0, options.firstDelayMs ?? AD_FIRST_CHECK_MS);
  const watchdogMs = Math.max(1, options.watchdogMs ?? AD_WATCHDOG_MS);
  const clicksPerAd = Math.max(0, options.clicksPerAd ?? AD_CLICKS_PER_AD);
  const observeMedia = options.observeMedia ?? attachAdSkipMediaObserver;
  const dom = options.dom ?? {};
  const log = options.log ?? (() => {});

  let handled = 0;
  let clicks = 0;
  let watching = false;
  let stopped = false;
  let reason = 'running';
  let pending: unknown | null = null;
  /** When the current continuous ad state began (drives the watchdog). */
  let sessionStartedAt: number | null = null;
  /** Auxiliary clicks used on this ad. */
  let clicksThisAd = 0;
  /** One stat increment per ad, never per tick. */
  let handledThisAd = false;
  /** Set after a media boundary; cleared once the ad state is seen inactive. */
  let rearmRequired = false;
  /** One seek attempt per ad: true after the first try, whether it worked or not. */
  let seekAttempted = false;
  /** The first seek worked; later checks must not seek again (no seek loop). */
  let seekSucceeded = false;
  /** Position recorded right before the seek, used to undo a seek that hit the content's end. */
  let positionBeforeSeek: number | null = null;
  /** The post-seek rollback already ran for this ad (at most once). */
  let rolledBackThisAd = false;
  /** Internal diagnostic counter: seeks undone because they looked like they hit the content. */
  let rollbacks = 0;
  /** The applied override, with the values it replaced and the src it was applied to. */
  let restore: {
    media: AdSkipMedia;
    playbackRate: number;
    muted: boolean;
    src: string | null;
  } | null = null;
  let mediaDisconnect: (() => void) | null = null;

  /** Host + path + kill switch. Never throws. */
  const inScope = (): boolean => {
    let host = '';
    let pathname = '';
    try {
      host = doc.location?.hostname ?? '';
      pathname = doc.location?.pathname ?? '';
    } catch {
      return false;
    }
    if (!shouldRunAdSkip(host, pathname)) return false;
    try {
      return options.isEnabled?.() ?? true;
    } catch {
      // A failing gate must not turn into a media change.
      return false;
    }
  };

  const cancelPending = (): void => {
    if (pending === null) return;
    timer.clear(pending);
    pending = null;
  };

  const disconnectMediaObserver = (): void => {
    if (mediaDisconnect === null) return;
    try {
      mediaDisconnect();
    } catch {
      // A failing disconnect must not keep a reference (and a timer) alive.
    }
    mediaDisconnect = null;
  };

  /** Put the player back exactly as it was. Idempotent and never throws. */
  const restoreMedia = (): void => {
    disconnectMediaObserver();
    if (restore === null) return;
    const { media, playbackRate, muted } = restore;
    restore = null;
    try {
      media.playbackRate = playbackRate;
      media.muted = muted;
    } catch (error) {
      log(`ad-skip: could not restore the player (${String(error)})`);
    }
  };

  /** Forget this ad's counters and pending check; does not touch the media. */
  const resetSession = (): void => {
    watching = false;
    sessionStartedAt = null;
    clicksThisAd = 0;
    handledThisAd = false;
    seekAttempted = false;
    seekSucceeded = false;
    positionBeforeSeek = null;
    rolledBackThisAd = false;
    cancelPending();
  };

  /** The ad state is over: restore and stay armed for the next one. */
  const endSession = (): void => {
    resetSession();
    restoreMedia();
  };

  const stop = (nextReason: string): void => {
    if (stopped) return;
    stopped = true;
    reason = nextReason;
    endSession();
    log(`ad-skip stopped (${nextReason}); handled=${handled} clicks=${clicks}`);
  };

  /** Schedule one check; a queued check is never doubled. */
  const schedule = (delayMs: number): void => {
    if (stopped || pending !== null) return;
    watching = true;
    pending = timer.set(() => {
      pending = null;
      tick();
    }, delayMs);
  };

  /**
   * Why the current override must be torn down, or null when it may stay.
   *
   * Checked **before** anything else on every entry point: the player must never keep a speed or
   * mute that belongs to an ad which is no longer there.
   */
  const overrideInvalidReason = (): 'scope' | 'ad-end' | 'media' | 'src' | null => {
    if (!inScope()) return 'scope';
    if (!isAdActive(doc, dom)) return 'ad-end';
    if (restore === null) return null;
    const media = findPlayerMedia(doc);
    if (!media || media !== restore.media) return 'media';
    if (mediaSrcOf(media) !== restore.src) return 'src';
    return null;
  };

  /**
   * Begin the override for this ad: remember the original playbackRate/muted and watch the
   * video's `src`. Called at most once per ad (`restore === null` is the guard).
   */
  const beginOverride = (media: AdSkipMedia): void => {
    if (restore !== null) return;
    restore = {
      media,
      playbackRate: readMediaNumber(media, 'playbackRate', 1),
      muted: media.muted === true,
      src: mediaSrcOf(media),
    };
    try {
      mediaDisconnect = observeMedia(media, () => notifyMediaMutation());
    } catch (error) {
      log(`ad-skip: could not watch the video src (${String(error)})`);
      mediaDisconnect = null;
    }
    log(
      `ad-skip: ad detected (original ${restore.playbackRate}x, muted=${String(restore.muted)})`,
    );
  };

  /** Mute the ad; re-asserted on every check because the player re-sets it. */
  const muteAd = (media: AdSkipMedia): boolean => {
    try {
      media.muted = true;
      return true;
    } catch (error) {
      log(`ad-skip: could not mute the player (${String(error)})`);
      return false;
    }
  };

  /**
   * Not-skippable fallback: play the ad at 16×.
   *
   * Never applied while a skippable ad is being sought: the seek might already have switched the
   * player to the real video, and speeding that up is exactly what must not happen.
   */
  const speedUpAd = (media: AdSkipMedia): boolean => {
    try {
      media.playbackRate = AD_SPEED_PLAYBACK_RATE;
      return true;
    } catch (error) {
      log(`ad-skip: could not change the player speed (${String(error)})`);
      return false;
    }
  };

  /** The ad's duration is a real, finite length — only then is seeking to it safe. */
  const canSeekToAdEnd = (media: AdSkipMedia): boolean => {
    const duration = Number(media.duration);
    return Number.isFinite(duration) && duration > 0;
  };

  /** Jump to the ad's end; the real video then plays from the start. */
  const seekToAdEnd = (media: AdSkipMedia): boolean => {
    if (!canSeekToAdEnd(media)) return false;
    try {
      media.currentTime = media.duration;
      return true;
    } catch (error) {
      log(`ad-skip: seek to the ad end failed (${String(error)})`);
      return false;
    }
  };

  /** A paused player at the very start after the seek must be resumed (playAfterAd). */
  const resumeIfPausedAtStart = (media: AdSkipMedia): void => {
    try {
      const paused = media.paused === true;
      const currentTime = Number(media.currentTime);
      if (!shouldResumeAfterSeek({ paused, currentTime })) return;
      void media.play?.();
      log('ad-skip: resumed playback after the seek');
    } catch (error) {
      log(`ad-skip: could not resume playback (${String(error)})`);
    }
  };

  /**
   * Undo a seek that looks like it hit the real video's end instead of the ad's.
   *
   * The dangerous case (see looksLikeSeekOvershot): the ad UI lingered while the stream had
   * already switched, so `duration` was the content's length and the seek parked the content at
   * its end. A normally skipped ad leaves the content near 0, so a position at ≥95 % of the
   * duration (within 2 s of the end) when the ad state clears is treated as a misfire: the
   * position recorded before the seek is restored, at most once per ad.
   */
  const rollbackSuspiciousSeek = (media: AdSkipMedia, position: number | null): void => {
    if (rolledBackThisAd || position === null || !Number.isFinite(position)) return;
    const currentTime = Number(media.currentTime);
    const duration = Number(media.duration);
    if (!looksLikeSeekOvershot({ currentTime, duration })) return;
    rolledBackThisAd = true;
    try {
      media.currentTime = position;
      rollbacks += 1;
      log('ad-skip: seek 疑似越过正片，已回退');
    } catch (error) {
      log(`ad-skip: could not undo the seek (${String(error)})`);
    }
  };

  /**
   * The ad UI is still up but the media changed: restore and wait for the ad state to clear.
   *
   * This is the "ad ended, only the stream changed" guard: re-applying while the stale ad UI is
   * still visible would put the real video back at 16×. Waiting means one ad may go unhandled —
   * the safe direction.
   */
  const boundary = (): void => {
    endSession();
    rearmRequired = true;
    log('ad-skip: media changed while the ad UI was up; waiting for the ad state to clear');
  };

  /**
   * Restore first, on every entry point.
   *
   * Returns true when the override was torn down. A media/src boundary while the ad UI is still
   * up leaves the runner waiting (`rearmRequired`); a plain ad end just idles it.
   */
  const restoreIfInvalid = (): boolean => {
    if (restore === null) return false;
    const invalid = overrideInvalidReason();
    if (invalid === null) return false;
    if (invalid === 'media' || invalid === 'src') {
      boundary();
      return true;
    }
    const media = restore.media;
    // Capture this ad's seek state before endSession() clears it.
    const seeked = seekSucceeded;
    const beforeSeek = positionBeforeSeek;
    endSession();
    rearmRequired = false;
    if (invalid === 'ad-end') {
      // Undo a seek that may have hit the content instead of the ad, then resume if the player
      // was left paused at the start (playAfterAd).
      if (seeked) rollbackSuspiciousSeek(media, beforeSeek);
      resumeIfPausedAtStart(media);
    }
    return true;
  };

  /** One check. With the ad state active it also schedules the next one. */
  function tick(): void {
    cancelPending();
    watching = false;
    if (stopped) return;

    // 1) Restore first: any condition that no longer holds tears the override down before the
    //    runner decides anything else.
    if (restoreIfInvalid()) return;

    if (!inScope() || !isAdActive(doc, dom)) {
      endSession();
      rearmRequired = false;
      return;
    }
    // A boundary was seen and the ad UI never cleared: stay off. No timer on purpose — the next
    // mutation (the ad UI going away) is what re-arms the runner.
    if (rearmRequired) return;

    const startedAt = sessionStartedAt ?? now();
    sessionStartedAt = startedAt;
    if (now() - startedAt >= watchdogMs) {
      stop('watch-limit');
      return;
    }

    // 2) Act: mute always; seek once when YouTube itself says the ad is skippable; otherwise
    //    (not skippable, or the seek failed) fall back to 16×.
    const media = findPlayerMedia(doc);
    let applied = false;
    let clicked = false;
    if (media) {
      beginOverride(media);
      if (muteAd(media)) applied = true;

      const visibleButton = findVisibleSkipButton(doc, dom);
      const seekable = visibleButton !== null && canSeekToAdEnd(media);
      if (seekable && !seekAttempted) {
        seekAttempted = true;
        const beforeSeek = Number(media.currentTime);
        if (Number.isFinite(beforeSeek)) positionBeforeSeek = beforeSeek;
        seekSucceeded = seekToAdEnd(media);
        if (seekSucceeded) {
          log('ad-skip: seeked to the end of the skippable ad');
        } else {
          log('ad-skip: falling back to 16x for this ad');
        }
      }

      // 16× only for an ad that is not skippable (or whose seek failed): after a successful seek
      // the player may already be showing the real video, which must never be sped up.
      if (!seekable || (seekAttempted && !seekSucceeded)) {
        if (speedUpAd(media)) applied = true;
      }

      // After a seek the player can be left paused at the start of the real video (the user
      // script's `playAfterAd`): resume it, both in the seek tick and on the checks that follow.
      if (seekSucceeded) resumeIfPausedAtStart(media);
    }

    // Auxiliary click, bounded per ad, only where the seek cannot be the mechanism (a player
    // without a usable `duration`, or no media element at all). The page ignores it today
    // (`isTrusted === false`), but it costs nothing and remains the only option there.
    if (!seekSucceeded && !isClickBudgetSpent(clicksThisAd, clicksPerAd)) {
      const button = findSkipButton(doc, dom);
      if (button) {
        try {
          options.click(button);
          clicksThisAd += 1;
          clicks += 1;
          clicked = true;
        } catch (error) {
          log(`ad-skip: click failed (${String(error)})`);
        }
      }
    }

    // One stat increment per ad, and only when something was actually done.
    if (!handledThisAd && (applied || clicked)) {
      handledThisAd = true;
      handled += 1;
      try {
        options.onHandled?.();
      } catch {
        // Stats are best-effort: a storage failure must not undo the override.
      }
    }

    schedule(intervalMs);
  }

  function notifyMutation(): void {
    if (stopped) return;
    // Restore first here too: the media element may have been replaced or its stream switched,
    // and the check below would otherwise only look at the (still stale) ad UI.
    restoreIfInvalid();
    // Ad finished (or out of scope): restore now instead of after the next interval.
    if (!inScope() || !isAdActive(doc, dom)) {
      endSession();
      rearmRequired = false;
      return;
    }
    if (rearmRequired) return;
    if (pending !== null) return; // a check is already queued
    if (sessionStartedAt === null) sessionStartedAt = now();
    schedule(firstDelayMs);
  }

  function notifyMediaMutation(): void {
    if (stopped || restore === null) return;
    if (mediaSrcOf(restore.media) === restore.src) return;
    // The stream changed while we were overriding it: restore at once, and only re-enter after
    // the ad state clears (see boundary()).
    if (inScope() && isAdActive(doc, dom)) {
      boundary();
      return;
    }
    endSession();
    rearmRequired = false;
  }

  return {
    start(): void {
      notifyMutation();
    },
    notifyMutation,
    notifyMediaMutation,
    tick,
    stop,
    stats(): AdSkipStats {
      return {
        handled,
        clicks,
        rollbacks,
        active: restore !== null,
        watching,
        stopped,
        reason,
      };
    },
  };
}

// ── Installer: arm/disarm as the kill switch changes ────────────────────────

export type AdSkipObserver = (doc: Document, onMutation: () => void) => () => void;

export type AdSkipInstallOptions = {
  doc: Document;
  /** The per-site kill switch. `false` restores the player and disconnects the observer. */
  isEnabled: () => boolean;
  /** One call per ad the runner acted on (site stats). */
  onHandled?: () => void;
  click?: (button: Element) => void;
  timer?: AdSkipTimer;
  now?: () => number;
  observe?: AdSkipObserver;
  observeMedia?: AdSkipMediaObserver;
  log?: (message: string) => void;
};

export type AdSkipHandle = {
  /** Re-evaluate the kill switch: arm or disarm. Safe to call often; cheap when unchanged. */
  sync: () => void;
  /** Permanent teardown; restores the media. */
  stop: () => void;
};

/**
 * Create the runner for this document.
 *
 * Always on for a YouTube watch page; the only reasons not to arm are the top-frame gate (the
 * player lives in the top document) and the per-site kill switch, which `sync()` re-evaluates.
 */
export function installAdSkip(options: AdSkipInstallOptions): AdSkipHandle {
  const noop: AdSkipHandle = { sync: () => {}, stop: () => {} };
  const doc = options.doc;
  // An ad iframe is not ours to drive: its <video> is not the page's player.
  if (!isTopDocument(doc)) return noop;

  const observe = options.observe ?? attachAdSkipObserver;
  let controller: AdSkipController | null = null;
  let disconnect: (() => void) | null = null;
  let stopped = false;

  const enabled = (): boolean => {
    if (stopped) return false;
    try {
      return options.isEnabled();
    } catch {
      return false;
    }
  };

  const disarm = (reason: string): void => {
    if (controller) {
      controller.stop(reason);
      controller = null;
    }
    if (disconnect) {
      try {
        disconnect();
      } catch {
        // A failing disconnect must not keep a reference (and a timer) alive.
      }
      disconnect = null;
    }
  };

  const sync = (): void => {
    if (stopped) return;
    if (!enabled()) {
      disarm('disabled');
      return;
    }
    if (controller) return;
    controller = createAdSkipController({
      doc,
      click: options.click ?? clickSkipButton,
      onHandled: options.onHandled,
      isEnabled: enabled,
      timer: options.timer,
      now: options.now,
      observeMedia: options.observeMedia,
      log: options.log,
    });
    try {
      disconnect = observe(doc, () => controller?.notifyMutation());
    } catch (error) {
      options.log?.(`ad-skip: could not observe the page (${String(error)})`);
    }
    controller.start();
    options.log?.('ad-skip: armed for ads');
  };

  sync();

  return {
    sync,
    stop(): void {
      stopped = true;
      disarm('stopped');
    },
  };
}

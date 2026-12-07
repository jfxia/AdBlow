import {
  AD_CHECK_INTERVAL_MS,
  AD_CLICKS_PER_AD,
  AD_COUNTDOWN_SELECTORS,
  AD_FIRST_CHECK_MS,
  AD_SHOWING_SELECTOR,
  AD_SKIP_SELECTORS,
  AD_SPEED_PLAYBACK_RATE,
  AD_SPEED_VOLUME,
  AD_WATCHDOG_MS,
  isClickBudgetSpent,
  isClickableSkipCandidate,
  isVisibleSkipControl,
  shouldRunAdSkip,
  type SkipCandidateShape,
  type SkipRect,
  type SkipStyle,
} from '../engine/adSkip.ts';

/**
 * YouTube `/watch` ad handling: speed the ad up and mute it, restore the player when it ends.
 *
 * Why not click-only: YouTube ignores synthetic (`isTrusted === false`) clicks, so 20 clicks on
 * the skip button did nothing (user-verified). `playbackRate` / `volume` are plain properties and
 * take effect on assignment, so they are the working mechanism; the click stays as a bounded
 * auxiliary attempt (two per ad) in case that ever changes.
 *
 * There is **no user switch**: the handler is always on for watch pages. Because there is no way
 * to opt out, the end detection is the tight part:
 *   - checks run every 150 ms while the ad state is active (no timer when it is not);
 *   - the document observer catches the ad UI / class changes, and a dedicated observer watches
 *     the video's `src` attribute — the "ad ended, only the stream changed" case;
 *   - every check restores first, then decides whether to (re-)apply;
 *   - after a media boundary (player element replaced / `src` changed) while the ad UI is still
 *     up, the runner does **not** re-apply until the ad state clears once, so a stale ad UI can
 *     never keep the real video at 16×;
 *   - a 5-minute watchdog restores and stops for the rest of the page load.
 *
 * Hard boundaries (product decisions, not limitations in the code):
 *   - `video.currentTime` is never written, `mute()` is never called, nothing is hidden and no
 *     request is intercepted: YouTube serves most in-stream ads server-side (SSAI) in the same
 *     stream as the video, so a seek skips the real content too, hiding the player takes the
 *     video with it, and blocking the player request keeps the player from starting.
 *   - The override only runs while **two independent signals** agree (ad flag AND visible ad UI),
 *     and the original playbackRate/volume are restored exactly.
 *   - Everything is injected (clock, timer, style/box readers, click, observers) so the runner is
 *     testable under jsdom without real waiting.
 */

/** The media properties the runner changes. Kept structural so tests can pass a plain object. */
export type AdSkipMedia = {
  playbackRate: number;
  volume: number;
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
  /** The applied override, with the values it replaced and the src it was applied to. */
  let restore: {
    media: AdSkipMedia;
    playbackRate: number;
    volume: number;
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
    const { media, playbackRate, volume } = restore;
    restore = null;
    try {
      media.playbackRate = playbackRate;
      media.volume = volume;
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
   * volume that belongs to an ad which is no longer there.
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
   * Apply speed + mute, remembering the originals once per ad.
   *
   * Re-applied on every check on purpose: the player handles its own rate/volume and can write
   * them back at any time; re-asserting is what keeps the override effective.
   */
  const applyMedia = (): boolean => {
    const media = findPlayerMedia(doc);
    if (!media) return false;
    if (restore !== null && restore.media !== media) return false;
    if (restore === null) {
      restore = {
        media,
        playbackRate: readMediaNumber(media, 'playbackRate', 1),
        volume: readMediaNumber(media, 'volume', 1),
        src: mediaSrcOf(media),
      };
      try {
        mediaDisconnect = observeMedia(media, () => notifyMediaMutation());
      } catch (error) {
        log(`ad-skip: could not watch the video src (${String(error)})`);
        mediaDisconnect = null;
      }
      log(
        `ad-skip: overriding the ad (${AD_SPEED_PLAYBACK_RATE}x, volume ${AD_SPEED_VOLUME}; ` +
          `original ${restore.playbackRate}x / ${restore.volume})`,
      );
    }
    try {
      media.playbackRate = AD_SPEED_PLAYBACK_RATE;
      media.volume = AD_SPEED_VOLUME;
      return true;
    } catch (error) {
      log(`ad-skip: could not change the player (${String(error)})`);
      return false;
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
    } else {
      endSession();
      rearmRequired = false;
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

    const applied = applyMedia();

    // Auxiliary attempt, bounded per ad: the page ignores it today (isTrusted === false).
    let clicked = false;
    if (!isClickBudgetSpent(clicksThisAd, clicksPerAd)) {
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
      return { handled, clicks, active: restore !== null, watching, stopped, reason };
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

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
 * Hard boundaries (product decisions, not limitations in the code):
 *   - `video.currentTime` is never written, `mute()` is never called, nothing is hidden and no
 *     request is intercepted: YouTube serves most in-stream ads server-side (SSAI) in the same
 *     stream as the video, so a seek skips the real content too, hiding the player takes the
 *     video with it, and blocking the player request keeps the player from starting.
 *   - The override only runs while **two independent signals** agree (ad flag AND visible ad UI),
 *     and the original playbackRate/volume are restored exactly as soon as the ad state ends.
 *     That is what keeps the real video from being sped past or muted.
 *   - Everything is injected (clock, timer, style/box readers, click, observer) so the runner is
 *     testable under jsdom without real waiting.
 */

/** The media properties the runner changes. Kept structural so tests can pass a plain object. */
export type AdSkipMedia = {
  playbackRate: number;
  volume: number;
};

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

export type AdSkipControllerOptions = {
  /** The document whose player is watched. Its `location` also drives the scope gate. */
  doc: Document;
  /** Performs the auxiliary click; separate so tests can record instead of clicking. */
  click: (button: Element) => void;
  /** Called once per ad the runner actually acted on — the site-stats hook. */
  onHandled?: () => void;
  /**
   * Extra gate (the global switch and the per-site kill switch). `false` means idle: the media is
   * restored, timers are cancelled, but the runner is not stopped for good.
   */
  isEnabled?: () => boolean;
  timer?: AdSkipTimer;
  now?: () => number;
  intervalMs?: number;
  firstDelayMs?: number;
  watchdogMs?: number;
  clicksPerAd?: number;
  dom?: AdSkipDomContext;
  log?: (message: string) => void;
};

export interface AdSkipController {
  /** Initial look: starts watching only if the ad state is already active. */
  start(): void;
  /** Feed a DOM mutation; cheap while idle, and restores the media when the ad is gone. */
  notifyMutation(): void;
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

/**
 * The visible skip control, disabled or not — the ad-state signal only needs to see it.
 */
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

/** Read a numeric media property, tolerating an environment without it. */
function readMediaNumber(media: AdSkipMedia, key: keyof AdSkipMedia, fallback: number): number {
  try {
    const value = Number(media[key]);
    return Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * One page, one runner.
 *
 * States: idle (no ad state), active (two signals agree, a check is scheduled and the media
 * override applied), stopped (watchdog fired, or the caller stopped it). The scope gate and the
 * switch are re-evaluated on every entry point, so a single-page navigation away from `/watch` or
 * turning the switch off restores the player and idles the runner without a new document.
 */
export function createAdSkipController(options: AdSkipControllerOptions): AdSkipController {
  const doc = options.doc;
  const timer = options.timer ?? defaultTimer;
  const now = options.now ?? (() => Date.now());
  const intervalMs = Math.max(1, options.intervalMs ?? AD_CHECK_INTERVAL_MS);
  const firstDelayMs = Math.max(0, options.firstDelayMs ?? AD_FIRST_CHECK_MS);
  const watchdogMs = Math.max(1, options.watchdogMs ?? AD_WATCHDOG_MS);
  const clicksPerAd = Math.max(0, options.clicksPerAd ?? AD_CLICKS_PER_AD);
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
  /** The applied override, with the values it replaced. */
  let restore: { media: AdSkipMedia; playbackRate: number; volume: number } | null = null;

  /** Host + path + switch. Never throws. */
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

  /** Put the player back exactly as it was. Idempotent and never throws. */
  const restoreMedia = (): void => {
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

  /** The ad state ended: restore, forget this ad's counters, stay armed for the next one. */
  const endSession = (): void => {
    watching = false;
    sessionStartedAt = null;
    clicksThisAd = 0;
    handledThisAd = false;
    cancelPending();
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
   * Apply speed + mute, remembering the originals once per ad.
   *
   * Re-applied on every check on purpose: the player handles its own rate/volume and can write
   * them back at any time; re-asserting is what keeps the override effective.
   */
  const applyMedia = (): boolean => {
    const media = findPlayerMedia(doc);
    if (!media) return false;
    // The player element can be replaced mid-ad: restore the old element, then record the new one.
    if (restore !== null && restore.media !== media) restoreMedia();
    if (restore === null) {
      restore = {
        media,
        playbackRate: readMediaNumber(media, 'playbackRate', 1),
        volume: readMediaNumber(media, 'volume', 1),
      };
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

  /** One check. With the ad state active it also schedules the next one. */
  function tick(): void {
    cancelPending();
    watching = false;
    if (stopped) return;
    // Out of scope, switched off or no ad: restore and idle. Not a permanent stop — a later
    // mutation on a watch page (or re-enabling the switch) may arm it again.
    if (!inScope() || !isAdActive(doc, dom)) {
      endSession();
      return;
    }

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
    // Ad finished (or out of scope): restore now instead of after the next interval. This is the
    // ad-end path; the tick's own re-check is the fallback when no mutation arrives.
    if (!inScope() || !isAdActive(doc, dom)) {
      endSession();
      return;
    }
    if (pending !== null) return; // a check is already queued
    if (sessionStartedAt === null) sessionStartedAt = now();
    schedule(firstDelayMs);
  }

  return {
    start(): void {
      notifyMutation();
    },
    notifyMutation,
    tick,
    stop,
    stats(): AdSkipStats {
      return { handled, clicks, active: restore !== null, watching, stopped, reason };
    },
  };
}

// ── Installer: arm/disarm as the switch changes ─────────────────────────────

export type AdSkipObserver = (doc: Document, onMutation: () => void) => () => void;

export type AdSkipInstallOptions = {
  doc: Document;
  /** Both gates in one answer: the global switch is on **and** the site is not disabled. */
  isEnabled: () => boolean;
  /** One call per ad the runner acted on (site stats). */
  onHandled?: () => void;
  click?: (button: Element) => void;
  timer?: AdSkipTimer;
  now?: () => number;
  observe?: AdSkipObserver;
  log?: (message: string) => void;
};

export type AdSkipHandle = {
  /** Re-evaluate the switch: arm or disarm. Safe to call often; cheap when nothing changes. */
  sync: () => void;
  /** Permanent teardown; restores the media. */
  stop: () => void;
};

/**
 * Create the runner only when it is enabled.
 *
 * The switch is the reason this is separate from the controller: while it is off there must be no
 * observer, no click and no property change at all. A page loaded with the switch off therefore
 * pays nothing, and toggling the switch (or the per-site kill switch) is handled by `sync()`.
 */
export function installAdSkip(options: AdSkipInstallOptions): AdSkipHandle {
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
      doc: options.doc,
      click: options.click ?? clickSkipButton,
      onHandled: options.onHandled,
      isEnabled: enabled,
      timer: options.timer,
      now: options.now,
      log: options.log,
    });
    try {
      disconnect = observe(options.doc, () => controller?.notifyMutation());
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

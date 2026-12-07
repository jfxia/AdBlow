import {
  AD_OVERLAY_SELECTOR,
  AD_SHOWING_SELECTOR,
  AD_SKIP_FIRST_DELAY_MS,
  AD_SKIP_INTERVAL_MS,
  AD_SKIP_MAX_CLICKS,
  AD_SKIP_MAX_WATCH_MS,
  AD_SKIP_REPEAT_MS,
  AD_SKIP_SELECTORS,
  isClickableSkipCandidate,
  isClickLimitReached,
  shouldRunAdSkip,
  type SkipCandidateShape,
  type SkipRect,
  type SkipStyle,
} from '../engine/adSkip.ts';

/**
 * In-player ad skip on YouTube `/watch`: find the page's own skip button and click it.
 *
 * The click is the **only** page mutation. `video.currentTime` is never written, `mute()` is
 * never called, nothing is hidden, and no request is intercepted: YouTube serves most
 * in-stream ads server-side (SSAI), in the same stream as the video, so touching the timeline
 * skips the real content with the ad and blocking the player request keeps the player from
 * starting. Those are product decisions, not oversights — see engine/adSkip.ts.
 *
 * Lifetime: no permanent poll. A document-wide observer watches for the ad state
 * (`#movie_player.ad-showing` / `.ytp-ad-player-overlay`); only while it is present does a
 * short-interval timer run, and the timer is cleared the moment the ad state goes away. As a
 * second line of defence a single watch period is capped (AD_SKIP_MAX_WATCH_MS), so a flag the
 * page forgets to remove still cannot keep a timer alive.
 * Everything is injectable (clock, timer, style/box readers) so the runner is testable under
 * jsdom without real waiting.
 */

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
  /** Successful clicks (the caller also counts each one into the site stats). */
  clicks: number;
  /** A check is currently scheduled, i.e. an ad is on screen. */
  watching: boolean;
  stopped: boolean;
  reason: string;
};

export type AdSkipControllerOptions = {
  /** The document whose player is watched. Its `location` also drives the scope gate. */
  doc: Document;
  /** Performs the click; separate so tests can record instead of clicking. */
  click: (button: Element) => void;
  /** Called after every successful click — the site-stats hook. */
  onSkip?: (button: Element) => void;
  /**
   * Extra gate (the per-site kill switch). `false` means idle: timers are cancelled, but the
   * runner is not stopped for good, so re-enabling the site re-arms it.
   */
  isEnabled?: () => boolean;
  timer?: AdSkipTimer;
  now?: () => number;
  intervalMs?: number;
  firstDelayMs?: number;
  repeatMs?: number;
  maxClicks?: number;
  /** Hard cap on one continuous watch period (see AD_SKIP_MAX_WATCH_MS). */
  maxWatchMs?: number;
  dom?: AdSkipDomContext;
  log?: (message: string) => void;
};

export interface AdSkipController {
  /** Initial look: starts watching only if an ad is already on screen. */
  start(): void;
  /** Feed a DOM mutation; cheap while idle, and cancels the timer when the ad is gone. */
  notifyMutation(): void;
  /** One check (also used by tests). */
  tick(): void;
  /** Stop permanently; safe to call repeatedly. */
  stop(reason: string): void;
  stats(): AdSkipStats;
}

/** Is the player reporting an ad right now? */
export function isAdPlaying(doc: Document): boolean {
  try {
    return (
      doc.querySelector(AD_SHOWING_SELECTOR) !== null ||
      doc.querySelector(AD_OVERLAY_SELECTOR) !== null
    );
  } catch {
    return false;
  }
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

/** Read one element's shape for the pure decision (engine/adSkip.ts). */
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

/**
 * The button to click: the first candidate of the highest-priority selector that is visible
 * and enabled. Null when the ad is not skippable (or its button is not rendered yet).
 */
export function findSkipButton(doc: Document, ctx: AdSkipDomContext = {}): Element | null {
  for (const selector of AD_SKIP_SELECTORS) {
    let matches: Element[];
    try {
      matches = Array.from(doc.querySelectorAll(selector));
    } catch {
      // A malformed selector must not take the whole pass down.
      continue;
    }
    for (const el of matches) {
      if (isClickableSkipCandidate(skipCandidateShape(el, ctx))) return el;
    }
  }
  return null;
}

/**
 * Click the page's own control.
 *
 * `click()` keeps the page's own handler in charge (it is the very event a user produces);
 * the dispatch fallback covers non-HTMLElement nodes. Nothing else is touched — no
 * `currentTime`, no `mute()`, no style writes.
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
 * `attributes` + `attributeFilter: ['class']` is required: `#movie_player.ad-showing` is a
 * class change and raises no childList record, so a childList-only observer would start the
 * timer only when some unrelated node happened to be inserted.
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
 * One page, one runner.
 *
 * States: idle (no ad), watching (an ad is on screen, a check is scheduled), stopped (click
 * budget or watch cap reached). The scope gate is re-evaluated on every entry point, so a
 * single-page navigation away from `/watch` (or the per-site kill switch) idles the runner
 * without needing a new document.
 */
export function createAdSkipController(options: AdSkipControllerOptions): AdSkipController {
  const doc = options.doc;
  const timer = options.timer ?? defaultTimer;
  const now = options.now ?? (() => Date.now());
  const intervalMs = Math.max(1, options.intervalMs ?? AD_SKIP_INTERVAL_MS);
  const firstDelayMs = Math.max(0, options.firstDelayMs ?? AD_SKIP_FIRST_DELAY_MS);
  const repeatMs = Math.max(0, options.repeatMs ?? AD_SKIP_REPEAT_MS);
  const maxClicks = Math.max(1, options.maxClicks ?? AD_SKIP_MAX_CLICKS);
  const maxWatchMs = Math.max(1, options.maxWatchMs ?? AD_SKIP_MAX_WATCH_MS);
  const dom = options.dom ?? {};
  const log = options.log ?? (() => {});

  let clicks = 0;
  let watching = false;
  let stopped = false;
  let reason = 'running';
  let pending: unknown | null = null;
  /** When the current continuous watch period began (see AD_SKIP_MAX_WATCH_MS). */
  let watchStartedAt: number | null = null;
  /** Last click time per element, so one button cannot be clicked twice in a row. */
  const clickedAt = new Map<Element, number>();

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
      // A failing gate must not turn into a click.
      return false;
    }
  };

  const cancelPending = (): void => {
    if (pending === null) return;
    timer.clear(pending);
    pending = null;
  };

  /** No ad (or out of scope): stop the timer but stay armed for a later ad. */
  const idle = (): void => {
    watching = false;
    watchStartedAt = null;
    cancelPending();
  };

  const stop = (nextReason: string): void => {
    if (stopped) return;
    stopped = true;
    reason = nextReason;
    idle();
    log(`ad-skip stopped (${nextReason}); clicks=${clicks}`);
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

  /** Forget elements that left the document: a re-inserted node counts as a new button. */
  const pruneClicked = (): void => {
    for (const el of clickedAt.keys()) {
      if (!el.isConnected) clickedAt.delete(el);
    }
  };

  /** Click the current button unless this element was just clicked. */
  const clickOnce = (): void => {
    const button = findSkipButton(doc, dom);
    if (!button) return;
    const at = now();
    const previous = clickedAt.get(button);
    if (previous !== undefined && at - previous < repeatMs) {
      log('ad-skip: skip button was just clicked; not clicking it again yet');
      return;
    }
    try {
      options.click(button);
    } catch (error) {
      // Never let a page-side failure escape into the mutation callback.
      log(`ad-skip click failed (${String(error)}); not retrying this tick`);
      return;
    }
    clickedAt.set(button, at);
    clicks += 1;
    log(`ad-skip: clicked the page's skip button (${clicks}/${maxClicks})`);
    try {
      options.onSkip?.(button);
    } catch {
      // Stats are best-effort: a storage failure must not undo the click.
    }
  };

  /** One check. With an ad on screen it also schedules the next one. */
  function tick(): void {
    cancelPending();
    watching = false;
    if (stopped) return;
    // Out of scope or no ad: drop the timer. Not a permanent stop — a later mutation on a
    // watch page (or a re-enabled site) may arm it again.
    if (!inScope() || !isAdPlaying(doc)) {
      idle();
      return;
    }

    // Safety valve: a flag the page forgot to remove must not keep a timer alive forever.
    const startedAt = watchStartedAt ?? now();
    watchStartedAt = startedAt;
    if (now() - startedAt >= maxWatchMs) {
      stop('watch-limit');
      return;
    }

    pruneClicked();
    clickOnce();
    if (isClickLimitReached(clicks, maxClicks)) {
      stop('click-limit');
      return;
    }
    schedule(intervalMs);
  }

  function notifyMutation(): void {
    if (stopped) return;
    // Ad finished (or the page left scope): clear the timer now instead of after the next
    // interval. This is the ad-end path; the tick's own re-check is the fallback.
    if (!inScope() || !isAdPlaying(doc)) {
      idle();
      return;
    }
    if (pending !== null) return; // a check is already queued
    if (watchStartedAt === null) watchStartedAt = now();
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
      return { clicks, watching, stopped, reason };
    },
  };
}

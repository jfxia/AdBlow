import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  attachAdSkipMediaObserver,
  attachAdSkipObserver,
  clickSkipButton,
  createAdSkipController,
  findPlayerMedia,
  findSkipButton,
  findVisibleAdCountdown,
  findVisibleSkipButton,
  installAdSkip,
  isAdActive,
  isTopDocument,
  type AdSkipControllerOptions,
  type AdSkipDomContext,
  type AdSkipObserver,
  type AdSkipTimer,
} from '../../src/content/adSkip.ts';
import {
  isHidden,
  judgeElement,
  selectorsFrom,
  sweep,
  type JudgeOptions,
} from '../../src/content/engine.ts';
import {
  AD_CLICKS_PER_AD,
  AD_SPEED_PLAYBACK_RATE,
  AD_SPEED_VOLUME,
  AD_WATCHDOG_MS,
  isPlayerUiProtected,
} from '../../src/engine/adSkip.ts';

// DOM + timer side of the watch-page ad handling, under jsdom with a fake clock: no test waits.
//
// The mechanism is playbackRate/volume, not clicking: YouTube ignores synthetic (isTrusted ===
// false) clicks, which is why the click is only a bounded auxiliary attempt. Styles and boxes are
// injected because jsdom performs no layout; the player's currentTime/muted are read to prove the
// override never spills over (no seek, no mute()).

const WATCH = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

const VISIBLE: AdSkipDomContext = {
  styleOf: () => ({ display: 'block', visibility: 'visible' }),
  rectOf: () => ({ width: 120, height: 36 }),
};

/** Deterministic clock + timer fleet: `advance` runs everything due, in order. */
function fakeClock(): {
  timer: AdSkipTimer;
  now: () => number;
  pending: () => number;
  advance: (ms: number) => void;
} {
  let time = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => time,
    timer: {
      set(fn, ms) {
        const id = nextId;
        nextId += 1;
        timers.set(id, { at: time + ms, fn });
        return id;
      },
      clear(handle) {
        timers.delete(handle as number);
      },
    },
    pending: () => timers.size,
    advance(ms) {
      const target = time + ms;
      for (;;) {
        let dueId: number | null = null;
        let dueAt = Number.POSITIVE_INFINITY;
        for (const [id, entry] of timers) {
          // Earlier deadline first; ties keep insertion order (Map iteration order).
          if (entry.at <= target && entry.at < dueAt) {
            dueId = id;
            dueAt = entry.at;
          }
        }
        if (dueId === null) break;
        const entry = timers.get(dueId)!;
        timers.delete(dueId);
        time = entry.at;
        entry.fn();
      }
      time = target;
    },
  };
}

type PlayerDoc = {
  doc: Document;
  player: HTMLElement;
  video: HTMLVideoElement;
  addSkipButton: (classes?: string) => HTMLButtonElement;
  addCountdown: (classes?: string) => HTMLElement;
  /** jsdom has no layout: give only this element a real box (the real visibility check). */
  giveBox: (el: Element) => void;
  startAd: () => void;
  endAd: () => void;
};

/** The parts of the watch page the feature touches: the player, its video and the ad flag. */
function playerDoc(url = WATCH): PlayerDoc {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="movie_player" class="html5-video-player"><video></video></div></body></html>',
    { url },
  );
  const doc = dom.window.document;
  const player = doc.getElementById('movie_player') as HTMLElement;
  const video = doc.querySelector('video') as HTMLVideoElement;
  const giveBox = (el: Element): void => {
    (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({
        width: 120,
        height: 36,
        top: 0,
        left: 0,
        right: 120,
        bottom: 36,
        x: 0,
        y: 0,
        toJSON() {},
      }) as DOMRect;
  };
  return {
    doc,
    player,
    video,
    giveBox,
    addSkipButton(classes = 'ytp-ad-skip-button-modern ytp-button') {
      const button = doc.createElement('button');
      button.className = classes;
      button.textContent = 'Skip ad';
      giveBox(button);
      player.appendChild(button);
      return button;
    },
    addCountdown(classes = 'ytp-ad-duration-remaining') {
      const badge = doc.createElement('div');
      badge.className = classes;
      badge.textContent = 'Ad · 0:15';
      giveBox(badge);
      player.appendChild(badge);
      return badge;
    },
    startAd() {
      player.classList.add('ad-showing');
    },
    endAd() {
      player.classList.remove('ad-showing');
    },
  };
}

function harness(d: PlayerDoc, options: Partial<AdSkipControllerOptions> = {}) {
  const clock = fakeClock();
  const clicks: Element[] = [];
  const handled: number[] = [];
  const controller = createAdSkipController({
    doc: d.doc,
    click: (button) => clicks.push(button),
    onHandled: () => handled.push(clock.now()),
    timer: clock.timer,
    now: clock.now,
    dom: VISIBLE,
    intervalMs: 150,
    firstDelayMs: 0,
    ...options,
  });
  return { clock, clicks, handled, controller };
}

/** An ad with both signals (the only state the runner is allowed to act on). */
function fullAd(d: PlayerDoc, kind: 'button' | 'countdown' | 'both' = 'both'): void {
  if (kind !== 'countdown') d.addSkipButton();
  if (kind !== 'button') d.addCountdown();
  d.startAd();
}

describe('adSkip DOM：生效条件（两个信号同时成立）', () => {
  it('ad-showing + 跳过按钮 → 加速到 16×、音量 0，并记录原值', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.equal(d.video.playbackRate, AD_SPEED_PLAYBACK_RATE);
    assert.equal(d.video.volume, AD_SPEED_VOLUME);
    assert.equal(h.controller.stats().handled, 1);
    assert.equal(h.controller.stats().active, true);
  });

  it('ad-showing + 广告倒计时（没有跳过按钮）→ 同样生效', () => {
    const d = playerDoc();
    fullAd(d, 'countdown');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.equal(d.video.playbackRate, 16);
    assert.equal(d.video.volume, 0);
    assert.equal(h.controller.stats().handled, 1);
  });

  it('只有 ad-showing、既没有按钮也没有倒计时 → 完全不动', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(5000);

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
    assert.equal(h.clicks.length, 0);
    assert.equal(h.handled.length, 0);
    assert.equal(h.clock.pending(), 0, '没有广告态时不应有定时器');
  });

  it('只有跳过按钮、没有 ad-showing → 完全不动', () => {
    const d = playerDoc();
    d.addSkipButton();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(5000);

    assert.equal(d.video.playbackRate, 1);
    assert.equal(d.video.volume, 1);
    assert.equal(h.clicks.length, 0);
    assert.equal(h.handled.length, 0);
  });

  it('只改播放器里的 video：页面上其它 video 不受影响', () => {
    const d = playerDoc();
    const preview = d.doc.createElement('video');
    d.doc.body.appendChild(preview);
    preview.playbackRate = 0.75;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.equal(d.video.playbackRate, 16);
    assert.equal(preview.playbackRate, 0.75, '页面上的其它 video 被加速了');
  });

  it('isAdActive：两个信号缺一不可', () => {
    const d = playerDoc();
    assert.equal(isAdActive(d.doc, VISIBLE), false);
    d.addSkipButton();
    assert.equal(isAdActive(d.doc, VISIBLE), false, '只有按钮不算广告态');
    d.startAd();
    assert.equal(isAdActive(d.doc, VISIBLE), true);
    d.endAd();
    assert.equal(isAdActive(d.doc, VISIBLE), false, '只有 ad-showing 不算广告态');
  });
});

describe('adSkip DOM：广告结束后精确还原', () => {
  it('mutation 路径：非默认原值（0.5× / 0.3）被精确还原', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);

    d.endAd();
    h.controller.notifyMutation();

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
    assert.equal(h.controller.stats().active, false);
    assert.equal(h.clock.pending(), 0, '广告结束后仍留着定时器');
  });

  it('没有 mutation 时，150 ms 后的下一次复核也会还原', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    d.endAd();
    h.clock.advance(150);

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
    assert.equal(h.clock.pending(), 0);
    assert.equal(h.controller.stats().watching, false);
  });

  it('广告 UI 消失后一次复核（150 ms）内还原', () => {
    const d = playerDoc();
    const button = d.addSkipButton();
    const badge = d.addCountdown();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);

    button.remove();
    badge.remove();
    // No notifyMutation on purpose: the 150 ms check alone must restore.
    h.clock.advance(150);

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
    assert.equal(h.controller.stats().active, false);
    assert.equal(h.clock.pending(), 0);
  });

  it('页面把 playbackRate / volume 改回默认 → 下一次复核重新压回 16× / 0', () => {
    const d = playerDoc();
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    d.video.playbackRate = 1;
    d.video.volume = 1;
    h.clock.advance(150);

    assert.equal(d.video.playbackRate, 16);
    assert.equal(d.video.volume, 0);
  });

  it('广告结束后不再改属性（我们把播放器还回去后就不再碰它）', () => {
    const d = playerDoc();
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    d.endAd();
    h.controller.notifyMutation();
    d.video.playbackRate = 2;
    d.video.volume = 0.6;
    h.clock.advance(10_000);

    assert.equal(d.video.playbackRate, 2);
    assert.equal(d.video.volume, 0.6);
  });

  it('播放器换了 video 元素：旧元素精确还原，广告态清空后才接管新元素', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    const old = d.video;
    const fresh = d.doc.createElement('video') as HTMLVideoElement;
    old.replaceWith(fresh);

    h.clock.advance(150);

    assert.equal(old.playbackRate, 0.5, '旧播放器没有被还原');
    assert.equal(old.volume, 0.3, '旧播放器的音量没有被还原');
    assert.equal(fresh.playbackRate, 1, '新元素在广告态清空前不得被加速');

    // A media boundary requires the ad state to clear once; the next ad may then be handled.
    d.endAd();
    h.controller.notifyMutation();
    d.startAd();
    h.controller.notifyMutation();
    h.clock.advance(0);

    assert.equal(fresh.playbackRate, 16);
    assert.equal(fresh.volume, 0);
  });
});

describe('adSkip DOM：video.src 变化（广告结束只换源的兜底）', () => {
  it('只有 src 变化时立即还原，不等广告 UI 消失', () => {
    const d = playerDoc();
    d.video.setAttribute('src', 'ad.mp4');
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);

    d.video.setAttribute('src', 'content.mp4');
    // The dedicated media observer calls this; no ad-UI change happened.
    h.controller.notifyMediaMutation();

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
    assert.equal(h.controller.stats().active, false);
  });

  it('src 变化但广告 UI 仍在：不重新加速，直到广告态清空后重新出现', () => {
    const d = playerDoc();
    d.video.setAttribute('src', 'ad.mp4');
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    d.video.setAttribute('src', 'content.mp4');
    h.controller.notifyMediaMutation();

    // Stale ad UI: the runner must stay off (no re-apply), no matter how many checks pass.
    h.clock.advance(5000);
    assert.equal(d.video.playbackRate, 0.5, '广告态未清空就重新加速了');
    assert.equal(d.video.volume, 0.3);

    // The ad state clears, then the next ad may be handled.
    d.endAd();
    h.controller.notifyMutation();
    h.clock.advance(150);
    assert.equal(d.video.playbackRate, 0.5);

    d.startAd();
    h.controller.notifyMutation();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);
    assert.equal(d.video.volume, 0);
  });

  it('真实 src 观察器：改 src 属性会自动还原（不需要手动通知）', async () => {
    const d = playerDoc();
    d.video.setAttribute('src', 'ad.mp4');
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);

    d.video.setAttribute('src', 'content.mp4');
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
  });

  it('attachAdSkipMediaObserver 只观察 src：改 class 不触发', async () => {
    const d = playerDoc();
    let fired = 0;
    const disconnect = attachAdSkipMediaObserver(d.video as never, () => {
      fired += 1;
    });

    d.video.className = 'changed';
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fired, 0, '非 src 变化不应触发');

    d.video.setAttribute('src', 'x.mp4');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fired, 1);
    disconnect();
  });
});

describe('adSkip DOM：点击（仅辅助，每条广告最多 2 次）', () => {
  it('广告期间最多点 2 次，超出的复核不再点击', () => {
    const d = playerDoc();
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    h.clock.advance(150);
    h.clock.advance(150);
    h.clock.advance(150);

    assert.equal(h.clicks.length, AD_CLICKS_PER_AD);
    assert.equal(h.controller.stats().clicks, 2);
  });

  it('点击是页面自己的 click 事件，且不写 currentTime、不 mute、不改样式', () => {
    const d = playerDoc();
    const button = d.addSkipButton();
    let pageClicks = 0;
    button.addEventListener('click', () => {
      pageClicks += 1;
    });
    d.video.currentTime = 12;
    d.startAd();
    const h = harness(d, { click: clickSkipButton });

    h.controller.start();
    h.clock.advance(0);

    assert.equal(pageClicks, 1, '页面自己的点击处理没有被触发');
    assert.equal(d.video.currentTime, 12, '时间轴被改动了');
    assert.equal(d.video.muted, false, '视频被 mute 了');
    assert.equal(button.getAttribute('style'), null, '按钮被我们改了样式');
    assert.equal(d.doc.querySelectorAll('[data-adblow-hidden]').length, 0, '有元素被隐藏了');
  });

  it('没有 video 元素时：只点击，不改任何属性，仍计一条广告', () => {
    const d = playerDoc();
    d.video.remove();
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.equal(h.clicks.length, 1);
    assert.equal(h.handled.length, 1);
    assert.equal(findPlayerMedia(d.doc), null);
  });
});

describe('adSkip DOM：安装条件（无开关，默认生效）', () => {
  function installHarness(d: Document, siteDisabled = false) {
    const clock = fakeClock();
    const clicks: Element[] = [];
    const handled: number[] = [];
    let observed = 0;
    let disconnected = 0;
    let disabled = siteDisabled;
    const observe: AdSkipObserver = () => {
      observed += 1;
      return () => {
        disconnected += 1;
      };
    };
    const handle = installAdSkip({
      doc: d,
      isEnabled: () => !disabled,
      onHandled: () => handled.push(clock.now()),
      click: (button) => clicks.push(button),
      observe,
      timer: clock.timer,
      now: clock.now,
    });
    return {
      clock,
      clicks,
      handled,
      handle,
      stats: () => ({ observed, disconnected }),
      setSiteDisabled: (on: boolean) => {
        disabled = on;
      },
    };
  }

  it('默认（没有任何存储/开关）就生效：安装即创建观察器，广告期间 16×/静音', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = installHarness(d.doc);

    assert.deepEqual(h.stats(), { observed: 1, disconnected: 0 });
    h.clock.advance(0);

    assert.equal(d.video.playbackRate, 16);
    assert.equal(d.video.volume, 0);
    assert.equal(h.handled.length, 1);
  });

  it('站点被关闭 → 完全不安装、不改属性；重新开启 → 安装并生效', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = installHarness(d.doc, true);

    assert.deepEqual(h.stats(), { observed: 0, disconnected: 0 });
    h.clock.advance(10_000);
    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);
    assert.equal(h.clicks.length, 0);

    h.setSiteDisabled(false);
    h.handle.sync();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);
  });

  it('运行中站点被关闭 → 还原并断开观察器', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = installHarness(d.doc);

    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);

    h.setSiteDisabled(true);
    h.handle.sync();
    assert.deepEqual(h.stats(), { observed: 1, disconnected: 1 });
    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(d.video.volume, 0.3);

    const clicksAtDisable = h.clicks.length;
    h.clock.advance(10_000);
    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(h.clicks.length, clicksAtDisable, '关闭后不应再点击');
  });

  it('只有顶层文档才安装：iframe 文档不创建观察器、不改属性', () => {
    const top = playerDoc();
    // Real iframe document: `defaultView.top` is the parent, so the installer must bail.
    const frame = top.doc.createElement('iframe');
    top.doc.body.appendChild(frame);
    const inner = frame.contentDocument;
    assert.ok(inner, 'jsdom 没有给出 iframe 文档');
    assert.equal(isTopDocument(inner), false);
    assert.equal(isTopDocument(top.doc), true);

    const player = inner.createElement('div');
    player.id = 'movie_player';
    player.className = 'html5-video-player ad-showing';
    const video = inner.createElement('video');
    player.appendChild(video);
    const button = inner.createElement('button');
    button.className = 'ytp-ad-skip-button-modern';
    player.appendChild(button);
    inner.body.appendChild(player);

    const h = installHarness(inner);
    assert.deepEqual(h.stats(), { observed: 0, disconnected: 0 });
    h.clock.advance(10_000);
    assert.equal(video.playbackRate, 1, 'iframe 里的视频被改动了');
    assert.equal(h.clicks.length, 0);
  });
});

describe('adSkip DOM：看门狗与计数', () => {
  it('连续广告态满 5 分钟 → 强制还原并停掉', () => {
    const d = playerDoc();
    d.video.playbackRate = 0.5;
    d.video.volume = 0.3;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(d.video.playbackRate, 16);

    h.clock.advance(AD_WATCHDOG_MS);

    const stats = h.controller.stats();
    assert.equal(stats.stopped, true);
    assert.equal(stats.reason, 'watch-limit');
    assert.equal(d.video.playbackRate, 0.5, '看门狗没有还原播放速度');
    assert.equal(d.video.volume, 0.3, '看门狗没有还原音量');
    assert.equal(h.clock.pending(), 0);
    assert.equal(stats.handled, 1);

    // Still stopped: no more overrides or clicks.
    d.startAd();
    h.clock.advance(10_000);
    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(h.clicks.length, 2, '看门狗之后不应再点击');
  });

  it('一条广告只计一次数（多次复核、两次点击都只算一条）', () => {
    const d = playerDoc();
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(5000);

    assert.equal(h.controller.stats().clicks, 2);
    assert.equal(h.handled.length, 1, '一条广告被计了多次');
    assert.equal(h.controller.stats().handled, 1);
  });

  it('下一条广告再计一次', () => {
    const d = playerDoc();
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(h.handled.length, 1);

    d.endAd();
    h.controller.notifyMutation();
    d.startAd();
    h.controller.notifyMutation();
    h.clock.advance(0);

    assert.equal(h.handled.length, 2);
    assert.equal(h.controller.stats().clicks, 2, '每条广告各有自己的点击预算');
  });
});

describe('adSkip DOM：作用域', () => {
  it('/shorts 完全不启动（即使两个信号都在）', () => {
    const d = playerDoc('https://www.youtube.com/shorts/abc123');
    d.video.playbackRate = 0.5;
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(10_000);

    assert.equal(d.video.playbackRate, 0.5);
    assert.equal(h.clicks.length, 0);
    assert.equal(h.handled.length, 0);
    assert.equal(h.clock.pending(), 0);
    assert.equal(h.controller.stats().stopped, false, '只是不启动，不是永久停止');
  });

  it('首页完全不启动', () => {
    const d = playerDoc('https://www.youtube.com/');
    fullAd(d, 'button');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(10_000);

    assert.equal(d.video.playbackRate, 1);
    assert.equal(h.clicks.length, 0);
    assert.equal(h.clock.pending(), 0);
  });

  it('广告开始时 MutationObserver 自动接入（class 变化即可，不必等节点插入）', async () => {
    const d = playerDoc();
    d.addSkipButton();
    const h = harness(d);
    const disconnect = attachAdSkipObserver(d.doc, () => h.controller.notifyMutation());
    h.controller.start();
    assert.equal(d.video.playbackRate, 1);

    d.startAd(); // only an attribute change: `#movie_player.ad-showing`
    await new Promise((resolve) => setTimeout(resolve, 10));
    h.clock.advance(0);

    assert.equal(d.video.playbackRate, 16);
    disconnect();
  });
});

describe('adSkip DOM：DOM 查找', () => {
  it('findVisibleSkipButton 认得禁用但可见的按钮（广告信号）；findSkipButton 只认可点的', () => {
    const d = playerDoc();
    const button = d.addSkipButton();
    button.disabled = true;

    assert.equal(findVisibleSkipButton(d.doc, VISIBLE), button);
    assert.equal(findSkipButton(d.doc, VISIBLE), null);

    button.disabled = false;
    assert.equal(findSkipButton(d.doc, VISIBLE), button);
  });

  it('findVisibleAdCountdown 认出倒计时；不可见的倒计时不算', () => {
    const d = playerDoc();
    const badge = d.addCountdown();
    assert.equal(findVisibleAdCountdown(d.doc, VISIBLE), badge);
    assert.equal(
      findVisibleAdCountdown(d.doc, { ...VISIBLE, styleOf: () => ({ display: 'none' }) }),
      null,
    );
  });

  it('findPlayerMedia 只认播放器里的 video，不碰页面上的其它 video', () => {
    const d = playerDoc();
    const preview = d.doc.createElement('video');
    d.doc.body.appendChild(preview);

    assert.equal(findPlayerMedia(d.doc), d.video);
    d.video.remove();
    assert.equal(findPlayerMedia(d.doc), null);
    assert.equal(preview.isConnected, true);
  });
});

// The realistic watch-page structure (2026 YouTube): the skip control is deep inside the player,
// and every ancestor is ad-named. Without the protection measured below, the filter hides the
// player and all of it — the ad UI the runner needs as a signal included.
const REALISTIC_PLAYER = `<!doctype html><html><body>
  <div class="ad-slot">outside</div>
  <div id="movie_player" class="html5-video-player ad-showing">
    <video></video>
    <div class="video-ads ytp-ad-module">
      <div class="ytp-ad-player-overlay">
        <div class="ytp-ad-player-overlay-layout">
          <div class="ytp-ad-skip-button-slot">
            <div class="ytp-ad-skip-button-container">
              <button class="ytp-ad-skip-button-modern ytp-button">Skip ad</button>
            </div>
          </div>
          <div class="ytp-ad-player-overlay-instream-info">Ad</div>
        </div>
      </div>
    </div>
  </div>
</body></html>`;

const PLAYER_DESCENDANTS = [
  '.video-ads',
  '.ytp-ad-player-overlay',
  '.ytp-ad-player-overlay-layout',
  '.ytp-ad-skip-button-slot',
  '.ytp-ad-skip-button-container',
  'button.ytp-ad-skip-button-modern',
  '.ytp-ad-player-overlay-instream-info',
];

function judgeOptions(doc: Document): JudgeOptions {
  return {
    injected: () => true,
    host: doc.location.hostname,
    viewportArea: 1280 * 800,
    selectors: selectorsFrom([], []),
  };
}

function realisticDoc(url: string): Document {
  return new JSDOM(REALISTIC_PLAYER, { url }).window.document;
}

describe('adSkip DOM：播放器 UI 不被我们隐藏（否则没有广告信号）', () => {
  it('watch 页：播放器及其内部（含跳过按钮）一律不隐藏，播放器外的广告位照旧隐藏', () => {
    const doc = realisticDoc(WATCH);
    const options = judgeOptions(doc);
    sweep(doc.documentElement, options);

    const player = doc.querySelector('#movie_player')!;
    assert.equal(isHidden(player), false, '播放器被隐藏了');
    for (const selector of PLAYER_DESCENDANTS) {
      const el = doc.querySelector(selector);
      assert.ok(el, `结构缺少 ${selector}`);
      assert.equal(judgeElement(el, options), null, `${selector} 仍被判为广告`);
      assert.equal(isHidden(el), false, `${selector} 被隐藏了`);
    }

    // Control: the same naming outside the player is still blocked, so the guard is scoped.
    const outside = doc.querySelector('.ad-slot')!;
    assert.equal(isHidden(outside), true, '播放器外的广告位不再被隐藏（保护范围过宽）');
  });

  it('保护只在 watch 页：/shorts 与首页上同样的结构照旧被隐藏', () => {
    for (const url of ['https://www.youtube.com/shorts/abc123', 'https://www.youtube.com/']) {
      const doc = realisticDoc(url);
      sweep(doc.documentElement, judgeOptions(doc));
      const overlay = doc.querySelector('.ytp-ad-player-overlay')!;
      assert.equal(isHidden(overlay), true, `${url} 上播放器结构不再被隐藏`);
    }
  });

  it('isPlayerUiProtected：播放器自身与后代受保护，播放器外的不受保护', () => {
    const doc = realisticDoc(WATCH);
    assert.equal(isPlayerUiProtected(doc.querySelector('#movie_player')!), true);
    assert.equal(isPlayerUiProtected(doc.querySelector('button.ytp-ad-skip-button-modern')!), true);
    assert.equal(isPlayerUiProtected(doc.querySelector('.ad-slot')!), false);
    assert.equal(isPlayerUiProtected(doc.querySelector('.ytp-ad-player-overlay')!), true);
  });

  it('isPlayerUiProtected：作用域只到 YouTube 的 /watch，/shorts、首页与别的站点都不保护', () => {
    for (const url of [
      'https://www.youtube.com/shorts/abc123',
      'https://www.youtube.com/',
      'https://example.com/watch',
    ]) {
      const doc = realisticDoc(url);
      assert.equal(
        isPlayerUiProtected(doc.querySelector('button.ytp-ad-skip-button-modern')!),
        false,
        url,
      );
    }
  });
});

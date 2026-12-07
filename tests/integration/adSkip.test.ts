import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  attachAdSkipObserver,
  clickSkipButton,
  createAdSkipController,
  findSkipButton,
  isAdPlaying,
  type AdSkipControllerOptions,
  type AdSkipDomContext,
  type AdSkipTimer,
} from '../../src/content/adSkip.ts';
import {
  isHidden,
  judgeElement,
  selectorsFrom,
  sweep,
  type JudgeOptions,
} from '../../src/content/engine.ts';
import { AD_SKIP_MAX_CLICKS, isPlayerUiProtected } from '../../src/engine/adSkip.ts';

// DOM + timer side of the watch-page ad skip, under jsdom with a fake clock: no test waits
// for an ad. Styles and boxes are injected because jsdom performs no layout.
//
// The bound these tests encode (and the reason they assert it): the click is the only page
// mutation -- no `currentTime`, no `mute()`, nothing hidden. See engine/adSkip.ts.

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
  startAd: () => void;
  endAd: () => void;
};

/** The parts of the watch page the feature touches: a player, a video, and the ad flag. */
function playerDoc(url = WATCH): PlayerDoc {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="movie_player"><video></video></div></body></html>',
    { url },
  );
  const doc = dom.window.document;
  const player = doc.getElementById('movie_player') as HTMLElement;
  const video = doc.querySelector('video') as HTMLVideoElement;
  return {
    doc,
    player,
    video,
    addSkipButton(classes = 'ytp-ad-skip-button ytp-button') {
      const button = doc.createElement('button');
      button.className = classes;
      button.textContent = 'Skip ad';
      player.appendChild(button);
      return button;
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
  const controller = createAdSkipController({
    doc: d.doc,
    click: (button) => clicks.push(button),
    timer: clock.timer,
    now: clock.now,
    dom: VISIBLE,
    intervalMs: 500,
    firstDelayMs: 0,
    ...options,
  });
  return { clock, clicks, controller };
}

describe('adSkip DOM：点击', () => {
  it('跳过按钮出现 → 点击一次', () => {
    const d = playerDoc();
    const button = d.addSkipButton();
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.deepEqual(h.clicks, [button]);
    assert.equal(h.controller.stats().clicks, 1);
    // Still watching: the next ad may follow in the same break.
    assert.equal(h.controller.stats().watching, true);
  });

  it('按钮被移除后再次出现（下一条广告）→ 再点一次', () => {
    const d = playerDoc();
    const first = d.addSkipButton();
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.deepEqual(h.clicks, [first]);

    first.remove();
    const second = d.addSkipButton();
    h.clock.advance(500);

    assert.deepEqual(h.clicks, [first, second]);
  });

  it('同一个按钮在冷却期内不重复点击（防连点）', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    h.clock.advance(500);
    h.clock.advance(500);
    assert.equal(h.clicks.length, 1, '冷却期内连点了');
  });

  it('同一按钮过了冷却期可以再点（YouTube 会在一条广告里复用该节点）', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d, { repeatMs: 1000 });

    h.controller.start();
    h.clock.advance(0);
    h.clock.advance(1000); // exactly the cooldown
    assert.equal(h.clicks.length, 2);
  });

  it('选择器优先级：精确类优先于宽松兜底', () => {
    const d = playerDoc();
    // Inserted first, but the loose fallback and a different exact class must lose.
    const modern = d.addSkipButton('ytp-ad-skip-button-modern ytp-button');
    const legacy = d.addSkipButton('ytp-ad-skip-button ytp-button');
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.deepEqual(h.clicks, [legacy]);
    assert.notEqual(h.clicks[0], modern);
  });

  it('播放器用 .ytp-ad-player-overlay 表示广告时同样生效', () => {
    const d = playerDoc();
    d.addSkipButton();
    const overlay = d.doc.createElement('div');
    overlay.className = 'ytp-ad-player-overlay';
    d.player.appendChild(overlay);
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);

    assert.equal(h.clicks.length, 1);
  });

  it('点击是页面自己的 click 事件，且不写 currentTime、不 mute、不改样式、不隐藏任何元素', () => {
    const d = playerDoc();
    const button = d.addSkipButton('ytp-ad-skip-button ytp-button');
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
    assert.equal(d.video.muted, false, '视频被静音了');
    assert.equal(button.getAttribute('style'), null, '按钮被我们改了样式');
    assert.equal(d.doc.querySelectorAll('[data-adblow-hidden]').length, 0, '有元素被隐藏了');
  });
});

describe('adSkip DOM：不该点的情形', () => {
  it('不可跳过广告（没有按钮）：一个元素都不动、不抛异常', () => {
    const d = playerDoc();
    d.startAd();
    const h = harness(d);
    const before = d.doc.body.innerHTML;

    assert.doesNotThrow(() => {
      h.controller.start();
      h.clock.advance(5000);
    });
    assert.equal(h.clicks.length, 0);
    assert.equal(d.doc.body.innerHTML, before, 'DOM 被改动了');
  });

  it('按钮 display:none → 不点', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d, {
      dom: { ...VISIBLE, styleOf: () => ({ display: 'none' }) },
    });

    h.controller.start();
    h.clock.advance(2000);
    assert.equal(h.clicks.length, 0);
  });

  it('按钮零尺寸 → 不点', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d, {
      dom: { ...VISIBLE, rectOf: () => ({ width: 0, height: 36 }) },
    });

    h.controller.start();
    h.clock.advance(2000);
    assert.equal(h.clicks.length, 0);
  });

  it('按钮 disabled → 不点', () => {
    const d = playerDoc();
    const button = d.addSkipButton();
    button.disabled = true;
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(2000);
    assert.equal(h.clicks.length, 0);
  });

  it('广告状态不在（按钮即使可见）→ 不点，也不启动定时器', () => {
    const d = playerDoc();
    d.addSkipButton();
    const h = harness(d);

    h.controller.start();
    assert.equal(h.clock.pending(), 0, '没有广告时不应有定时器');
    h.clock.advance(5000);
    assert.equal(h.clicks.length, 0);
    assert.equal(h.controller.stats().watching, false);
  });

  it('/shorts 路径 → 完全不启动（即使广告状态为真、按钮可见）', () => {
    const d = playerDoc('https://www.youtube.com/shorts/abc123');
    d.addSkipButton();
    d.startAd();
    assert.equal(isAdPlaying(d.doc), true, '前提：广告状态确实为真');
    const h = harness(d);

    h.controller.start();
    h.clock.advance(5000);

    assert.equal(h.clicks.length, 0);
    assert.equal(h.clock.pending(), 0, '不应留下定时器');
    assert.equal(h.controller.stats().watching, false);
    assert.equal(h.controller.stats().stopped, false, '只是不启动，不是永久停止');
  });

  it('首页路径 → 完全不启动', () => {
    const d = playerDoc('https://www.youtube.com/');
    d.addSkipButton();
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(5000);

    assert.equal(h.clicks.length, 0);
    assert.equal(h.clock.pending(), 0);
  });

  it('站点被关闭（isEnabled=false）→ 不启动；重新开启后可以启动', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    let enabled = false;
    const h = harness(d, { isEnabled: () => enabled });

    h.controller.start();
    h.clock.advance(5000);
    assert.equal(h.clicks.length, 0);
    assert.equal(h.clock.pending(), 0, '站点关闭时应保持空闲');

    enabled = true;
    h.controller.notifyMutation();
    h.clock.advance(0);
    assert.equal(h.clicks.length, 1);
  });

  it('页面打开期间站点被关闭 → 不再点击', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    let enabled = true;
    const h = harness(d, { isEnabled: () => enabled, repeatMs: 0 });

    h.controller.start();
    h.clock.advance(0);
    assert.equal(h.clicks.length, 1);

    enabled = false;
    h.controller.notifyMutation();
    assert.equal(h.clock.pending(), 0, '关闭后应立刻撤掉排队的检查');
    h.clock.advance(5000);
    assert.equal(h.clicks.length, 1);
  });
});

describe('adSkip DOM：定时器与点击上限', () => {
  it('广告结束后定时器被清掉（mutation 路径，用假时钟验证）', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    assert.equal(h.clicks.length, 1);

    d.endAd();
    h.controller.notifyMutation();

    assert.equal(h.clock.pending(), 0, '广告结束后仍留着定时器');
    assert.equal(h.controller.stats().watching, false);
    h.clock.advance(5000);
    assert.equal(h.clicks.length, 1);
    assert.equal(h.clock.pending(), 0);
  });

  it('广告结束后即使没有 mutation，下一次检查也会自行停掉（不轮询）', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d);

    h.controller.start();
    h.clock.advance(0);
    d.endAd();

    h.clock.advance(500); // the scheduled check runs, sees no ad, does not reschedule
    assert.equal(h.clock.pending(), 0);
    assert.equal(h.controller.stats().watching, false);
    h.clock.advance(10_000);
    assert.equal(h.clock.pending(), 0);
  });

  it('达到点击上限 → 停止并记录，不再点击', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d, { maxClicks: 3, repeatMs: 0 });

    h.controller.start();
    h.clock.advance(0);
    h.clock.advance(500);
    h.clock.advance(500);

    assert.equal(h.clicks.length, 3);
    const stats = h.controller.stats();
    assert.equal(stats.stopped, true);
    assert.equal(stats.reason, 'click-limit');
    assert.equal(h.clock.pending(), 0, '停止后仍有定时器');

    // A page that keeps inserting buttons must not be clicked after the cap.
    d.addSkipButton();
    h.controller.notifyMutation();
    h.clock.advance(10_000);
    assert.equal(h.clicks.length, 3);
  });

  it('默认上限是 20 次/页（与常量一致）', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d, { repeatMs: 0 });

    h.controller.start();
    h.clock.advance(0);
    for (let i = 0; i < AD_SKIP_MAX_CLICKS + 10; i += 1) h.clock.advance(500);

    assert.equal(h.clicks.length, AD_SKIP_MAX_CLICKS);
    assert.equal(h.controller.stats().reason, 'click-limit');
  });

  it('广告状态卡死（标志一直不撤）时看门狗停掉定时器，不做永久轮询', () => {
    const d = playerDoc();
    d.addSkipButton();
    d.startAd();
    const h = harness(d, { maxWatchMs: 1000 });

    h.controller.start();
    h.clock.advance(0);
    assert.equal(h.clicks.length, 1);

    h.clock.advance(1000); // reaches the watch cap
    assert.equal(h.controller.stats().stopped, true);
    assert.equal(h.controller.stats().reason, 'watch-limit');
    assert.equal(h.clock.pending(), 0);

    h.clock.advance(10_000);
    assert.equal(h.clicks.length, 1);
  });

  it('广告开始时 MutationObserver 自动接上（class 变化即可，不必等节点插入）', async () => {
    const d = playerDoc();
    d.addSkipButton();
    const h = harness(d);
    const disconnect = attachAdSkipObserver(d.doc, () => h.controller.notifyMutation());
    h.controller.start();
    assert.equal(h.clicks.length, 0);

    d.startAd(); // only an attribute change: `#movie_player.ad-showing`
    await new Promise((resolve) => setTimeout(resolve, 10));
    h.clock.advance(0);

    assert.equal(h.clicks.length, 1);
    disconnect();
  });
});

describe('adSkip DOM：按钮查找', () => {
  it('findSkipButton 返回优先级最高且可用的那个', () => {
    const d = playerDoc();
    const fallback = d.addSkipButton('some-skip-button ytp-button');
    const modern = d.addSkipButton('ytp-ad-skip-button-modern ytp-button');

    // The loose fallback is found only when no exact class matches.
    assert.equal(findSkipButton(d.doc, VISIBLE), modern);
    modern.remove();
    assert.equal(findSkipButton(d.doc, VISIBLE), fallback);
  });

  it('没有候选时返回 null', () => {
    const d = playerDoc();
    assert.equal(findSkipButton(d.doc, VISIBLE), null);
  });
});

// The realistic watch-page structure (2026 YouTube): the skip control is deep inside the player,
// and every ancestor is ad-named. Without the protection measured below, the filter hides the
// player and all of it — the button would be invisible and the auto-skip could never fire.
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

describe('adSkip DOM：播放器 UI 不被我们隐藏（否则没有可点的按钮）', () => {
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

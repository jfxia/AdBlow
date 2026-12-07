import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AD_CHECK_INTERVAL_MS,
  AD_CLICKS_PER_AD,
  AD_COUNTDOWN_SELECTORS,
  AD_SKIP_HOSTS,
  AD_SKIP_PATH,
  AD_SKIP_SELECTORS,
  AD_SPEED_PLAYBACK_RATE,
  AD_SPEED_VOLUME,
  AD_WATCHDOG_MS,
  isAdSkipHost,
  isAdSkipPath,
  isClickableSkipCandidate,
  isVisibleSkipControl,
  isClickBudgetSpent,
  shouldRunAdSkip,
  type SkipCandidateShape,
} from '../../src/engine/adSkip.ts';

// Pure decision layer of the watch-page ad handling: scope gate, ad-UI visibility and the
// auxiliary click budget. The DOM lookup, media override and timer are covered in
// tests/integration/adSkip.test.ts.
//
// Why speed/mute and not clicks: YouTube ignores synthetic (isTrusted === false) clicks, so the
// working mechanism is playbackRate/volume; the click is a bounded auxiliary attempt.

const shape = (over: Partial<SkipCandidateShape> = {}): SkipCandidateShape => ({
  disabled: false,
  style: { display: 'block', visibility: 'visible' },
  rect: { width: 120, height: 36 },
  ...over,
});

describe('adSkip：作用域（只在 /watch）', () => {
  it('YouTube 的三个主机名在作用域内', () => {
    for (const host of ['youtube.com', 'www.youtube.com', 'm.youtube.com']) {
      assert.equal(isAdSkipHost(host), true, host);
    }
  });

  it('其它 YouTube 子域与别的站点都不在（规则是精确表，不做后缀匹配）', () => {
    for (const host of [
      'music.youtube.com',
      'www.youtube-nocookie.com',
      'notyoutube.com',
      'bilibili.com',
      '',
    ]) {
      assert.equal(isAdSkipHost(host), false, host);
    }
  });

  it('主机名比较忽略大小写与首尾空白', () => {
    assert.equal(isAdSkipHost(' WWW.YouTube.com '), true);
  });

  it('路径只认 /watch（含尾斜杠）', () => {
    assert.equal(isAdSkipPath('/watch'), true);
    assert.equal(isAdSkipPath('/watch/'), true);
    assert.equal(isAdSkipPath(AD_SKIP_PATH), true);
  });

  it('/shorts、首页与相近路径都不在作用域', () => {
    for (const path of [
      '/shorts/abc123',
      '/',
      '',
      '/watchlater',
      '/watchparty',
      '/feed/subscriptions',
    ]) {
      assert.equal(isAdSkipPath(path), false, path);
    }
  });

  it('主机名与路径必须同时满足', () => {
    assert.equal(shouldRunAdSkip('www.youtube.com', '/watch'), true);
    assert.equal(shouldRunAdSkip('www.youtube.com', '/shorts/x'), false);
    assert.equal(shouldRunAdSkip('example.com', '/watch'), false);
  });
});

describe('adSkip：选择器与常量（数据即产品决策）', () => {
  it('跳过按钮候选顺序与文档一致，宽松兜底排在最后', () => {
    // Order is behaviour: the exact classes must win over the loose `[class*="skip-button"]`.
    assert.deepEqual(
      [...AD_SKIP_SELECTORS],
      [
        '.ytp-ad-skip-button',
        '.ytp-ad-skip-button-modern',
        '.ytp-skip-ad-button',
        'button[class*="skip-button"]',
      ],
    );
  });

  it('广告倒计时的候选是播放器自己的广告 UI', () => {
    assert.deepEqual([...AD_COUNTDOWN_SELECTORS], [
      '.ytp-ad-duration-remaining',
      '.ytp-ad-simple-ad-badge',
    ]);
  });

  it('主机名表与路径常量固定', () => {
    assert.deepEqual([...AD_SKIP_HOSTS], ['youtube.com', 'www.youtube.com', 'm.youtube.com']);
    assert.equal(AD_SKIP_PATH, '/watch');
  });

  it('加速参数与上限固定：16 倍、音量 0、每条广告 2 次辅助点击、150 ms 复核、看门狗 5 分钟', () => {
    assert.equal(AD_SPEED_PLAYBACK_RATE, 16);
    assert.equal(AD_SPEED_VOLUME, 0);
    assert.equal(AD_CLICKS_PER_AD, 2);
    assert.equal(AD_WATCHDOG_MS, 300_000);
    assert.equal(AD_CHECK_INTERVAL_MS, 150);
  });
});

describe('adSkip：广告 UI 可见性', () => {
  it('可见、有尺寸 → 可见（不管是否 disabled：禁用按钮也证明广告在放）', () => {
    assert.equal(isVisibleSkipControl(shape()), true);
    assert.equal(isVisibleSkipControl(shape({ disabled: true })), true);
  });

  it('display:none → 不可见', () => {
    assert.equal(isVisibleSkipControl(shape({ style: { display: 'none' } })), false);
  });

  it('visibility:hidden / collapse → 不可见', () => {
    for (const visibility of ['hidden', 'collapse']) {
      assert.equal(
        isVisibleSkipControl(shape({ style: { display: 'block', visibility } })),
        false,
      );
    }
  });

  it('零尺寸（宽或高为 0）→ 不可见', () => {
    assert.equal(isVisibleSkipControl(shape({ rect: { width: 0, height: 36 } })), false);
    assert.equal(isVisibleSkipControl(shape({ rect: { width: 120, height: 0 } })), false);
    assert.equal(isVisibleSkipControl(shape({ rect: { width: 0, height: 0 } })), false);
  });

  it('读不到样式或盒子 → 不可见（宁可漏，不可盲动）', () => {
    assert.equal(isVisibleSkipControl(shape({ style: null })), false);
    assert.equal(isVisibleSkipControl(shape({ rect: null })), false);
  });

  it('visibility 缺省时按可见处理（计算样式可能省略该字段）', () => {
    assert.equal(isVisibleSkipControl(shape({ style: { display: 'inline-block' } })), true);
  });
});

describe('adSkip：点击判定（仅辅助）', () => {
  it('可见且未禁用 → 可以点', () => {
    assert.equal(isClickableSkipCandidate(shape()), true);
  });

  it('disabled → 不点（可见性判定仍为真）', () => {
    assert.equal(isClickableSkipCandidate(shape({ disabled: true })), false);
    assert.equal(isVisibleSkipControl(shape({ disabled: true })), true);
  });

  it('不可见 → 不点', () => {
    assert.equal(isClickableSkipCandidate(shape({ style: { display: 'none' } })), false);
    assert.equal(isClickableSkipCandidate(shape({ rect: { width: 0, height: 0 } })), false);
  });
});

describe('adSkip：每条广告的点击预算', () => {
  it('默认每条广告 2 次：0/1 未用尽，2 起用尽', () => {
    assert.equal(isClickBudgetSpent(0), false);
    assert.equal(isClickBudgetSpent(1), false);
    assert.equal(isClickBudgetSpent(2), true);
    assert.equal(isClickBudgetSpent(3), true);
  });

  it('可注入上限（0 表示完全不点）', () => {
    assert.equal(isClickBudgetSpent(0, 0), true);
    assert.equal(isClickBudgetSpent(0, 2), false);
    assert.equal(isClickBudgetSpent(2, 2), true);
  });
});

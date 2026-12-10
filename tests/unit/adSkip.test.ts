import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AD_CHECK_INTERVAL_MS,
  AD_CLICKS_PER_AD,
  AD_COUNTDOWN_SELECTORS,
  AD_RESUME_MAX_CURRENT_TIME,
  AD_ROLLBACK_MAX_REMAINING_SECONDS,
  AD_ROLLBACK_MIN_RATIO,
  AD_SKIP_HOSTS,
  AD_SKIP_PATH,
  AD_SKIP_SELECTORS,
  AD_SPEED_PLAYBACK_RATE,
  AD_WATCHDOG_MS,
  isAdSkipHost,
  isAdSkipPath,
  isClickableSkipCandidate,
  isVisibleSkipControl,
  isClickBudgetSpent,
  looksLikeSeekOvershot,
  shouldResumeAfterSeek,
  shouldRunAdSkip,
  type SkipCandidateShape,
} from '../../src/engine/adSkip.ts';

// Pure decision layer of the watch-page ad handling: scope gate, ad-UI visibility, the auxiliary
// click budget and the "resume after seek" condition. The DOM lookup, seek/speed override and the
// timer are covered in tests/integration/adSkip.test.ts.
//
// Why the seek and not a click: YouTube ignores synthetic (isTrusted === false) clicks, so a
// skippable ad is ended by seeking to `duration` (which is the ad's length while the skip button
// is visible); a non-skippable ad gets 16× + muted instead.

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

  it('参数与上限固定：16 倍（不可跳过时）、每条广告 2 次辅助点击、150 ms 复核、看门狗 5 分钟', () => {
    assert.equal(AD_SPEED_PLAYBACK_RATE, 16);
    assert.equal(AD_CLICKS_PER_AD, 2);
    assert.equal(AD_WATCHDOG_MS, 300_000);
    assert.equal(AD_CHECK_INTERVAL_MS, 150);
  });

  it('seek 后恢复播放的条件：暂停且在开头 1 秒内', () => {
    assert.equal(AD_RESUME_MAX_CURRENT_TIME, 1);
    assert.equal(shouldResumeAfterSeek({ paused: true, currentTime: 0 }), true);
    assert.equal(shouldResumeAfterSeek({ paused: true, currentTime: 0.99 }), true);
    assert.equal(shouldResumeAfterSeek({ paused: true, currentTime: 1 }), false);
    assert.equal(shouldResumeAfterSeek({ paused: false, currentTime: 0 }), false);
  });

  it('“seek 疑似越过正片”的判据：≥95% 且离结尾不超过 2 秒', () => {
    assert.equal(AD_ROLLBACK_MIN_RATIO, 0.95);
    assert.equal(AD_ROLLBACK_MAX_REMAINING_SECONDS, 2);

    // Both clauses hold only together: 95 % of a long media is still far from its end.
    assert.equal(looksLikeSeekOvershot({ currentTime: 98.5, duration: 100 }), true);
    assert.equal(looksLikeSeekOvershot({ currentTime: 97.9, duration: 100 }), false);
    assert.equal(looksLikeSeekOvershot({ currentTime: 19.1, duration: 20 }), true);
    assert.equal(looksLikeSeekOvershot({ currentTime: 18.9, duration: 20 }), false);
    // Normal skip: the content starts near 0.
    assert.equal(looksLikeSeekOvershot({ currentTime: 0.5, duration: 600 }), false);
    // Unusable durations never trigger the rollback.
    assert.equal(looksLikeSeekOvershot({ currentTime: 10, duration: 0 }), false);
    assert.equal(looksLikeSeekOvershot({ currentTime: 10, duration: Number.NaN }), false);
    assert.equal(looksLikeSeekOvershot({ currentTime: 10, duration: Number.POSITIVE_INFINITY }), false);
    assert.equal(looksLikeSeekOvershot({ currentTime: Number.NaN, duration: 20 }), false);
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

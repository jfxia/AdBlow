import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AD_SKIP_HOSTS,
  AD_SKIP_MAX_CLICKS,
  AD_SKIP_PATH,
  AD_SKIP_SELECTORS,
  isAdSkipHost,
  isAdSkipPath,
  isClickableSkipCandidate,
  isClickLimitReached,
  shouldRunAdSkip,
  type SkipCandidateShape,
} from '../../src/engine/adSkip.ts';

// Pure decision layer of the in-player ad skip: scope gate, clickability and click budget.
// The DOM lookup and the timer are covered in tests/integration/adSkip.test.ts.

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
    for (const host of ['music.youtube.com', 'www.youtube-nocookie.com', 'notyoutube.com', 'bilibili.com', '']) {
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
    for (const path of ['/shorts/abc123', '/', '', '/watchlater', '/watchparty', '/feed/subscriptions']) {
      assert.equal(isAdSkipPath(path), false, path);
    }
  });

  it('主机名与路径必须同时满足', () => {
    assert.equal(shouldRunAdSkip('www.youtube.com', '/watch'), true);
    assert.equal(shouldRunAdSkip('www.youtube.com', '/shorts/x'), false);
    assert.equal(shouldRunAdSkip('example.com', '/watch'), false);
  });
});

describe('adSkip：候选选择器', () => {
  it('顺序与文档一致，宽松兜底排在最后', () => {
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

  it('主机名表与路径常量是固定的数据（改这里等于改产品范围）', () => {
    assert.deepEqual([...AD_SKIP_HOSTS], ['youtube.com', 'www.youtube.com', 'm.youtube.com']);
    assert.equal(AD_SKIP_PATH, '/watch');
  });
});

describe('adSkip：点击判定', () => {
  it('可见、有尺寸、未禁用 → 可以点', () => {
    assert.equal(isClickableSkipCandidate(shape()), true);
  });

  it('display:none → 不点', () => {
    assert.equal(isClickableSkipCandidate(shape({ style: { display: 'none' } })), false);
  });

  it('visibility:hidden / collapse → 不点', () => {
    for (const visibility of ['hidden', 'collapse']) {
      assert.equal(isClickableSkipCandidate(shape({ style: { display: 'block', visibility } })), false);
    }
  });

  it('零尺寸（宽或高为 0）→ 不点', () => {
    assert.equal(isClickableSkipCandidate(shape({ rect: { width: 0, height: 36 } })), false);
    assert.equal(isClickableSkipCandidate(shape({ rect: { width: 120, height: 0 } })), false);
    assert.equal(isClickableSkipCandidate(shape({ rect: { width: 0, height: 0 } })), false);
  });

  it('读不到样式或盒子 → 不点（宁可漏一条广告，也不盲点）', () => {
    assert.equal(isClickableSkipCandidate(shape({ style: null })), false);
    assert.equal(isClickableSkipCandidate(shape({ rect: null })), false);
  });

  it('disabled → 不点', () => {
    assert.equal(isClickableSkipCandidate(shape({ disabled: true })), false);
  });

  it('visibility 缺省时按可见处理（计算样式可能省略该字段）', () => {
    assert.equal(isClickableSkipCandidate(shape({ style: { display: 'inline-block' } })), true);
  });
});

describe('adSkip：整页点击上限', () => {
  it('未达上限继续、达到即停', () => {
    assert.equal(isClickLimitReached(0), false);
    assert.equal(isClickLimitReached(AD_SKIP_MAX_CLICKS - 1), false);
    assert.equal(isClickLimitReached(AD_SKIP_MAX_CLICKS), true);
    assert.equal(isClickLimitReached(AD_SKIP_MAX_CLICKS + 1), true);
  });

  it('默认上限是 20 次/页（可注入，但默认值写死在这里）', () => {
    assert.equal(AD_SKIP_MAX_CLICKS, 20);
    assert.equal(isClickLimitReached(3, 3), true);
    assert.equal(isClickLimitReached(2, 3), false);
  });
});

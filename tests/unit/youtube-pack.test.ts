import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { validateSitePack } from '../../src/engine/rules.ts';
import { matchPattern } from '../../src/engine/match.ts';
import { selectorsFrom } from '../../src/content/engine.ts';
import { youtubePack } from '../../src/rules/sites/youtube.ts';
import { packsForUrl } from '../../src/rules/sites/index.ts';

// The YouTube interface-ad pack (from the user script the user runs). Two selectors of that
// script are deliberately absent: `.video-ads.ytp-ad-module` (the player's ad UI holds the skip
// button the ad handler needs) and the anti-adblock enforcement popup (removing it would bypass
// the site's gate; the wall path requires user confirmation).

describe('youtubePack：护栏与作用域', () => {
  it('通过误伤护栏校验', () => {
    assert.deepEqual(validateSitePack(youtubePack), []);
  });

  it('选择器全部进入 curated 集合，没有被丢弃', () => {
    const rejected: string[] = [];
    const set = selectorsFrom([youtubePack], [], (r) => {
      rejected.push(r.packId);
    });
    assert.deepEqual(rejected, []);
    assert.deepEqual(set.curated, youtubePack.cosmetic);
    assert.deepEqual(set.learned, []);
  });

  it('匹配 youtube.com 与 www/m 子域', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=x',
      'https://youtube.com/',
      'https://m.youtube.com/watch?v=x',
    ]) {
      const matched = packsForUrl(url, matchPattern);
      assert.ok(matched.some((p) => p.id === 'youtube-ui'), url);
    }
  });

  it('不匹配别的站点', () => {
    for (const url of ['https://example.com/watch', 'https://notyoutube.com/']) {
      assert.ok(!packsForUrl(url, matchPattern).some((p) => p.id === 'youtube-ui'), url);
    }
  });
});

describe('youtubePack：选择器清单（对照用户脚本）', () => {
  it('包含用户脚本里全部界面广告选择器（不含被排除的两个）', () => {
    for (const selector of [
      '#masthead-ad',
      'ytd-rich-item-renderer #content:has(.ytd-display-ad-renderer)',
      'tp-yt-paper-dialog:has(yt-mealbar-promo-renderer)',
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"]',
      '#related #player-ads',
      '#related ytd-ad-slot-renderer',
      'ytd-ad-slot-renderer',
      'yt-mealbar-promo-renderer',
      'ad-slot-renderer',
      'ytm-companion-ad-renderer',
    ]) {
      assert.ok(youtubePack.cosmetic.includes(selector), `缺少选择器 ${selector}`);
    }
  });

  it('不包含播放器贴片广告模块（跳过按钮在里面）', () => {
    const joined = youtubePack.cosmetic.join(' ');
    assert.ok(!joined.includes('.video-ads'), '不能隐藏 .video-ads：跳过按钮在里面');
    assert.ok(!joined.includes('ytp-ad-module'), '不能隐藏 .ytp-ad-module：跳过按钮在里面');
    assert.ok(!joined.includes('.ytp-ad-skip-button'), '不能隐藏跳过按钮本身');
  });

  it('不包含反广告拦截弹窗（它必须经用户确认后由反过滤墙通道处理）', () => {
    const joined = youtubePack.cosmetic.join(' ');
    assert.ok(
      !joined.includes('ytd-popup-container'),
      '移除 ytd-popup-container:has(a[href="/premium"]) 等于自动绕过站点拦截',
    );
  });

  it('所有选择器都能被 jsdom 解析（不会毁掉整张样式表）', () => {
    const doc = new JSDOM('<!doctype html><html><body></body></html>').window.document;
    for (const selector of youtubePack.cosmetic) {
      assert.doesNotThrow(() => doc.querySelectorAll(selector), selector);
    }
  });
});

describe('youtubePack：真实形态的作用面', () => {
  // A reduced watch/home page: ad containers plus the player (with its skip button) and content.
  const HTML = `<!doctype html><html><body>
    <div id="masthead-ad"></div>
    <ytd-rich-item-renderer>
      <div id="content"><ytd-display-ad-renderer></ytd-display-ad-renderer></div>
    </ytd-rich-item-renderer>
    <div id="related">
      <div id="player-ads"></div>
      <ytd-ad-slot-renderer></ytd-ad-slot-renderer>
    </div>
    <ytd-ad-slot-renderer id="search-ad"></ytd-ad-slot-renderer>
    <article id="content-article"><p>正文内容。</p></article>
    <div id="movie_player" class="ad-showing">
      <video></video>
      <button class="ytp-ad-skip-button-modern">Skip</button>
    </div>
  </body></html>`;

  function doc(): Document {
    return new JSDOM(HTML, { url: 'https://www.youtube.com/watch?v=x' }).window.document;
  }

  it('命中的元素里不包含播放器、跳过按钮或正文', () => {
    const page = doc();
    const player = page.querySelector('#movie_player')!;
    const article = page.querySelector('#content-article')!;
    for (const selector of youtubePack.cosmetic) {
      for (const hit of Array.from(page.querySelectorAll(selector))) {
        assert.notEqual(hit, player, `${selector} 命中了播放器`);
        assert.notEqual(hit, article, `${selector} 命中了正文`);
        assert.ok(!hit.contains(player), `${selector} 的命中包含播放器：${hit.tagName}`);
        assert.ok(!hit.contains(article), `${selector} 的命中包含正文：${hit.tagName}`);
        // The curated stylesheet bypasses the per-element "player UI is protected" guard, so the
        // pack itself must never target anything inside the player.
        assert.equal(
          (hit as Element).closest('#movie_player'),
          null,
          `${selector} 命中了播放器内部元素：${hit.tagName}`,
        );
      }
    }
  });

  it('广告容器仍然被命中（规则确实有效，不是空转）', () => {
    const page = doc();
    const hitCounts = youtubePack.cosmetic.map((s) => page.querySelectorAll(s).length);
    assert.ok(hitCounts.some((n) => n > 0), '没有任何选择器命中广告容器');
  });
});

import type { SitePack } from '../../engine/rules.ts';

/**
 * YouTube interface-ad selectors (site pack, cosmetic only).
 *
 * Source: the "YouTube去广告" user script (v6.21, greasyfork) that the user runs and reports as
 * effective. Its list is more complete than ours for the *interface* ads around the player:
 * masthead, feed, search, related rail, promo bars, mobile companion ads.
 *
 * Two selectors from that script are deliberately **not** included:
 *   - `.video-ads.ytp-ad-module`: the player's ad UI holds the skip button, which the ad handler
 *     needs visible (see the player-UI protection in engine/adSkip.ts). Hiding it would remove
 *     the button and one of the two ad signals. If this ever conflicts with the protection, the
 *     protection wins.
 *   - `ytd-popup-container:has(a[href="/premium"])`: that is YouTube's anti-adblock enforcement
 *     dialog. Removing it automatically means bypassing the site's own gate, which the project
 *     does not do — the anti-adblock wall path requires an explicit user confirmation
 *     (`wallfix:<host>`). Detection/reporting is a separate concern; see the wall module.
 *
 * Kept as a TS module rather than JSON for the same reason as the other packs: compile-time
 * checking of the SitePack shape.
 */
export const youtubePack: SitePack = {
  id: 'youtube-ui',
  matches: ['*://youtube.com/*', '*://*.youtube.com/*'],
  network: [],
  cosmetic: [
    // Home page masthead banner
    '#masthead-ad',
    // Feed ad rendered as a normal video card
    'ytd-rich-item-renderer #content:has(.ytd-display-ad-renderer)',
    // Watch page membership promo (dialog + inline bar)
    'tp-yt-paper-dialog:has(yt-mealbar-promo-renderer)',
    'yt-mealbar-promo-renderer',
    // Watch page "ads" engagement panel in the right rail
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"]',
    // Watch page related-column promos
    '#related #player-ads',
    '#related ytd-ad-slot-renderer',
    // Search / browse feed ad slots
    'ytd-ad-slot-renderer',
    // Mobile web: third-party recommendation slot and the companion ad under the player
    'ad-slot-renderer',
    'ytm-companion-ad-renderer',
  ],
};

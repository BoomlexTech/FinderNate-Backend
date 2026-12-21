import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 21 Dec 2026: a home feed page can come back shorter than `limit` (a post by a
// deleted author, or one the commercial rules hide from this viewer). The apps
// and the website read a short page as the end of the feed, so one account's
// home stopped after 9 posts with more behind them. The server now says
// whether another page exists, judged on the page as selected.

const src = readFileSync(new URL('../../src/controllers/homeFeed.controllers.js', import.meta.url), 'utf8');

test('more pages are judged before posts are dropped from the page', () => {
    const selected = src.indexOf('const selectedPage = await Post.aggregate(aggregationPipeline)');
    const hasMore = src.indexOf('const hasMore = selectedPage.length === limit');
    const filtered = src.indexOf('await filterCommercialPosts(', selected);
    assert.ok(selected > 0 && hasMore > selected && filtered > hasMore);
});

test('a post whose author is gone is removed after counting, not by the pipeline', () => {
    assert.match(src, /\$unwind: \{ path: '\$userId', preserveNullAndEmptyArrays: true \}/);
    assert.match(src, /selectedPage\.filter\(post => post\.userId && post\.userId\._id\)/);
});

test('every feed answer carries pagination.hasMore, cached ones included', () => {
    assert.match(src, /pagination: \{ page, limit, total: 0, totalPages: 0, hasMore \}/);
    assert.match(src, /totalPages: Math\.ceil\(totalCount \/ limit\),\s*hasMore\s*\}/);
    assert.match(src, /pagination: \{ page, limit, total: totalCount, totalPages: Math\.ceil\(totalCount \/ limit\), hasMore \}/);
});

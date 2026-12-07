import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePlayListingVersion } from '../../src/utils/appVersion.utils.js';

// 6 Dec 2026: "whenever a new update is on the Play Store, users should see it
// automatically, without any admin announcement". The server reads the public
// Play page once a day and announces a newer version by itself.

test('the version on the public Play page is read', () => {
    const page = '<script>AF_initDataCallback({data:[null,[[["4.9.37"]],null,"Varies"]]})</script>';
    assert.equal(parsePlayListingVersion(page), '4.9.37');
    // The same version mentioned twice is still one version.
    assert.equal(parsePlayListingVersion(`${page}${page}`), '4.9.37');
});

test('a page in another shape is ignored rather than misread', () => {
    assert.equal(parsePlayListingVersion(''), null);
    assert.equal(parsePlayListingVersion(null), null);
    assert.equal(parsePlayListingVersion('<html>Version 4.9.37</html>'), null);
    // Two different versions: cannot tell which is the app's.
    assert.equal(parsePlayListingVersion('[[["4.9.37"]]] [[["1.2.3"]]]'), null);
});

const job = readFileSync(new URL('../../src/jobs/appReleaseWatch.job.js', import.meta.url), 'utf8');

test('checked once a day (12:00 noon in India), and soon after a deploy', () => {
    assert.match(job, /cron\.schedule\('0 12 \* \* \*', runOnce, \{ timezone: 'Asia\/Kolkata' \}\)/);
    assert.match(job, /setTimeout\(runOnce, 2 \* 60 \* 1000\)/);
});

test('one version is announced once: recorded first, then the push', () => {
    const body = job.slice(job.indexOf('export const checkPlayRelease'), job.indexOf('const runOnce'));
    assert.match(body, /compareVersions\(version, latest\.version\) <= 0/);
    assert.match(body, /\$setOnInsert/);
    assert.match(body, /updatedExisting/);
    assert.ok(body.indexOf('findOneAndUpdate') < body.indexOf('await push('), 'the row is written before the push');
    assert.match(job, /redisClient\.set\(LOCK_KEY, String\(process\.pid\), 'EX', LOCK_SECONDS, 'NX'\)/);
});

test('the job is started with the server', () => {
    const index = readFileSync(new URL('../../src/index.js', import.meta.url), 'utf8');
    assert.match(index, /startAppReleaseWatchJob\(\);/);
});

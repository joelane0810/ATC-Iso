import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBrandCount } from '../src/brand-count.js';
import { createStore } from '../src/store.js';

const creative = (cr, ar, lastShown) => ({ 1: ar, 2: cr, 4: 1, 6: { 1: 1764000000 }, 7: { 1: Math.floor(Date.parse(lastShown) / 1000) } });

test('counts running advertisers per country, marks unfinished countries and reads stored coverage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'atc-brand-'));
  const store = createStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const profile = store.addProfile('Dai');
  const watch = store.addWatch(profile.id, 'brand.com');
  const now = () => new Date('2026-12-05T10:00:00Z');
  const requests = [];
  const client = {
    async rpc(method, req) {
      requests.push(req[3][8][0]);
      if (req[3][8][0] === 2840) {
        return req[4] ? { 1: [creative('CR3', 'AR2', '2026-12-05T00:00:00Z')] }
          : { 1: [creative('CR1', 'AR1', '2026-12-05T00:00:00Z'), creative('CR2', 'AR9', '2026-11-01T00:00:00Z')], 2: 'next', 4: '100', 5: '200' };
      }
      return { 1: [creative('CR4', 'AR1', '2026-12-05T00:00:00Z')], 2: 'more' };
    },
  };
  const result = await runBrandCount({ store, client, watch, regionIds: [2840, 2276], maxPages: 2, now, requestId: 'req-1' });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.countries.map(({ iso, advertisers, complete }) => [iso, advertisers, complete]), [['US', 2, true], ['DE', 1, false]]);
  const counts = store.brandCountries(profile.id, watch.id);
  const us = counts.live.find(row => row.iso === 'US');
  assert.deepEqual([us.advertisers, us.ads, us.running, us.total, us.totalMax, us.advertiserIds], [2, 3, 2, 100, 200, ['AR1', 'AR2']]);
  assert.deepEqual(counts.storedCoverage, { ads: 0, withCountries: 0 });
  await assert.rejects(runBrandCount({ store, client, watch: { ...watch, type: 'advertiser' }, regionIds: [2840] }), /mục dự án/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCompetition, domainMatches } from '../src/competition.js';
import { createStore } from '../src/store.js';

const NOW = new Date('2026-12-05T10:00:00Z');
const ts = iso => Math.floor(Date.parse(iso) / 1000);
const ad = (cr, ar, domain, lastShown = '2026-12-05T00:00:00Z') => ({ 1: ar, 2: cr, 4: 1, 6: { 1: ts('2026-11-01T00:00:00Z') }, 7: { 1: ts(lastShown) }, ...(domain ? { 14: domain } : {}) });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'atc-comp-'));
  const store = createStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const profile = store.addProfile('Dai');
  const watch = store.addWatch(profile.id, 'brand.com');
  return { store, profile, watch };
}

test('domain match is exact host or subdomain, never a lookalike', () => {
  assert.ok(domainMatches('www.brand.com', 'brand.com'));
  assert.ok(domainMatches('https://shop.brand.com/x', 'brand.com'));
  assert.ok(!domainMatches('mybrand.com', 'brand.com'));
  assert.ok(!domainMatches('brand.com.evil.io', 'brand.com'));
});

test('counts unique running advertisers of the right domain, excludes owner, unions countries, stores immutably', async t => {
  const { store, profile, watch } = setup(t);
  const client = { async rpc(_m, req) {
    if (req[3][8]) return { 1: [ad('CR9', 'AR200000001', 'brand.com')] };
    return { 1: [
      ad('CR1', 'AR100000001', 'brand.com'), ad('CR2', 'AR100000001', 'www.brand.com'),
      ad('CR3', 'AR100000002', 'other.com'), ad('CR4', 'AR100000003', 'brand.com', '2026-11-20T00:00:00Z'),
      ad('CR5', 'AR999999999', 'brand.com'), ad('CR6', 'AR100000004', 'shop.brand.com'),
    ] };
  } };
  const out = await runCompetition({ store, client, watch, profileId: profile.id, excludeAdvertiserIds: ['AR999999999'],
    regionIds: [2840], scanId: 41, requestId: 'r-1', now: () => NOW });
  const saved = store.getCompetitionResult(41);
  assert.deepEqual(saved.fields.advertiserIds.value, ['AR100000001', 'AR100000004']);
  assert.equal(saved.fields.advertiserCount.value, 2);
  assert.equal(saved.fields.advertiserCount.source, 'atc_search');
  assert.equal(saved.fields.advertiserCount.readAt, NOW.toISOString());
  assert.equal(saved.window.from, '2026-12-03T10:00:00.000Z');
  // Chưa lấy quốc gia của mẫu nào → nước là null kèm lý do, không phải danh sách rỗng.
  assert.equal(saved.fields.countries.value, null);
  assert.match(saved.fields.countries.reasons.join(' '), /chưa lấy quốc gia/);
  assert.equal(out.status, 'partial');
  assert.equal(saved.byCountry[0].iso, 'US');
  assert.equal(saved.byCountry[0].advertiserCount, 1);
  assert.throws(() => store.saveCompetitionResult(saved), /không ghi đè/);
  assert.equal(store.latestCompetitionResult(watch.id, { completeOnly: true }), null);
  assert.equal(store.latestCompetitionResult(watch.id).scanId, 41);
});

test('unknown domains or unread pages make the count null with reasons; stored OCR domain is used', async t => {
  const { store, watch } = setup(t);
  let calls = 0;
  const client = { async rpc(_m, req) {
    calls++;
    return req[4] ? { 1: [ad('CR3', 'AR100000003', null)], 2: 'again' }
      : { 1: [ad('CR1', 'AR100000001', 'brand.com'), ad('CR2', 'AR100000002', null)], 2: 'p2' };
  } };
  await runCompetition({ store, client, watch, maxPages: 2, scanId: 7, now: () => NOW });
  const saved = store.getCompetitionResult(7);
  assert.equal(saved.fields.advertiserCount.value, null);
  assert.equal(saved.fields.advertiserCount.lowerBound, 1);
  assert.match(saved.fields.advertiserCount.reasons.join(' '), /còn trang sau/);
  assert.match(saved.fields.advertiserCount.reasons.join(' '), /chưa rõ tên miền/);
});

test('an empty answer is asked twice before zero is trusted', async t => {
  const { store, watch } = setup(t);
  let calls = 0;
  const client = { async rpc() { calls++; return calls === 1 ? {} : { 1: [ad('CR1', 'AR100000001', 'brand.com')] }; } };
  await runCompetition({ store, client, watch, scanId: 9, now: () => NOW });
  assert.equal(calls, 2);
  assert.equal(store.getCompetitionResult(9).fields.advertiserCount.value, 1);
  await assert.rejects(runCompetition({ store, client, watch: { ...watch, type: 'advertiser' }, scanId: 10 }), /mục dự án/);
});

test('a domain read earlier from the ad image counts when ATC omits it', async t => {
  const { store, watch } = setup(t);
  store.mergeAds(watch, [{ creativeId: 'CR2', advertiserId: 'AR100000002', domain: null, format: 'text',
    firstShown: '2026-11-01T00:00:00.000Z', lastShown: '2026-12-05T00:00:00.000Z' }], NOW);
  assert.ok(store.setCreativeDomain('CR2', 'brand.com', 'ocr'));
  const client = { async rpc() { return { 1: [ad('CR1', 'AR100000001', 'brand.com'), ad('CR2', 'AR100000002', null)] }; } };
  await runCompetition({ store, client, watch, scanId: 12, now: () => NOW });
  const saved = store.getCompetitionResult(12);
  assert.deepEqual(saved.fields.advertiserIds.value, ['AR100000001', 'AR100000002']);
});

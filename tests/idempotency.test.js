import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdempotency, validIdempotencyKey } from '../src/idempotency.js';

test('a repeated key replays the first result, survives restart and expires after a day', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atc-idem-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_000;
  const file = join(dir, 'keys.json');
  const first = createIdempotency({ file, now: () => clock });
  assert.deepEqual(first.begin('req-12345678', 'POST /api/scan {}'), { state: 'new' });
  assert.deepEqual(first.begin('req-12345678', 'POST /api/scan {}'), { state: 'pending' });
  assert.deepEqual(first.begin('req-12345678', 'POST /api/scan {"x":1}'), { state: 'conflict' });
  first.finish('req-12345678', 202, '{"scanning":true}');
  const restarted = createIdempotency({ file, now: () => clock });
  assert.deepEqual(restarted.begin('req-12345678', 'POST /api/scan {}'), { state: 'done', status: 202, body: '{"scanning":true}' });
  clock += 25 * 3600_000;
  assert.deepEqual(restarted.begin('req-12345678', 'POST /api/scan {}'), { state: 'new' });
  restarted.finish('req-12345678', 500, 'lỗi');
  assert.deepEqual(restarted.begin('req-12345678', 'POST /api/scan {}'), { state: 'new' });
  assert.equal(validIdempotencyKey('ab'), false);
  assert.equal(validIdempotencyKey('loomline:scan:2026-12-05'), true);
});

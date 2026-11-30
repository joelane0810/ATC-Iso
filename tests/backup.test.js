import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupDue, decryptFile, encryptFile, findDriveFolder, runBackup } from '../src/backup.js';
import { createStore } from '../src/store.js';

const temp = (t, name) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('encrypt then decrypt returns the same bytes; a wrong password fails', async t => {
  const dir = temp(t, 'atc-crypt-');
  writeFileSync(join(dir, 'a.txt'), 'dữ liệu đối thủ'.repeat(1000));
  await encryptFile(join(dir, 'a.txt'), join(dir, 'a.atcbak'), 'mat-khau');
  assert.ok(!readFileSync(join(dir, 'a.atcbak')).includes('đối thủ'));
  await decryptFile(join(dir, 'a.atcbak'), join(dir, 'b.txt'), 'mat-khau');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), readFileSync(join(dir, 'a.txt'), 'utf8'));
  await assert.rejects(decryptFile(join(dir, 'a.atcbak'), join(dir, 'c.txt'), 'sai'));
});

test('daily backup goes to the Google Drive folder, keeps the newest copies and restores', async t => {
  const root = temp(t, 'atc-backup-root-');
  const home = temp(t, 'atc-backup-home-');
  const store = createStore(root);
  store.addProfile('Dai');
  store.close();
  mkdirSync(join(root, 'data', 'images'), { recursive: true });
  writeFileSync(join(root, 'data', 'images', 'CR1.png'), 'png');
  const drive = join(home, 'Library', 'CloudStorage', 'GoogleDrive-dai@example.com', 'My Drive');
  mkdirSync(drive, { recursive: true });
  const folder = await findDriveFolder({ home });
  assert.equal(folder, join(drive, 'ATC Iso sao lưu'));
  for (const day of ['01', '02', '03']) {
    const status = await runBackup({ root, home, keep: 2, now: () => new Date(`2026-12-${day}T05:00:00Z`) });
    assert.equal(status.ok, true, status.error);
  }
  assert.deepEqual(readdirSync(folder), ['ATC-Iso-2026-12-02.atcbak', 'ATC-Iso-2026-12-03.atcbak']);
  assert.equal(statSync(join(root, 'backup-key.txt')).mode & 0o777, 0o600);
  const out = temp(t, 'atc-backup-out-');
  await decryptFile(join(folder, 'ATC-Iso-2026-12-03.atcbak'), join(out, 'data.tgz'), readFileSync(join(root, 'backup-key.txt'), 'utf8').trim());
  execFileSync('tar', ['-xzf', join(out, 'data.tgz'), '-C', out]);
  assert.equal(readFileSync(join(out, 'images', 'CR1.png'), 'utf8'), 'png');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(out, 'atc.db'));
  assert.equal(db.prepare('SELECT name FROM profiles').get().name, 'Dai');
  db.close();
  assert.equal(backupDue({ ok: true, at: '2026-12-03T05:00:00Z' }, new Date('2026-12-03T10:00:00Z')), false);
  assert.equal(backupDue({ ok: true, at: '2026-12-02T05:00:00Z' }, new Date('2026-12-03T10:00:00Z')), true);
});

test('backup reports a clear error when Google Drive is missing', async t => {
  const root = temp(t, 'atc-backup-nodrive-');
  createStore(root).close();
  const status = await runBackup({ root, home: temp(t, 'atc-home-') });
  assert.equal(status.ok, false);
  assert.match(status.error, /Google Drive/);
});

#!/usr/bin/env node
// Mở bản sao lưu ATC Iso: node bin/restore-backup.js <tệp .atcbak> <thư mục đích> [mật khẩu]
// Mật khẩu mặc định đọc từ backup-key.txt của app.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptFile, keyPath } from '../src/backup.js';

const [file, out, given] = process.argv.slice(2);
if (!file || !out) {
  console.error('Cách dùng: node bin/restore-backup.js <tệp .atcbak> <thư mục đích> [mật khẩu]');
  process.exit(2);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const passphrase = given ?? readFileSync(keyPath(root), 'utf8').trim();
mkdirSync(out, { recursive: true });
const archive = join(out, 'data.tgz');
await decryptFile(file, archive, passphrase);
execFileSync('tar', ['-xzf', archive, '-C', out]);
console.log('Đã mở bản sao lưu vào ' + out + ' (atc.db, images, profiles.json).');

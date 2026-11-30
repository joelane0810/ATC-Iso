import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { vietnamDate } from './time-report.js';

// Sao lưu dữ liệu đã mã hoá lên Google Drive (qua thư mục Google Drive trên máy Mac).
// Tệp .atcbak = "ATCB1" + muối (16) + iv (12) + dữ liệu mã hoá AES-256-GCM + thẻ xác thực (16).
const MAGIC = Buffer.from('ATCB1');
const execFileAsync = promisify(execFile);
const FOLDER = 'ATC Iso sao lưu';
const PATTERN = /^ATC-Iso-\d{4}-\d{2}-\d{2}\.atcbak$/;

export const keyPath = (root) => join(root, 'backup-key.txt');
export const statusPath = (root) => join(root, 'data', 'backup-status.json');

// Mật khẩu sao lưu: tạo một lần, lưu trên máy (không đưa lên mạng). Mất mật khẩu thì không mở được bản sao lưu.
export async function backupKey(root) {
  const path = keyPath(root);
  try {
    const key = (await readFile(path, 'utf8')).trim();
    if (key) return key;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(24).toString('base64url');
  await writeFile(path, key + '\n', { mode: 0o600 });
  await chmod(path, 0o600).catch(() => {});
  return key;
}

// Thư mục Google Drive trên Mac: ~/Library/CloudStorage/GoogleDrive-<tài khoản>/My Drive (hoặc "Drive của tôi").
export async function findDriveFolder({ home = homedir(), configured = null } = {}) {
  if (configured) return configured;
  const base = join(home, 'Library', 'CloudStorage');
  let accounts = [];
  try { accounts = (await readdir(base)).filter(name => name.startsWith('GoogleDrive-')).sort(); } catch { return null; }
  for (const account of accounts) {
    for (const drive of ['My Drive', 'Drive của tôi', 'Mi unidad']) {
      const path = join(base, account, drive);
      if (existsSync(path)) return join(path, FOLDER);
    }
  }
  return null;
}

export async function encryptFile(input, output, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv);
  const out = createWriteStream(output);
  out.write(Buffer.concat([MAGIC, salt, iv]));
  await pipeline(createReadStream(input), cipher, out, { end: false }).catch(error => { out.destroy(); throw error; });
  await new Promise((resolve, reject) => out.end(cipher.getAuthTag(), error => (error ? reject(error) : resolve())));
}

export async function decryptFile(input, output, passphrase) {
  const data = await readFile(input);
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Không phải tệp sao lưu ATC Iso.');
  const salt = data.subarray(5, 21);
  const iv = data.subarray(21, 33);
  const tag = data.subarray(data.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data.subarray(33, data.length - 16)), decipher.final()]);
  await writeFile(output, plain);
}

export async function readBackupStatus(root) {
  try { return JSON.parse(await readFile(statusPath(root), 'utf8')); } catch { return null; }
}

// Đã có bản sao lưu thành công hôm nay (theo giờ Việt Nam) chưa.
export function backupDue(status, now = new Date()) {
  return !status?.ok || vietnamDate(status.at) !== vietnamDate(now.toISOString());
}

export async function runBackup({
  root, now = () => new Date(), keep = 14, configuredDir = null, home = homedir(),
  exec = execFileAsync, platform = process.platform, openDatabase = async (path) => new (await import('node:sqlite')).DatabaseSync(path),
}) {
  const at = now();
  const status = { at: at.toISOString(), ok: false };
  const work = await mkdtemp(join(tmpdir(), 'atc-iso-backup-'));
  try {
    const dir = await findDriveFolder({ home, configured: configuredDir });
    if (!dir) throw new Error('Không thấy thư mục Google Drive trên máy (cần mở ứng dụng Google Drive và đăng nhập).');
    await mkdir(dir, { recursive: true });
    // Chụp kho dữ liệu nhất quán (kể cả phần đang nằm trong tệp WAL), không khoá máy chủ.
    const db = await openDatabase(join(root, 'data', 'atc.db'));
    try { db.exec(`VACUUM INTO '${join(work, 'atc.db').replaceAll("'", "''")}'`); } finally { db.close(); }
    const archive = join(work, 'data.tgz');
    const parts = ['images', 'profiles.json'].filter(name => existsSync(join(root, 'data', name)));
    await exec('tar', ['-czf', archive, '-C', work, 'atc.db', ...(parts.length ? ['-C', join(root, 'data'), ...parts] : [])],
      { maxBuffer: 16 * 1024 * 1024 });
    const name = `ATC-Iso-${vietnamDate(at.toISOString())}.atcbak`;
    const target = join(dir, name);
    const temporary = join(work, name);
    await encryptFile(archive, temporary, await backupKey(root));
    await writeFile(target, await readFile(temporary));
    const files = (await readdir(dir)).filter(file => PATTERN.test(file)).sort();
    for (const old of files.slice(0, Math.max(0, files.length - keep))) await rm(join(dir, old), { force: true });
    // Đảm bảo ứng dụng Google Drive đang chạy để tải tệp lên (mở ngầm, không hiện cửa sổ).
    if (platform === 'darwin') await exec('open', ['-gja', 'Google Drive']).catch(() => {});
    Object.assign(status, { ok: true, file: name, dir, bytes: (await stat(target)).size, kept: Math.min(files.length, keep) });
  } catch (error) {
    status.error = error.message;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  await writeFile(statusPath(root), JSON.stringify(status, null, 2));
  return status;
}

import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Khoá API v1 cho Loomline: khoá đọc (chỉ GET) và khoá ghi (mọi lệnh). Tạo một lần, lưu trên máy (chmod 600),
// không đưa lên GitHub. Đổi khoá: xoá tệp rồi khởi động lại máy chủ.
export const apiKeysPath = (root) => join(root, 'data', 'api-keys.json');

export function loadApiKeys(root) {
  const path = apiKeysPath(root);
  try {
    const keys = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof keys?.read === 'string' && typeof keys?.write === 'string' && keys.read !== keys.write) return keys;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const keys = { read: 'atcr_' + randomBytes(24).toString('base64url'), write: 'atcw_' + randomBytes(24).toString('base64url') };
  writeFileSync(path, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch {}
  return keys;
}

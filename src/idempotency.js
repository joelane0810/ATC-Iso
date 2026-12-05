// Mã yêu cầu chống tạo trùng: cùng một Idempotency-Key gửi lại (mạng chập chờn, bên gọi thử lại)
// thì trả lại đúng kết quả lần đầu, không chạy lại. Lưu ra tệp để còn hiệu lực sau khi máy chủ khởi động lại.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const TTL_MS = 24 * 3600_000;
const MAX_KEYS = 2000;

export function createIdempotency({ file = null, now = () => Date.now() } = {}) {
  let records = {};
  if (file) {
    try { records = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  }
  const save = () => {
    if (!file) return;
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(records));
      renameSync(`${file}.tmp`, file);
    } catch {}
  };
  const prune = () => {
    const cutoff = now() - TTL_MS;
    const entries = Object.entries(records).filter(([, record]) => record.at >= cutoff)
      .sort(([, a], [, b]) => a.at - b.at).slice(-MAX_KEYS);
    records = Object.fromEntries(entries);
  };
  return {
    // "new" = chưa gặp, đã giữ chỗ; "pending" = lần đầu còn đang chạy; "conflict" = cùng mã nhưng yêu cầu khác;
    // còn lại trả về bản ghi đã xong để phát lại.
    begin(key, fingerprint) {
      prune();
      const record = records[key];
      if (!record) {
        records[key] = { at: now(), fingerprint, status: null, body: null };
        save();
        return { state: 'new' };
      }
      if (record.fingerprint !== fingerprint) return { state: 'conflict' };
      if (record.status == null) return { state: 'pending' };
      return { state: 'done', status: record.status, body: record.body };
    },
    finish(key, status, body) {
      const record = records[key];
      if (!record) return;
      // Lỗi máy chủ (5xx) thì bỏ mã để bên gọi được thử lại thật.
      if (status >= 500) delete records[key];
      else Object.assign(record, { status, body });
      save();
    },
  };
}

export function validIdempotencyKey(key) {
  return typeof key === 'string' && /^[\w.:-]{8,128}$/.test(key);
}

import { fork } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isScanLocked, ScanBusyError } from '../src/lock.js';
import { startServer } from '../src/server.js';
import { backfillDomains } from '../src/domain-backfill.js';
import { createStore } from '../src/store.js';
import { createAccess, readAccessConfig } from '../src/access/index.js';
import { createSnapshotBackfill } from '../src/preview-snapshot.js';
import { readProgress } from '../src/scan-progress.js';
import { backupDue, readBackupStatus, runBackup } from '../src/backup.js';
import { loadApiKeys } from '../src/api-keys.js';
import { readFileSync } from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scanScript = fileURLToPath(new URL('./scan.js', import.meta.url));

let afterScan = () => {};

function triggerScan(acquired, watchId, creativeIds, { automatic = false, probe = false, quick = false, requestId = null, brandCount = null, scanId = null, manual = true } = {}) {
  return new Promise((resolve, reject) => {
    const args = brandCount ? [`--brand-count=${brandCount.watchId}`, `--countries=${brandCount.countries.join(',')}`,
      ...(brandCount.profileId ? [`--profile=${brandCount.profileId}`] : []), ...(brandCount.exclude?.length ? [`--exclude=${brandCount.exclude.join(',')}`] : [])]
      : creativeIds ? [`--regions=${creativeIds.join(',')}`] : watchId ? [`--watch=${watchId}`] : [];
    if (!automatic && !probe && manual) args.push('--manual');
    if (probe) args.push('--probe');
    if (quick) args.push('--quick');
    if (requestId && /^[\w.:-]{1,128}$/.test(requestId)) args.push(`--request-id=${requestId}`);
    if (Number.isSafeInteger(scanId)) args.push(`--scan-id=${scanId}`);
    const child = fork(scanScript, args, { cwd: root, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    let busy = false;
    child.once('message', state => {
      if (state === 'acquired') acquired();
      if (state?.resumeAt) reject(Object.assign(new Error('Đang tạm nghỉ sau khi Google chặn.'), {
        code: 'SCAN_COOLDOWN', resumeAt: state.resumeAt,
      }));
      if (state === 'busy') {
        busy = true;
        reject(new ScanBusyError());
      }
    });
    child.once('error', reject);
    child.once('close', (code) => {
      afterScan(!creativeIds && !brandCount);
      if (code === 0) resolve();
      else if (!busy) reject(new Error('Tiến trình quét kết thúc bất thường.'));
    });
  });
}

const accessConfig = readAccessConfig(root);
// Có cổng atc-iso (Tailscale) thì máy chủ chỉ nghe trong máy; máy khác vào qua cổng, Loomline gọi 127.0.0.1.
const host = process.env.ATC_HOST || (accessConfig.gateway ? '127.0.0.1' : '0.0.0.0');
const store = createStore(root);
const access = createAccess(accessConfig);
const apiKeys = loadApiKeys(root);
// Lượt "running" còn sót từ lần chạy trước mà không còn tiến trình giữ khoá: chốt lỗi process_lost.
if (!isScanLocked(join(root, 'data', '.scan.lock'))) {
  const lost = store.reconcileRunningScans();
  if (lost.length) console.error(`Chốt ${lost.length} lượt quét mất tiến trình: ${lost.join(', ')}`);
}
const isScanning = () => isScanLocked(join(root, 'data', '.scan.lock'));
const server = await startServer({
  host,
  store,
  triggerScan,
  waitForAcquisition: true,
  isScanning,
  access,
  lanUrls: () => access.urls(server.address().port),
  apiKeys,
  reconcileScans: async () => {
    if (await isScanning()) return [];
    return store.reconcileRunningScans({ olderThan: new Date(Date.now() - 2 * 60_000).toISOString() });
  },
  accessStatus: () => access.status(),
  readScanProgress: () => readProgress(root),
  imagingStatus: () => ({ ...backfillSnapshots.progress, queue: store.snapshotQueue(20) }),
  backupStatus: () => readBackupStatus(root),
  runBackupNow: () => runDailyBackup({ force: true }),
});
access.start({ root, port: server.address().port, log: message => console.error(message) });
console.log(`Mở http://127.0.0.1:${server.address().port} · máy khác qua ${access.name}: ${access.urls(server.address().port).join(' ')}`);
// Đọc bù tên miền: lúc bật máy chủ, sau mỗi lượt quét và cứ 30 phút một lần.
const runBackfill = () => void backfillDomains({ store }).catch(error => console.error(`Đọc bù tên miền: ${error.message}`));
setImmediate(runBackfill);
setInterval(runBackfill, 30 * 60_000).unref();
const backfillSnapshots = createSnapshotBackfill({ store });
const runSnapshots = () => void backfillSnapshots().catch(error => console.error(`Chụp bù ảnh: ${error.message}`));
setImmediate(runSnapshots);
setInterval(runSnapshots, 30 * 60_000).unref();
// Sao lưu mã hoá lên Google Drive: mỗi ngày một bản, sau 03:00 (sau lượt quét 02:00), khi không quét.
let backingUp = false;
const runDailyBackup = async ({ force = false } = {}) => {
  if (backingUp) return { ok: false, error: 'Đang sao lưu' };
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', hour12: false }));
  if (!force && (hour < 3 || await isScanning() || !backupDue(await readBackupStatus(root)))) return null;
  backingUp = true;
  try {
    let configuredDir = null;
    try { configuredDir = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))?.backup?.dir ?? null; } catch {}
    const result = await runBackup({ root, configuredDir });
    (result.ok ? console.log : console.error)(result.ok ? `Đã sao lưu ${result.file} (${Math.round(result.bytes / 1048576)} MB) vào Google Drive`
      : `Sao lưu lỗi: ${result.error}`);
    return result;
  } finally {
    backingUp = false;
  }
};
setTimeout(() => void runDailyBackup().catch(error => console.error(`Sao lưu: ${error.message}`)), 60_000).unref();
setInterval(() => void runDailyBackup().catch(error => console.error(`Sao lưu: ${error.message}`)), 30 * 60_000).unref();

// Lượt quét theo lịch có thể chạy bên ngoài máy chủ.
const lastScanKey = () => JSON.stringify(store.getScanLog().at(-1));
let completedScan = lastScanKey();
const checkCompletedScan = async () => {
  try {
    const key = lastScanKey();
    if (key === completedScan || await isScanning()) return;
    const latest = lastScanKey();
    if (latest === completedScan) return;
    completedScan = latest;
    runSnapshots();
  } catch (error) {
    console.error(`Kiểm tra lượt quét để chụp bù ảnh: ${error.message}`);
  }
};
setInterval(checkCompletedScan, 15_000).unref();
afterScan = fullScan => {
  if (fullScan) runBackfill();
  checkCompletedScan();
};

// Không còn tự lấy quốc gia nền: quốc gia chỉ lấy khi người dùng bấm nút trong chi tiết quảng cáo.

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { access.stop(); process.exit(0); });

// Tự kiểm tra Google đã bỏ chặn chưa: hết thời gian nghỉ mà lượt gần nhất vẫn là "bị chặn"
// thì gửi đúng 1 lần hỏi nhẹ. Qua → quét lại bình thường; còn chặn → nghỉ tiếp 6 tiếng.
const probeTimer = setInterval(async () => {
  try {
    if (await isScanning()) return;
    const log = (await store.getScanLog?.()) ?? [];
    // Lượt chặn gần nhất mà sau đó chưa có lượt quét đầy đủ nào qua được (bỏ qua lượt nhẹ/nghỉ).
    const last = [...log].reverse().find(entry => entry.status === 'blocked' || ((entry.status === 'ok' || entry.status === 'partial') && !entry.light));
    if (last?.status !== 'blocked') return;
    const resume = last.resumeAt ? Date.parse(last.resumeAt) : Date.parse(last.at) + 6 * 3600_000;
    if (Date.now() < resume) return;
    console.error('Hết thời gian nghỉ — kiểm tra Google đã bỏ chặn chưa.');
    await triggerScan(() => {}, null, null, { probe: true }).catch(() => {});
  } catch (error) {
    console.error(`Kiểm tra bỏ chặn: ${error.message}`);
  }
}, 10 * 60_000);
probeTimer.unref();

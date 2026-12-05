import { existsSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BlockedError, isoToRegionId } from '../src/atc.js';
import { runCompetition } from '../src/competition.js';
import { openChromeClient } from '../src/browser.js';
import { ScanBusyError, withLock } from '../src/lock.js';
import { REST_MS, scanResumeAt } from '../src/scan-rest.js';
import { runScan } from '../src/scanner.js';
import { acquireTabBudget, TabLimitError } from '../src/tab-guard.js';
import { createProgressTracker, progressPath } from '../src/scan-progress.js';
import { createStore } from '../src/store.js';
import { vietnamDate } from '../src/time-report.js';
import { syncToGitHub } from '../src/sync.js';

const execFileAsync = promisify(execFile);
const sqliteSidecars = [':(exclude)data/atc.db-wal', ':(exclude)data/atc.db-shm'];

function syncData(root) {
  return syncToGitHub(root, (command, args, options) => {
    const paths = args.at(-2) === '--' && args.at(-1) === 'data' ? [...args, ...sqliteSidecars] : args;
    return execFileAsync(command, paths, options);
  });
}

export async function backfillRegions({ store, isScanning, triggerScan, now = Date.now }) {
  if (await isScanning() || scanResumeAt(await store.getScanLog(), now())) return;
  const candidates = await store.creativesNeedingRegions(5, { now: new Date(now()), runningWithoutRegions: true });
  if (candidates.length && !await isScanning()) {
    await triggerScan(() => {}, null, candidates.map(({ creativeId }) => creativeId), { automatic: true });
  }
}

const regionsWatchId = 'regions';

async function lookupCreativeRegions({ store, client, creativeIds, scannedAt, scanId, tracker, log }) {
  const entry = { at: scannedAt.toISOString(), watched: 0, newAds: 0, scanId, status: 'ok' };
  const progress = (type, fields) => tracker.handle({ type, watchId: regionsWatchId, ...fields });
  try {
    let done = 0;
    let failures = 0;
    let stoppedEarly = false;
    const stats = { attempted: 0, ok: 0, failed: 0 };
    progress('regions', { done, total: creativeIds.length });
    for (const creativeId of creativeIds) {
      const advertiserId = await store.getCreativeAdvertiserId(creativeId);
      if (!advertiserId) {
        if (creativeIds.length === 1) throw new Error('Không tìm thấy nhà quảng cáo của mẫu này.');
        progress('regions', { done: ++done, total: creativeIds.length });
        continue;
      }
      let regions = null;
      try {
        regions = await client.lookupRegions({ advertiserId, creativeId });
      } catch (error) {
        // Chặn / phản hồi lạ thì dừng cả lượt; lỗi thường (hết giờ…) chỉ tính là một mẫu chưa lấy được.
        if (error instanceof BlockedError || error?.name === 'UnexpectedResponseError') throw error;
        log(`Quốc gia ${creativeId}: lỗi ${error.message}`);
      }
      await store.setCreativeRegions(creativeId, regions, scannedAt);
      stats.attempted++;
      stats[regions === null ? 'failed' : 'ok']++;
      progress('regions', { done: ++done, total: creativeIds.length });
      // Cả dự án: 3 mẫu liền không lấy được thì dừng để khỏi dồn yêu cầu lên Google.
      failures = regions === null ? failures + 1 : 0;
      if (failures >= 3) {
        stoppedEarly = true;
        break;
      }
    }
    entry.regions = { ...stats, total: creativeIds.length };
    // Chỉ "ổn" khi lấy được tất cả; còn mẫu lỗi / dừng sớm thì "chưa đủ" kèm lý do.
    if (stats.failed || stoppedEarly) {
      entry.status = 'partial';
      entry.partialReasons = [
        ...(stats.failed ? [`${stats.failed}/${stats.attempted} mẫu chưa lấy được quốc gia`] : []),
        ...(stoppedEarly ? [`dừng sau 3 mẫu liền không lấy được (${done}/${creativeIds.length})`] : []),
      ];
    }
    progress('done');
  } catch (error) {
    log(error);
    const blocked = error instanceof BlockedError;
    progress('error', { blocked });
    entry.status = blocked ? 'blocked' : 'error';
    entry.error = blocked || error?.name === 'UnexpectedResponseError' ? error.message : 'Không lấy được quốc gia.';
    if (error?.kind) entry.errorKind = error.kind;
  }
  return entry;
}

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

export async function scanOnce({
  root = projectRoot, store = createStore(root), open = openChromeClient,
  sync = syncData, log = console.error, onAcquired = () => {}, watchId = null, creativeIds = null, probe = false,
  manual = false, quick = false, requestId = null, brandCount = null, presetScanId = null,
  tabBudget = () => acquireTabBudget({ log }),
} = {}) {
  // Lượt do máy chủ mở sẵn (có biên nhận): kết thúc sớm vẫn phải chốt trạng thái, không để "running" mồ côi.
  const finishPreset = async (fields) => {
    if (presetScanId) await store.appendScanLog({ scanId: presetScanId, at: new Date().toISOString(), watched: 0, newAds: 0,
      ...(requestId ? { requestId } : {}), ...fields });
  };
  return withLock(join(root, 'data', '.scan.lock'), async () => {
    if (!creativeIds) await store.purgeExpiredTrash?.();
    const history = (await store.getScanLog?.()) ?? [];
    // Người dùng tự bấm quét thì quét luôn (đầy đủ); thời gian nghỉ chỉ áp cho lượt tự động.
    const resumeAt = manual ? null : scanResumeAt(history);
    if ((creativeIds || brandCount) && resumeAt) {
      throw Object.assign(new Error('Đang tạm nghỉ sau khi Google chặn.'), {
        code: 'SCAN_COOLDOWN', resumeAt,
      });
    }
    const watches = creativeIds ? [] : await store.allWatches();
    const brandWatch = brandCount ? watches.find(watch => watch.id === brandCount.watchId) : null;
    if (brandCount && brandWatch?.type !== 'domain') throw new Error('Không tìm thấy mục dự án để đếm theo nước.');
    if (watchId && !watches.some(watch => watch.id === watchId)) throw new Error('Không tìm thấy mục theo dõi.');
    // Lượt quét không lấy quốc gia (chỉ lấy khi bấm nút "Lấy quốc gia" trong chi tiết quảng cáo).
    const scanOptions = { onlyWatchIds: watchId ? [watchId] : null, maxDetails: 0 };
    // Kiểm tra Google đã bỏ chặn chưa: chỉ 1 lần hỏi (1 trang của 1 mục), không ảnh, không quốc gia.
    if (probe) {
      if (resumeAt || !watches.length) {
        onAcquired();
        await finishPreset({ status: 'cooldown', resumeAt });
        return { status: 'cooldown', resumeAt };
      }
      Object.assign(scanOptions, { onlyWatchIds: [watches[0].id], maxPages: 1, maxDetails: 0, skipCaptures: true });
    }
    // Đếm nhanh: nhà quảng cáo chưa có dữ liệu hôm nay — 1 trang mỗi bên, không ảnh, không quốc gia.
    if (quick) {
      const today = vietnamDate(new Date().toISOString());
      const pending = new Set(await store.watchesWithoutScanOn(today));
      const ids = watches.filter(watch => pending.has(watch.id)).map(watch => watch.id);
      if (!ids.length) {
        onAcquired();
        log('Không có nhà quảng cáo nào cần đếm nhanh.');
        await finishPreset({ status: 'ok', note: 'Không có nhà quảng cáo nào cần đếm nhanh.' });
        return 'ok';
      }
      Object.assign(scanOptions, { onlyWatchIds: ids, maxPages: 1, maxDetails: 0, skipCaptures: true, light: true, quick: true });
    } else if (resumeAt) {
      const eligible = [];
      if (watchId) eligible.push(watchId);
      else for (const watch of watches) if (!(await store.getAds(watch.id))) eligible.push(watch.id);
      if (!eligible.length) {
        onAcquired();
        log('Đang nghỉ sau khi bị Google chặn — chưa quét lại.');
        await store.appendScanLog({ ...(presetScanId ? { scanId: presetScanId } : {}), ...(requestId ? { requestId } : {}),
          at: new Date().toISOString(), status: 'cooldown', resumeAt, watched: 0, newAds: 0 });
        return { status: 'cooldown', resumeAt };
      }
      Object.assign(scanOptions, { onlyWatchIds: eligible, maxPages: 2, maxDetails: 0, light: true });
    }
    const scanTarget = creativeIds ? regionsWatchId : brandCount ? 'brand-count' : watchId;
    const withRest = value => ({
      ...value,
      ...(scanTarget ? { watchId: scanTarget } : {}),
      ...(scanOptions.light ? { light: true } : {}),
      ...(scanOptions.quick ? { quick: true } : {}),
      ...(probe ? { probe: true } : {}),
      ...(requestId ? { requestId } : {}),
      ...(value.status === 'blocked'
        ? { resumeAt: new Date(Date.parse(value.at) + REST_MS).toISOString() }
        : resumeAt ? { resumeAt } : {}),
    });
    let client;
    let entry;
    const scannedAt = new Date();
    let scanId = presetScanId ?? await store.beginScan?.(scannedAt.toISOString(), scanTarget, requestId);
    const tracker = createProgressTracker({ file: progressPath(root), scanId, requestId });
    if (creativeIds) tracker.handle({ type: 'start', watchIds: [regionsWatchId] });
    if (brandCount) tracker.handle({ type: 'start', watchIds: ['brand-count'] });
    onAcquired();
    try {
      let showWindow = false;
      try { showWindow = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))?.showBrowser === true; } catch {}
      // Trước khi quét: đếm tab ATC đang mở trên máy; cả máy tối đa 2 tab ATC cùng lúc.
      const maxTabs = await tabBudget();
      // Quét quốc gia nhiều mẫu (cả dự án): giãn 25–40 giây giữa các trang để Google không chặn
      // (đêm 30/11, giãn 8–12 giây thì bị chặn sau 13 mẫu).
      const bulkRegions = creativeIds?.length > 1 ? { minDelayMs: 25_000, jitterMs: 15_000 } : {};
      client = await open({ profileDir: join(root, 'chrome-profile'), headless: !showWindow, debugDir: creativeIds ? undefined : join(root, 'logs'), maxTabs, ...bulkRegions });
    } catch (error) {
      log(error);
      entry = {
        at: scannedAt.toISOString(), watched: 0, newAds: 0, scanId,
        status: error instanceof BlockedError ? 'blocked' : 'error',
        error: error instanceof BlockedError || error?.name === 'UnexpectedResponseError' ? error.message
          : error instanceof TabLimitError ? error.message : 'Không mở được trình duyệt.',
        ...(error?.kind ? { errorKind: error.kind } : {}),
      };
      scanId = await store.appendScanLog(withRest(entry));
      if (creativeIds) {
        tracker.handle({ type: 'error', watchId: regionsWatchId, blocked: entry.status === 'blocked' });
        tracker.finish(entry);
      }
    }
    if (client) {
      try {
        if (creativeIds) {
          entry = await lookupCreativeRegions({ store, client, creativeIds, scannedAt, scanId, tracker, log });
          scanId = await store.appendScanLog(withRest(entry));
        } else if (brandCount) {
          entry = { at: scannedAt.toISOString(), watched: 0, newAds: 0, scanId, status: 'ok', brandWatchId: brandWatch.id };
          try {
            Object.assign(entry, await runCompetition({
              store, client, watch: brandWatch, regionIds: brandCount.regionIds, profileId: brandCount.profileId,
              excludeAdvertiserIds: brandCount.exclude ?? [], scanId, now: () => new Date(), requestId, log,
              progress: ({ done, total }) => tracker.handle({ type: 'regions', watchId: 'brand-count', done, total }),
            }));
            tracker.handle({ type: 'done', watchId: 'brand-count' });
          } catch (error) {
            log(error);
            const blocked = error instanceof BlockedError;
            tracker.handle({ type: 'error', watchId: 'brand-count', blocked });
            Object.assign(entry, { status: blocked ? 'blocked' : 'error', error: error.message, ...(error?.kind ? { errorKind: error.kind } : {}) });
          }
          scanId = await store.appendScanLog(withRest(entry));
        } else await runScan({
          store, client, log, ...scanOptions, skipCaptures: Boolean(scanOptions.skipCaptures || (watchId && scanOptions.light)),
          scanId, now: () => scannedAt, progress: event => tracker.handle(event),
          record: async value => {
            entry = value;
            scanId = await store.appendScanLog(withRest(value));
          },
        });
      } finally {
        tracker.finish(entry);
        try {
          await client.close();
        } catch (error) {
          log(error);
        }
      }
    }
    if (creativeIds || brandCount) return entry.status;
    const checkpointed = await store.checkpoint();
    const syncResult = checkpointed ? await sync(root)
      : { pushed: false, reason: 'Dữ liệu đang được sử dụng.' };
    await store.setScanSync(scanId, syncResult);
    return entry.status;
  });
}

export function scanFromArgs(args, options) {
  const watchId = args.find(arg => arg.startsWith('--watch='))?.slice(8) ?? null;
  if (watchId === '') throw new Error('Vui lòng chọn mục theo dõi.');
  const regionsArg = args.find(arg => arg.startsWith('--regions='));
  const ids = regionsArg?.slice('--regions='.length).split(',');
  if (ids && (watchId || ids.length > 500 || ids.some(id => !/^CR\d+$/.test(id)))) {
    throw new Error('Chọn từ một đến 500 mẫu quảng cáo hợp lệ.');
  }
  const probe = args.includes('--probe');
  const manual = args.includes('--manual');
  const quick = args.includes('--quick');
  const requestId = args.find(arg => arg.startsWith('--request-id='))?.slice('--request-id='.length) || null;
  const presetArg = Number(args.find(arg => arg.startsWith('--scan-id='))?.slice('--scan-id='.length));
  options = { ...options, presetScanId: Number.isSafeInteger(presetArg) && presetArg > 0 ? presetArg : null };
  const brandArg = args.find(arg => arg.startsWith('--brand-count='))?.slice('--brand-count='.length);
  if (brandArg != null) {
    const countries = (args.find(arg => arg.startsWith('--countries='))?.slice('--countries='.length) ?? '').split(',').filter(Boolean);
    const regionIds = [...new Set(countries.map(isoToRegionId))];
    if (!brandArg || countries.length > 10 || regionIds.some(id => id == null)) {
      throw new Error('Chọn một mục dự án và tối đa 10 mã nước hợp lệ (vd. US,DE).');
    }
    const profileId = args.find(arg => arg.startsWith('--profile='))?.slice('--profile='.length) || null;
    const exclude = (args.find(arg => arg.startsWith('--exclude='))?.slice('--exclude='.length) ?? '').split(',').filter(Boolean);
    return scanOnce({ ...options, manual, requestId, brandCount: { watchId: brandArg, regionIds, profileId, exclude } });
  }
  return scanOnce({ ...options, watchId, probe, manual, quick, requestId, creativeIds: ids ? [...new Set(ids)] : null });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Tự cập nhật máy chủ: có tệp cờ data/.restart-server và tiến trình này do máy chủ web mở
  // -> tắt máy chủ cũ để launchd bật lại bằng mã mới, rồi dừng (không quét lượt này).
  const restartFlag = join(projectRoot, 'data', '.restart-server');
  if (typeof process.send === 'function' && existsSync(restartFlag)) {
    rmSync(restartFlag, { force: true });
    console.error('Khởi động lại máy chủ web để dùng bản mới.');
    process.kill(process.ppid, 'SIGTERM');
    process.exit(0);
  }
  const notify = (state) => {
    if (process.connected) process.send(state);
  };
  try {
    const status = await scanFromArgs(process.argv.slice(2), { onAcquired: () => notify('acquired') });
    // "partial" = chạy xong nhưng chưa đủ (đã ghi lý do), không phải lỗi tiến trình.
    if (status !== 'ok' && status !== 'partial') process.exitCode = 1;
  } catch (error) {
    if (error instanceof ScanBusyError) notify('busy');
    if (error.code === 'SCAN_COOLDOWN') notify({ resumeAt: error.resumeAt });
    console.error(error.message);
    process.exitCode = 1;
    // Lượt đã có biên nhận: chốt lỗi bền vững thay vì để "running".
    const preset = Number(process.argv.find(arg => arg.startsWith('--scan-id='))?.slice('--scan-id='.length));
    if (Number.isSafeInteger(preset) && preset > 0) {
      try {
        const store = createStore(projectRoot);
        const current = store.getScan(preset);
        if (current?.status === 'running') {
          store.appendScanLog({ ...current, scanId: preset, at: current.at ?? new Date().toISOString(),
            status: error.code === 'SCAN_COOLDOWN' ? 'cooldown' : 'error', error: error.message,
            errorKind: error instanceof ScanBusyError ? 'busy' : error.code === 'SCAN_COOLDOWN' ? 'cooldown' : (error.kind ?? 'start_failed'),
            ...(error.resumeAt ? { resumeAt: error.resumeAt } : {}) });
        }
        store.close();
      } catch {}
    }
  }
}

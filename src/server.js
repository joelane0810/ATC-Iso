import { isSqliteBusy } from './db.js';
import { readFile, realpath, stat } from 'node:fs/promises';
import { ADFRAME_HTML } from './preview-snapshot.js';
import { measureMemory } from './memory.js';
import { scanResumeAt } from './scan-rest.js';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = fileURLToPath(new URL('../web/', import.meta.url));
const webFiles = new Map([['/', 'index.html'], ['/index.html', 'index.html'],
  ['/app.js', 'app.js'], ['/style.css', 'style.css'], ['/favicon.svg', 'favicon.svg'],
  ['/apple-touch-icon.png', 'apple-touch-icon.png'], ['/icon-192.png', 'icon-192.png'], ['/icon-512.png', 'icon-512.png'],
  ['/manifest.webmanifest', 'manifest.webmanifest']]);
const vietnamTime = new Intl.DateTimeFormat('vi-VN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Ho_Chi_Minh',
});

function regionsCooldown(res, resumeAt) {
  return json(res, 409, {
    error: 'Đang tạm nghỉ sau khi Google chặn — thử lại sau ' + vietnamTime.format(new Date(resumeAt)) + '.',
    code: 'SCAN_COOLDOWN', resumeAt,
  });
}

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function noContent(res) {
  res.writeHead(204);
  return res.end();
}

async function readRaw(req) {
  if (req.cachedBody) return req.cachedBody;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 16384) chunks.push(chunk);
  }
  if (size > 16384) throw new Error('Thông tin gửi quá dài.');
  req.cachedBody = Buffer.concat(chunks);
  return req.cachedBody;
}

async function readBody(req, allowEmpty = false) {
  const raw = await readRaw(req);
  const size = raw.length;
  const chunks = [raw];
  if (allowEmpty && !size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new Error('Thông tin gửi không hợp lệ.');
  }
}

async function serveFile(res, dir, name, headers = {}) {
  const type = contentTypes[extname(name).toLowerCase()];
  if (!type || name !== basename(name) || name.includes('\\')) return false;
  try {
    const root = await realpath(resolve(dir));
    const file = await realpath(join(root, name));
    const path = relative(root, file);
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return false;
    let data = await readFile(file);
    if (name === 'index.html') {
      // Gắn số phiên bản vào app.js/style.css để trình duyệt (nhất là iPhone) luôn tải bản mới sau khi cài.
      const version = async (asset) => {
        try { return Math.round((await stat(join(root, asset))).mtimeMs).toString(36); } catch { return '0'; }
      };
      const [js, css] = await Promise.all([version('app.js'), version('style.css')]);
      data = Buffer.from(String(data).replace('src="/app.js"', `src="/app.js?v=${js}"`)
        .replace('href="/style.css"', `href="/style.css?v=${css}"`));
      headers = { ...headers, 'Cache-Control': 'no-store' };
    }
    res.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(data);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return false;
    throw error;
  }
}

export async function startServer({
  store, port = 4317, host = '127.0.0.1', triggerScan, isScanning, waitForAcquisition = false, lanUrls = () => [], access = null, accessStatus = () => null, readScanProgress = () => null, imagingStatus = () => null, backupStatus = async () => null, runBackupNow = null,
  apiKeys = null, reconcileScans = async () => [],
}) {
  const inFlight = new Set();
  const validRequestId = (value) => typeof value === 'string' && /^[\w.:-]{8,128}$/.test(value);
  const profileHasWatch = async (pid, wid) => {
    if (!store.getWatchlist) return true;
    try { return (await store.getWatchlist(pid)).some(watch => watch.id === wid); } catch { return false; }
  };
  const hasCreativeForProfile = store.hasCreativeForProfile?.bind(store);
  const webStore = store.forWeb?.();
  store = webStore ?? store;
  let scanPending = false;
  let pendingWatchId = null;
  const scanning = () => scanPending || isScanning();

  const server = createServer(async (req, res) => {
    const method = req.method;
    if (access && !access.allows(req.socket.remoteAddress)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`ATC Iso chỉ mở cho máy trong mạng ${access.name}.`);
    }
    try {
      let [path] = req.url.split('?');
      const params = new URL(req.url, 'http://localhost').searchParams;
      // API có phiên bản: /api/v1/... là đường chính thức cho bên ngoài (Loomline); /api/... giữ cho giao diện.
      if (path.startsWith('/api/')) res.setHeader?.('X-API-Version', '1');
      const isV1 = path === '/api/v1' || path.startsWith('/api/v1/');
      if (isV1) path = '/api' + path.slice(7);
      // Cổng cho Loomline (mẫu GAC): /api/v1 cần khoá — khoá đọc cho GET, khoá ghi cho lệnh ghi.
      if (isV1 && apiKeys) {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const allowed = method === 'GET' ? [apiKeys.read, apiKeys.write] : [apiKeys.write];
        if (!token || !allowed.includes(token)) {
          return json(res, 401, { error: method === 'GET' ? 'Thiếu hoặc sai khoá đọc.' : 'Thiếu hoặc sai khoá ghi.', code: 'UNAUTHORIZED' });
        }
      }
      if (method === 'GET' && path === '/api/meta') {
        return json(res, 200, {
          app: 'atc-iso', apiVersion: 1, readAt: new Date().toISOString(),
          auth: { read: 'Authorization: Bearer <khoá đọc>', write: 'Authorization: Bearer <khoá ghi>' },
          requestId: 'X-Request-Id hoặc request_id; cùng mã khác nội dung → 409 REQUEST_ID_CONFLICT',
          scanStatuses: ['running', 'ok', 'partial', 'blocked', 'error', 'cooldown'],
          docs: '/api/v1/schema',
        });
      }
      // Lệnh ghi có request_id: v1 bắt buộc (header X-Request-Id / Idempotency-Key hoặc request_id trong nội dung).
      // Đã nhận rồi: cùng nội dung → phát lại biên nhận; khác nội dung → 409. Chỉ lệnh được NHẬN mới có biên nhận.
      if (method !== 'GET' && path.startsWith('/api/') && path !== '/api/backup') {
        const raw = (await readRaw(req)).toString('utf8');
        let bodyId = null;
        try { bodyId = JSON.parse(raw || '{}')?.request_id ?? null; } catch {}
        const requestId = req.headers['x-request-id'] ?? req.headers['idempotency-key'] ?? bodyId;
        if (requestId != null) {
          if (!validRequestId(requestId)) return json(res, 400, { error: 'request_id phải dài 8–128 ký tự (chữ, số, . _ : -).', code: 'BAD_REQUEST_ID' });
          let content = raw;
          try { const { request_id: _drop, ...rest } = JSON.parse(raw || '{}'); content = JSON.stringify(rest); } catch {}
          const fingerprint = `${method} ${path} ${content}`;
          const receipt = await store.getReceipt(requestId);
          if (receipt) {
            if (receipt.fingerprint !== fingerprint) {
              return json(res, 409, { error: 'request_id này đã dùng cho một lệnh khác.', code: 'REQUEST_ID_CONFLICT', requestId });
            }
            res.setHeader?.('Idempotent-Replay', 'true');
            res.writeHead(receipt.status, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(receipt.body);
          }
          if (inFlight.has(requestId)) return json(res, 409, { error: 'Lệnh cùng request_id đang được xử lý.', code: 'REQUEST_IN_FLIGHT', requestId });
          inFlight.add(requestId);
          res.on?.('close', () => inFlight.delete(requestId));
          req.requestId = requestId;
          req.requestFingerprint = fingerprint;
          // Lệnh ghi thường (không phải quét): lưu biên nhận cho lần trả lời thành công TRƯỚC khi gửi đi;
          // lưu lỗi thì trả lỗi, không im lặng.
          const writeHead = res.writeHead.bind(res);
          const end = res.end.bind(res);
          let pending = null;
          res.writeHead = (code, headers) => { pending = { code, headers }; return res; };
          res.end = (body) => {
            const finish = () => {
              inFlight.delete(requestId);
              if (pending) writeHead(pending.code, pending.headers);
              return end(body);
            };
            if (!pending || pending.code < 200 || pending.code >= 300 || req.receiptSaved) return finish();
            Promise.resolve(store.saveReceipt(requestId, fingerprint, pending.code, body == null ? '' : String(body)))
              .then(finish, (error) => {
                pending = { code: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } };
                body = JSON.stringify({ error: 'Không lưu được biên nhận: ' + error.message, code: 'RECEIPT_FAILED' });
                finish();
              });
            return res;
          };
        } else if (isV1) {
          return json(res, 400, { error: 'Lệnh ghi qua /api/v1 cần request_id.', code: 'REQUEST_ID_REQUIRED' });
        }
      }
      if (path === '/api/profiles') {
        if (method === 'GET') return json(res, 200, await store.listProfiles());
        if (method === 'POST') {
          const { name } = await readBody(req);
          if (typeof name !== 'string' || !name.trim()) throw new Error('Vui lòng nhập tên hồ sơ.');
          return json(res, 201, await store.addProfile(name.trim()));
        }
      }
      if (method === 'GET' && path === '/api/memory') return json(res, 200, await measureMemory());
      // Sức khoẻ cho Loomline: app tự báo lỗi của mình (chặn, nghỉ, mất phiên, mất tiến trình, phản hồi lạ),
      // giờ đọc, và lần đọc đủ gần nhất của từng mục. Không trả rỗng im lặng.
      if (method === 'GET' && path === '/api/health') {
        const readAt = new Date().toISOString();
        await reconcileScans().catch(() => []);
        const scansList = (await store.listScans?.(200)) ?? [];
        const active = await scanning();
        const history = (await store.getScanLog?.()) ?? [];
        const resumeAt = scanResumeAt(history);
        const last = scansList.find(scan => scan.status !== 'running') ?? null;
        const lastGood = scansList.find(scan => scan.status === 'ok' && !scan.light) ?? null;
        const perWatch = new Map();
        for (const scan of [...scansList].reverse()) {
          for (const item of scan.coverage?.items ?? []) {
            if (item.complete) perWatch.set(item.watchId, { watchId: item.watchId, lastCompleteReadAt: item.finishedAt ?? scan.at, scanId: scan.scanId });
          }
        }
        const problems = [];
        if (resumeAt) problems.push({ code: 'SCAN_COOLDOWN', message: 'Đang nghỉ sau khi Google chặn.', resumeAt });
        if (last && ['blocked', 'error'].includes(last.status)) {
          problems.push({ code: (last.errorKind ?? last.status).toUpperCase(), message: last.error ?? last.status, scanId: last.scanId, at: last.at });
        }
        const lost = scansList.filter(scan => scan.errorKind === 'process_lost' && Date.parse(scan.at) > Date.now() - 86_400_000);
        if (lost.length) problems.push({ code: 'PROCESS_LOST', message: `${lost.length} lượt quét mất tiến trình trong 24 giờ`, scanIds: lost.map(scan => scan.scanId) });
        return json(res, 200, {
          ok: problems.length === 0, app: 'atc-iso', apiVersion: 1, readAt, scanning: active,
          cooldown: resumeAt ? { resumeAt } : null,
          lastScan: last && { scanId: last.scanId, status: last.status, at: last.at, errorKind: last.errorKind ?? null, partialReasons: last.partialReasons ?? null },
          lastCompleteScanAt: lastGood?.at ?? null,
          watches: [...perWatch.values()],
          problems,
        });
      }
      // Lượt quét: tra theo số lượt hoặc theo mã yêu cầu đã gửi khi bắt đầu, để bên gọi xác nhận đã xong và đủ hay chưa.
      const scanRoute = path.match(/^\/api\/scans(?:\/(\d+))?$/);
      if (method === 'GET' && scanRoute) {
        if (scanRoute[1]) {
          const found = await store.getScan(Number(scanRoute[1]));
          return found ? json(res, 200, found) : json(res, 404, { error: 'Không có lượt quét này.' });
        }
        const requestId = params.get('requestId');
        if (requestId) {
          const found = await store.findScanByRequest(requestId);
          return found ? json(res, 200, found) : json(res, 404, { error: 'Chưa có lượt quét nào mang mã này.' });
        }
        return json(res, 200, await store.listScans(Math.min(Number(params.get('limit')) || 20, 100)));
      }
      if (method === 'POST' && path === '/api/backup' && runBackupNow) return json(res, 200, await runBackupNow());
      if (method === 'GET' && path === '/api/status') {
        const active = await scanning();
        const last = await store.getLastScan();
        const scanningWatchId = active ? (scanPending ? pendingWatchId : await store.getScanningWatchId()) : null;
        const progress = readScanProgress();
        // Tiến độ chỉ có ý nghĩa khi đang quét hoặc vừa xong (≤ 2 phút) để giao diện hiện "Xong".
        const fresh = progress && (active ? !progress.finishedAt
          : progress.finishedAt && Date.now() - Date.parse(progress.finishedAt) < 120_000);
        let images = null;
        try { images = imagingStatus(); } catch {}
        let backup = null;
        try { backup = await backupStatus(); } catch {}
        let owners = {};
        try {
          owners = active ? await store.watchOwners?.([scanningWatchId, ...(fresh ? progress.order ?? [] : [])]) ?? {} : {};
        } catch {}
        return json(res, 200, { scanning: active, scanningWatchId, last, lanUrls: lanUrls(),
          ...(Object.keys(owners).length ? { owners } : {}),
          ...(backup ? { backup } : {}), ...(images ? { images } : {}),
          ...(fresh ? { progress } : {}), ...(progress ? { lastRun: progress } : {}), ...(accessStatus() ? { gateway: accessStatus() } : {}) });
      }
      if (method === 'GET' && path === '/api/suggest') {
        return json(res, 200, await store.suggest(params.get('q') ?? ''));
      }
      const regionsRoute = path.match(/^\/api\/profiles\/([\w-]+)\/creatives\/([^/]*)\/regions$/);
      const groupRegionsRoute = path.match(/^\/api\/profiles\/([\w-]+)\/watches\/([a-z0-9-]+)\/(group-regions|regions)$/i);
      const brandRoute = path.match(/^\/api\/profiles\/([\w-]+)\/watches\/([a-z0-9-]+)\/(brand-count|countries|competition)$/i);
      // Số nhà quảng cáo theo nước của một mục dự án (đọc ATC có lọc nước + từ dữ liệu quốc gia đã lấy).
      if (method === 'GET' && brandRoute && brandRoute[3] === 'countries') {
        if (!await profileHasWatch(brandRoute[1], brandRoute[2])) return json(res, 404, { error: 'Hồ sơ này không theo dõi mục đó.', code: 'NOT_FOUND' });
        return json(res, 200, await store.brandCountries(brandRoute[1], brandRoute[2]));
      }
      // Kết quả đối thủ bất biến: ?scanId= cho một lượt cụ thể, không có thì lượt đủ gần nhất (?latest=any lấy cả lượt thiếu).
      if (method === 'GET' && brandRoute && brandRoute[3] === 'competition') {
        if (!await profileHasWatch(brandRoute[1], brandRoute[2])) return json(res, 404, { error: 'Hồ sơ này không theo dõi mục đó.', code: 'NOT_FOUND' });
        const scanParam = params.get('scanId');
        const found = scanParam
          ? await store.getCompetitionResult(scanParam)
          : await store.latestCompetitionResult(brandRoute[2], { completeOnly: params.get('latest') !== 'any' });
        if (!found || found.watchId !== brandRoute[2]) {
          return json(res, 404, { error: 'Chưa có kết quả đối thủ cho mục này.', code: 'NO_RESULT', readAt: new Date().toISOString() });
        }
        return json(res, 200, found);
      }
      let brandCount = null;
      if (method === 'POST' && brandRoute && ['brand-count', 'competition'].includes(brandRoute[3])) {
        const { countries = [], excludeAdvertiserIds = [] } = await readBody(req);
        const codes = Array.isArray(countries) ? [...new Set(countries.map(code => String(code).toUpperCase()))] : null;
        const minimum = brandRoute[3] === 'brand-count' ? 1 : 0;
        if (!codes || codes.length < minimum || codes.length > 10 || codes.some(code => !/^[A-Z]{2}$/.test(code))) {
          return json(res, 400, { error: `Gửi từ ${minimum} đến 10 mã nước hai chữ (vd. ["US","DE"]).`, code: 'BAD_COUNTRIES' });
        }
        const exclude = Array.isArray(excludeAdvertiserIds) ? [...new Set(excludeAdvertiserIds.map(String))] : null;
        if (!exclude || exclude.length > 50 || exclude.some(id => !/^AR\d{6,30}$/.test(id))) {
          return json(res, 400, { error: 'excludeAdvertiserIds là danh sách tối đa 50 mã AR….', code: 'BAD_EXCLUDE' });
        }
        brandCount = { watchId: brandRoute[2], countries: codes, profileId: brandRoute[1], exclude };
      }
      if (method === 'POST' && (path === '/api/scan' || regionsRoute || groupRegionsRoute || brandCount)) {
        let watchId = null;
        let creativeIds;
        let automatic = false;
        let quick = false;
        // Mã của lượt quét này: dùng Idempotency-Key nếu có, không thì tạo mới. Tra lại bằng GET /api/v1/scans?requestId=…
        const requestId = req.requestId ?? randomUUID();
        if (regionsRoute) {
          const [, , creativeId] = regionsRoute;
          if (!/^CR\d+$/.test(creativeId)) return json(res, 409, { error: 'Mã mẫu quảng cáo không hợp lệ.' });
          creativeIds = [creativeId];
          automatic = (await readBody(req, true)).automatic === true;
        } else if (brandCount) {
          // đã kiểm ở trên
        } else if (groupRegionsRoute) {
          // Lấy quốc gia cho mọi mẫu của một nhóm (vd. một dự án trong nhà quảng cáo).
          const [, pid, wid, kind] = groupRegionsRoute;
          const { key = null } = await readBody(req, true);
          // "regions": cả dự án (mọi nhà quảng cáo); "group-regions": một nhóm trong mục.
          if (kind === 'group-regions' && (typeof key !== 'string' || !key)) return json(res, 409, { error: 'Nhóm không hợp lệ.' });
          creativeIds = await store.groupCreativeIds(pid, wid, kind === 'regions' ? null : key);
          if (!creativeIds.length) {
            return json(res, 409, { error: 'Mọi mẫu ở đây đã có quốc gia trong 24 giờ qua.' });
          }
        } else {
          const body = await readBody(req, true);
          ({ watchId = null } = body);
          quick = body.quick === true && watchId === null;
          if (watchId !== null && (typeof watchId !== 'string' || !/^[a-z0-9-]+$/i.test(watchId))) {
            throw new Error('Mục theo dõi không hợp lệ.');
          }
        }
        if (await scanning() || scanPending) return json(res, 409, { error: 'Đang có lượt quét.', code: 'SCAN_BUSY', readAt: new Date().toISOString() });
        scanPending = true;
        pendingWatchId = brandCount ? 'brand-count' : regionsRoute || groupRegionsRoute ? 'regions' : quick ? 'quick' : watchId;
        let validated = false;
        try {
          if (regionsRoute) {
            const [, pid, creativeId] = regionsRoute;
            if (!await hasCreativeForProfile(pid, creativeId)) {
              return json(res, 409, { error: 'Không tìm thấy mẫu quảng cáo trong hồ sơ này.' });
            }
          }
          if (watchId && store.isWatchActive && !await store.isWatchActive(watchId)) {
            throw Object.assign(new Error('Không tìm thấy mục theo dõi.'), { code: 'NOT_FOUND' });
          }
          // Lệnh theo hồ sơ: hồ sơ phải đang theo dõi mục đó.
          const scoped = brandRoute ?? groupRegionsRoute;
          if (scoped && !await profileHasWatch(scoped[1], scoped[2])) {
            return json(res, 404, { error: 'Hồ sơ này không theo dõi mục đó.', code: 'NOT_FOUND' });
          }
          // Lệnh từ Loomline (v1) tôn trọng giờ nghỉ sau khi bị chặn; chỉ bấm tay trên app mới được vượt.
          if (isV1 && store.getScanLog) {
            const resumeAt = scanResumeAt(await store.getScanLog());
            if (resumeAt) return json(res, 409, { error: 'Đang nghỉ sau khi Google chặn.', code: 'SCAN_COOLDOWN', resumeAt, readAt: new Date().toISOString() });
          }
          validated = true;
        } finally {
          if (!validated) {
            scanPending = false;
            pendingWatchId = null;
          }
        }
        // Mở lượt + biên nhận trong cùng một giao dịch, trước khi chạy tiến trình quét.
        let scanId = null;
        if (store.beginScanWithReceipt) {
          try {
            scanId = await store.beginScanWithReceipt({
              at: new Date().toISOString(), watchId: pendingWatchId, requestId,
              fingerprint: req.requestFingerprint ?? `ui ${method} ${path} ${requestId}`,
              kind: brandCount ? 'competition' : creativeIds ? 'regions' : quick ? 'quick' : 'scan',
            });
            req.receiptSaved = true;
          } catch (error) {
            scanPending = false;
            pendingWatchId = null;
            throw error;
          }
        }
        const accepted = new Promise((resolve, reject) => {
          let acknowledged = false;
          const acquired = () => {
            acknowledged = true;
            resolve({});
          };
          Promise.resolve().then(() => triggerScan(acquired, watchId, creativeIds, { ...(quick ? { quick } : { automatic }), requestId, scanId, manual: !isV1, ...(brandCount ? { brandCount } : {}) })).then(acquired, (error) => {
            if (error.code === 'SCAN_BUSY') resolve({ busy: true });
            else if (error.code === 'SCAN_COOLDOWN') resolve({ resumeAt: error.resumeAt });
            else {
              reject(Object.assign(new Error(error.message), { code: 'SCAN_START_FAILED' }));
              if (!waitForAcquisition || acknowledged) console.error('Không thể hoàn tất lượt quét:', error.message);
            }
          }).finally(() => { scanPending = false; pendingWatchId = null; });
          if (!waitForAcquisition) acquired();
        });
        const { busy, resumeAt } = await accepted;
        if (busy) return json(res, 409, { error: 'Đang có lượt quét.' });
        if (resumeAt) return regionsCooldown(res, resumeAt);
        return json(res, 202, { scanning: true, requestId, ...(scanId ? { scanId } : {}) });
      }

      const profile = path.match(/^\/api\/profiles\/([\w-]+)\/(watchlist|ads|summary|series|groups|trash)(?:\/([\w.-]+))?$/);
      if (profile) {
        const [, pid, resource, wid] = profile;
        if (resource === 'groups') {
          if (method === 'GET' && !wid) return json(res, 200, await store.getGroups(pid));
          if (method === 'POST' && !wid) {
            const { name, kind } = await readBody(req);
            return json(res, 201, await store.addGroup(pid, name, kind));
          }
          if (method === 'PATCH' && wid) {
            const { name } = await readBody(req);
            return json(res, 200, await store.renameGroup(pid, wid, name));
          }
          if (method === 'DELETE' && wid) {
            await store.removeGroup(pid, wid);
            return noContent(res);
          }
        }
        if (resource === 'trash') {
          if (method === 'GET' && !wid) return json(res, 200, await store.getTrash(pid));
          if (method === 'POST' && (wid === 'restore' || wid === 'purge')) {
            const { ids } = await readBody(req);
            if (wid === 'restore') await store.restoreWatches(pid, ids);
            else await store.purgeWatches(pid, ids);
            return noContent(res);
          }
        }
        if (resource === 'watchlist') {
          if (method === 'GET' && !wid) return json(res, 200, await store.getWatchlist(pid));
          if (method === 'POST' && !wid) {
            const { input, region = null, groupId } = await readBody(req);
            if (typeof input !== 'string' || !input.trim()) {
              throw new Error('Vui lòng nhập tên miền hoặc link nhà quảng cáo.');
            }
            if (region !== null && (!Number.isSafeInteger(region) || region <= 0)) {
              throw new Error('Khu vực không hợp lệ.');
            }
            return json(res, 201, await store.addWatch(pid, input, region, undefined, groupId));
          }
          if (method === 'POST' && wid === 'delete') {
            const { ids } = await readBody(req);
            await store.removeWatches(pid, ids);
            return noContent(res);
          }
          if (method === 'PATCH' && wid) {
            const { groupId } = await readBody(req);
            return json(res, 200, await store.setWatchGroup(pid, wid, groupId));
          }
          if (method === 'DELETE' && wid && wid !== '.' && wid !== '..') {
            await store.removeWatch(pid, wid);
            return noContent(res);
          }
        }
        if (method === 'GET' && resource === 'summary' && !wid) {
          return json(res, 200, await store.getSummary(pid, {
            window: params.get('window') ?? 'day', from: params.get('from'), to: params.get('to'),
          }));
        }
        if (method === 'GET' && resource === 'series' && !wid) {
          return json(res, 200, await store.getSeries(pid, {
            watchId: params.get('watchId') || null, group: params.get('group'),
            from: params.get('from'), to: params.get('to'),
            days: params.has('days') ? Number(params.get('days')) : undefined,
          }));
        }
        if (method === 'GET' && resource === 'ads' && !wid) {
          const filters = {
            filter: params.get('filter') || 'all',
            q: params.get('q') || '',
            format: params.get('format') || '',
          };
          if (params.has('watchId')) filters.watchId = params.get('watchId');
          if (params.has('group')) filters.group = params.get('group');
          if (params.has('from')) filters.from = params.get('from');
          if (params.has('to')) filters.to = params.get('to');
          return json(res, 200, await store.listAdsForProfile(pid, filters, new Date()));
        }
      }

      if (method === 'GET' && path === '/adframe') {
        // Khung vẽ quảng cáo cho bản xem trước trực tiếp (giống /adframe của ATC).
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(ADFRAME_HTML);
      }
      if (method === 'GET') {
        const name = webFiles.get(path);
        if (name && await serveFile(res, webDir, name, { 'Cache-Control': 'no-cache' })) return;
        if (path.startsWith('/images/')) {
          let image;
          try {
            image = decodeURIComponent(path.slice('/images/'.length));
          } catch {
            return json(res, 404, { error: 'Không tìm thấy.' });
          }
          if (/^[\w.-]+\.(png|jpe?g)$/i.test(image) &&
              await serveFile(res, await store.imagesDir(), image)) return;
        }
      }
      return json(res, 404, { error: 'Không tìm thấy.' });
    } catch (error) {
      if (isSqliteBusy(error)) {
        return json(res, 503, { error: 'Đang cập nhật dữ liệu, thử lại sau vài giây' });
      }
      if (error.code === 'NOT_FOUND') return json(res, 404, { error: error.message });
      if (error.code) {
        console.error(error);
        return json(res, 500, { error: 'Có lỗi xảy ra. Vui lòng thử lại.' });
      }
      return json(res, 400, { error: error.message });
    }
  });

  if (webStore) server.once('close', () => webStore.close());
  try {
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolveListen();
      });
    });
  } catch (error) {
    await webStore?.close();
    throw error;
  }
  return server;
}

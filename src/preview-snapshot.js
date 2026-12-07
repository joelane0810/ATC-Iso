import { chromium } from 'playwright-core';
import { isBlockedResponse } from './atc.js';
import { createDomainReader } from './domain-ocr.js';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = 'https://displayads-formats.googleusercontent.com';
// Trang chứa bản xem trước được đặt CÙNG nguồn với khung adframe (như trang ATC thật), để quảng cáo vẽ được vào khung.
const hostPage = origin + '/atc-iso-preview.html';
// Ảnh PNG nhỏ hơn mức này gần như chắc chắn là ảnh trắng.
const MIN_PNG_BYTES = 2500;
// Giống trang /adframe của ATC: nhận nội dung quảng cáo từ trang cha qua postMessage rồi vẽ ra.
export const ADFRAME_HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><script>
window.addEventListener('message', function (e) {
  if (e.source !== window.parent || !e.data || !e.data.html) return;
  document.open('text/html', 'replace');
  document.write(e.data.html);
  document.close();
});
</script></body></html>`;
const allowedHosts = ['googlevideo.com', 'gstatic.com', 'googleusercontent.com', 'googlesyndication.com', 'googleapis.com', 'ggpht.com', 'ytimg.com'];
const timeout = 20_000;
// Chữ của trang lỗi Google lọt vào ảnh chụp.
export const GOOGLE_ERROR_TEXT = /that[’']s an error|there was an error\. please try again|(?:^|\n)\s*(?:404|500|502|503)\.\s/i;

// Ảnh «rỗng»: trắng trơn, hoặc (khi có chữ đọc được để đối chiếu) gần như không màu và không có chữ —
// đúng kiểu các thanh xám của khung chờ tải. Không đo được thì không kết luận.
export function looksEmpty(stats, text = null) {
  if (!stats) return false;
  if (stats.white >= 0.995) return true;
  if (text == null) return false;
  const letters = (String(text).match(/[\p{L}\p{N}]/gu) ?? []).length;
  return letters < 12 && stats.colorful < 0.02;
}

// Chạy trong trình duyệt: thu nhỏ ảnh rồi đếm tỉ lệ điểm trắng, điểm có màu và số sắc độ khác nhau.
function imageStats(dataUrl) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onerror = () => resolve(null);
    image.onload = () => {
      const width = Math.max(1, Math.min(120, image.naturalWidth));
      const height = Math.max(1, Math.round(image.naturalHeight * width / image.naturalWidth));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, width, height);
      const { data } = context.getImageData(0, 0, width, height);
      let white = 0;
      let colorful = 0;
      const shades = new Set();
      const total = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        if (min >= 245) white++;
        if (max - min > 40) colorful++;
        shades.add((r >> 4) * 256 + (g >> 4) * 16 + (b >> 4));
      }
      resolve({ white: white / total, colorful: colorful / total, distinct: shades.size });
    };
    image.src = dataUrl;
  });
}

// Đợi ảnh bên trong mọi khung tải xong (tránh chụp trúng khung chờ xám).
function imagesLoaded() {
  return [...document.images].every((image) => image.complete);
}

function scriptUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.origin !== origin || url.username || url.password || !url.pathname.endsWith('/content.js')) return null;
    const keys = ['htmlParentId', 'responseCallback'];
    const query = url.search.slice(1).split('&').filter(part =>
      part && !keys.some(key => new URLSearchParams(part).has(key)));
    url.search = '?' + [...query, 'htmlParentId=atc-preview', 'responseCallback=atcPreviewReady'].join('&');
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function previewDocument(url) {
  const src = url.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<base href="${origin}/">
<style>html,body{margin:0;overflow:hidden} #atc-preview{width:360px;height:300px;overflow:hidden}</style>
</head><body><div id="atc-preview"></div>
<script>
  window.atcPreviewReady = ({ previewMetadata } = {}) => {
    const { width, height } = previewMetadata?.[0] ?? {};
    if (![width, height].every(value => Number.isFinite(value) && value > 0)) return;
    const target = document.getElementById('atc-preview');
    target.style.width = Math.max(1, Math.min(width, 400)) + 'px';
    target.style.height = Math.max(1, Math.min(height, 600)) + 'px';
    target.dataset.sized = 'true';
  };
</script><script async src="${src}"></script></body></html>`;
}

function previewReady(requireContent) {
  const text = document.body?.innerText?.trim() ?? '';
  if (/that[’']s an error|^(404|500)\./i.test(text)) return 'error';
  const target = document.getElementById('atc-preview');
  if (!target) return false;
  const content = target.innerText.trim() || target.querySelector(
    ':not(script, style, link, template):not([hidden])',
  );
  return Boolean(content || (!requireContent && target.dataset.sized));
}

function holdVideoStart() {
  for (const video of document.querySelectorAll('video')) {
    video.autoplay = false;
    video.pause();
    if (video.currentTime > 0) video.currentTime = 0;
  }
}

export async function createSnapshotter({ launch = options => chromium.launch(options), note = () => {}, debugDir = null } = {}) {
  let debugCount = 0;
  const browser = await launch({ channel: 'chrome', headless: true });
  let blocked = false;
  return {
    get blocked() { return blocked; },
    async snapshot(previewUrl) {
      const url = scriptUrl(previewUrl);
      if (!url || blocked) return null;
      const context = await browser.newContext({ viewport: { width: 400, height: 600 }, deviceScaleFactor: 2, serviceWorkers: 'block' });
      try {
        await context.routeWebSocket('**/*', socket => socket.close());
        // Bản xem trước cần tải thư viện từ nhiều máy chủ (Google, AMP…); chỉ chặn tuyệt đối trang ATC.
        await context.route('**/*', route => {
          const { protocol, hostname, pathname } = new URL(route.request().url());
          // Khung "adframe" vốn do trang ATC cung cấp (trang trống để quảng cáo vẽ vào) — tự trả trang trống.
          if (route.request().url() === hostPage) {
            return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: previewDocument(url) });
          }
          if (pathname === '/adframe') {
            return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
              body: ADFRAME_HTML });
          }
          const forbidden = protocol !== 'https:' || hostname === 'adstransparency.google.com';
          return forbidden ? route.abort() : route.continue();
        });
        const page = await context.newPage();
        await page.goto(hostPage, { waitUntil: 'domcontentloaded', timeout });
        const ready = await page.waitForFunction(previewReady, false, { timeout });
        if (await ready.jsonValue() === 'error' || blocked) {
          note('google-error');
          if (debugDir && debugCount++ < 3) {
            await page.screenshot({ path: join(debugDir, `loi-${debugCount}.png`) }).catch(() => {});
            await writeFile(join(debugDir, `loi-${debugCount}.txt`), await page.evaluate(() => document.body.innerText.slice(0, 2000)
              + '\n---\n' + document.documentElement.outerHTML.slice(0, 4000))).catch(() => {});
          }
          return null;
        }
        await Promise.all(page.frames().map(frame => frame.evaluate(holdVideoStart).catch(() => {})));
        await page.waitForTimeout(1500);
        // Chờ mạng lặng và ảnh trong các khung tải xong, tối đa vài giây (không bắt buộc).
        await page.waitForLoadState?.('networkidle', { timeout: 6000 }).catch(() => {});
        for (let tries = 0; tries < 12; tries++) {
          const done = await Promise.all(page.frames().map(frame => frame.evaluate(imagesLoaded).catch(() => true)));
          if (done.every(Boolean)) break;
          await page.waitForTimeout(500);
        }
        if (blocked || await page.evaluate(previewReady, true) !== true) { note('empty'); return null; }
        // Chỉ coi là mẫu hỏng khi KHUNG LỚN đang hiện trang lỗi của Google; khung đo lường ẩn/nhỏ bỏ qua.
        let visibleError = false;
        for (const frame of page.frames().filter(item => item.parentFrame())) {
          if (await frame.evaluate(previewReady, true).catch(() => false) !== 'error') continue;
          const box = await (await frame.frameElement().catch(() => null))?.boundingBox().catch(() => null);
          if (box && box.width >= 100 && box.height >= 50) visibleError = true;
        }
        if (visibleError) {
          note('google-error-frame');
          if (debugDir && debugCount++ < 3) {
            await page.screenshot({ path: join(debugDir, `khung-${debugCount}.png`) }).catch(() => {});
            const frames = await Promise.all(page.frames().map(async frame => frame.url() + ' :: '
              + (await frame.evaluate(() => document.body?.innerText?.slice(0, 300)).catch(() => '?'))));
            await writeFile(join(debugDir, `khung-${debugCount}.txt`), frames.join('\n\n')).catch(() => {});
          }
          return null;
        }
        const png = await page.locator('#atc-preview').screenshot({ timeout, animations: 'disabled' });
        if (png.length < MIN_PNG_BYTES) {
          note('blank');
          if (debugDir && debugCount++ < 3) {
            await page.screenshot({ path: join(debugDir, `trang-${debugCount}.png`), fullPage: true }).catch(() => {});
            const frames = await Promise.all(page.frames().map(async frame => frame.url() + ' :: '
              + (await frame.evaluate(() => (document.body?.innerText ?? '').slice(0, 200) + ' || '
                + document.documentElement.outerHTML.length + ' || ' + document.documentElement.outerHTML.slice(0, 1500)).catch(e => '?' + e.message))));
            const box = await page.locator('#atc-preview').boundingBox().catch(() => null);
            await writeFile(join(debugDir, `trang-${debugCount}.txt`), JSON.stringify(box) + '\n' + frames.join('\n\n')).catch(() => {});
          }
          return null;
        }
        if (looksEmpty(await this.inspect(png, page))) { note('blank'); return null; }
        return blocked ? null : png;
      } catch (error) {
        note('fail: ' + String(error?.message ?? error).split('\n')[0].slice(0, 160));
        return null;
      } finally {
        await context.close();
      }
    },
    // Số đo ảnh (trắng / có màu / số sắc độ) bằng trình duyệt; lỗi thì trả null (không kết luận).
    async inspect(png, page = null) {
      let own = null;
      try {
        if (!page) {
          own = await browser.newContext({ serviceWorkers: 'block' });
          page = await own.newPage();
        }
        return await page.evaluate(imageStats, 'data:image/png;base64,' + Buffer.from(png).toString('base64'));
      } catch {
        return null;
      } finally {
        await own?.close().catch(() => {});
      }
    },
    close: () => browser.close(),
  };
}

// Mẫu video: tệp xem trước của Google có sẵn đường dẫn ảnh bìa YouTube — tải thẳng, không cần chụp.
export function extractVideoThumbnail(script) {
  const text = String(script ?? '').replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\\//g, '/');
  const direct = text.match(/https:\/\/i\d?\.ytimg\.com\/vi\/([A-Za-z0-9_-]{11})\//);
  return direct ? `https://i.ytimg.com/vi/${direct[1]}/hqdefault.jpg` : null;
}

async function videoThumbnail(previewUrl, fetchImpl) {
  const script = await fetchImpl(previewUrl, { signal: AbortSignal.timeout(15_000) }).then(r => r.ok ? r.text() : '').catch(() => '');
  const thumbnail = extractVideoThumbnail(script);
  if (!thumbnail) return null;
  const response = await fetchImpl(thumbnail, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!response?.ok || !/^image\//.test(response.headers.get('content-type') ?? '')) return null;
  const data = Buffer.from(await response.arrayBuffer());
  return data.length > 2000 ? data : null;
}

export function createSnapshotBackfill({ store, open = createSnapshotter, pause = sleep, fetchImpl = globalThis.fetch,
  createReader = createDomainReader, auditLimit = 400 }) {
  let running = false;
  // Tiến độ lượt lấy ảnh hiện tại, để web hiển thị.
  const progress = { running: false, total: 0, done: 0, ok: 0, failed: 0, current: null, startedAt: null, finishedAt: null, recent: [] };
  const finishItem = (creativeId, ok) => {
    progress.done++;
    if (ok) progress.ok++; else progress.failed++;
    progress.recent.unshift({ creativeId, ok, at: new Date().toISOString() });
    progress.recent.length = Math.min(progress.recent.length, 20);
  };
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await store.resetSnapshotAttemptsBefore?.('2026-11-24T06:10:00.000Z');
      // Gỡ các ảnh trắng đã lỡ lưu ở bản trước.
      for (const { creativeId, image } of (await store.snapshotImages?.()) ?? []) {
        const path = join(store.imagesDir(), image.replace(/^images\//, ''));
        const size = await stat(path).then(info => info.size).catch(() => 0);
        if (size < MIN_PNG_BYTES) {
          await rm(path, { force: true });
          await store.clearCreativeImage?.(creativeId);
        }
      }
      const candidates = await store.creativesNeedingSnapshots(300);
      const toCheck = (await store.snapshotsToCheck?.(auditLimit)) ?? [];
      if (!candidates.length && !toCheck.length) return;
      Object.assign(progress, { running: true, total: candidates.length, done: 0, ok: 0, failed: 0, current: null,
        startedAt: new Date().toISOString(), finishedAt: null });
      const directory = store.imagesDir();
      const logFile = join(directory, '..', 'snapshot-log.txt');
      let current = '';
      const note = reason => appendFile(logFile, `${new Date().toISOString()} ${current} ${reason}\n`).catch(() => {});
      const debugDir = join(directory, '..', 'snapshot-debug');
      await mkdir(debugDir, { recursive: true }).catch(() => {});
      const snapshotter = await open({ note, debugDir });
      // Đọc chữ trên ảnh để loại ảnh chụp trúng trang lỗi của Google hoặc khung chờ xám (không chữ, không màu).
      // Không có bộ đọc chữ thì chỉ loại ảnh trắng trơn.
      let reader = null;
      const badImage = async (png) => {
        if (reader === null) reader = await createReader().catch(() => false);
        const text = reader?.text ? await reader.text(png).catch(() => null) : null;
        if (text && GOOGLE_ERROR_TEXT.test(text)) return 'google-error-text';
        return looksEmpty(await snapshotter.inspect?.(png), text) ? 'empty-image' : null;
      };
      try {
        // Soát ảnh đã lưu: ảnh trắng, khung chờ xám, trang lỗi → bỏ ảnh, đưa lại vào hàng chụp.
        for (const { creativeId, image } of toCheck) {
          const path = join(directory, image.replace(/^images\//, ''));
          const png = await readFile(path).catch(() => null);
          const bad = !png || await badImage(png);
          if (bad) {
            await rm(path, { force: true });
            await store.clearCreativeImage(creativeId);
            await note(`removed ${creativeId}`);
          } else await store.markSnapshotChecked(creativeId);
        }
        let attempted = false;
        for (const { creativeId, previewUrl, format } of candidates) {
          if (!/^CR\d+$/.test(creativeId) || !await store.claimSnapshot(creativeId)) continue;
          if (attempted) await pause(300);
          attempted = true;
          current = creativeId;
          progress.current = { creativeId, format };
          if (format === 'video') {
            const jpg = await videoThumbnail(previewUrl, fetchImpl);
            if (jpg) {
              const name = creativeId + '.jpg';
              await writeFile(join(directory, name), jpg);
              await store.setCreativeImage(creativeId, 'images/' + name);
              finishItem(creativeId, true);
              continue;
            }
          }
          const png = await snapshotter.snapshot(previewUrl);
          if (snapshotter.blocked) break;
          const problem = png && await badImage(png);
          if (problem) { await note(problem); finishItem(creativeId, false); continue; }
          if (!png) { finishItem(creativeId, false); continue; }
          const filename = creativeId + '.png';
          const temporary = join(directory, filename + '.' + randomUUID() + '.tmp');
          try {
            await writeFile(temporary, png);
            await rename(temporary, join(directory, filename));
            await store.setCreativeImage(creativeId, 'images/' + filename);
            finishItem(creativeId, true);
          } finally {
            await rm(temporary, { force: true });
          }
        }
      } finally {
        await snapshotter.close();
        if (reader) await Promise.resolve(reader.close?.()).catch(() => {});
      }
    } finally {
      running = false;
      if (progress.running) Object.assign(progress, { running: false, current: null, finishedAt: new Date().toISOString() });
    }
  };
  return Object.assign(run, { progress });
}

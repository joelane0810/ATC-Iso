import { buildSearchCreativesReq, parseCreatives, regionIdToIso } from './atc.js';

const RUNNING_WINDOW = 2 * 24 * 60 * 60 * 1000;

// Đếm nhà quảng cáo đang chạy Search cho một từ khoá thương hiệu (mục dự án) ở từng nước:
// gọi ATC có lọc nước, đọc tối đa maxPages trang mỗi nước. Hết trang = đủ; còn trang = chưa đủ (ghi rõ).
export async function runBrandCount({
  store, client, watch, regionIds, maxPages = 3, now = () => new Date(), requestId = null,
  progress = () => {}, log = () => {},
}) {
  if (watch.type !== 'domain') throw new Error('Chỉ đếm theo nước cho mục dự án (từ khoá thương hiệu).');
  const at = now();
  const runningSince = at.getTime() - RUNNING_WINDOW;
  const countries = [];
  let done = 0;
  progress({ done, total: regionIds.length });
  for (const regionId of regionIds) {
    const advertisers = new Set();
    const ids = new Set();
    let running = 0;
    let pages = 0;
    let pageToken = null;
    let complete = false;
    let total = null;
    let totalMax = null;
    do {
      const response = await client.rpc('SearchService/SearchCreatives',
        buildSearchCreativesReq({ watch: { ...watch, region: regionId }, pageToken }));
      const { ads, nextToken, extra } = parseCreatives(response);
      pages++;
      if (pages === 1) {
        total = Number.isSafeInteger(Number(extra?.[4])) && extra?.[4] != null ? Number(extra[4]) : null;
        totalMax = Number.isSafeInteger(Number(extra?.[5])) && extra?.[5] != null ? Number(extra[5]) : null;
      }
      for (const ad of ads) {
        if (ids.has(ad.creativeId)) continue;
        ids.add(ad.creativeId);
        if (Date.parse(ad.lastShown) >= runningSince) {
          running++;
          advertisers.add(ad.advertiserId);
        }
      }
      if (!nextToken) { complete = true; break; }
      pageToken = nextToken;
    } while (pages < maxPages);
    const advertiserIds = [...advertisers].sort();
    await store.setBrandCount(watch.id, regionId, {
      at: at.toISOString(), advertiserIds, ads: ids.size, running, pages, complete, total, totalMax, requestId,
    });
    const iso = regionIdToIso(regionId);
    log(`${watch.value} · ${iso ?? regionId}: ${advertiserIds.length}${complete ? '' : '+'} nhà QC đang chạy`);
    countries.push({ regionId, iso, advertisers: advertiserIds.length, complete });
    progress({ done: ++done, total: regionIds.length });
  }
  const incomplete = countries.filter(country => !country.complete);
  return {
    status: incomplete.length ? 'partial' : 'ok',
    countries,
    ...(incomplete.length ? { partialReasons: [`${incomplete.length} nước còn trang sau (đọc tối đa ${maxPages} trang/nước)`] } : {}),
  };
}



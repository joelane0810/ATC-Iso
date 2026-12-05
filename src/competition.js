import { buildSearchCreativesReq, parseCreatives, regionIdToIso } from './atc.js';

// Kết quả đối thủ cho Loomline: ATC ISO là chủ của ba con số sau, tính cho một tên miền thương hiệu (mục dự án):
//   1. advertiserCount — số nhà quảng cáo Search DUY NHẤT có mẫu của đúng tên miền đang chạy trong 2 ngày
//      (có thể loại ID nhà quảng cáo của chủ);
//   2. advertiserIds — danh sách ID được tính;
//   3. countries — hợp các nước của những mẫu được tính.
// Mỗi số kèm nguồn, giờ đọc, đủ/thiếu; dữ liệu thiếu có thể làm đổi số thì value = null kèm lý do (không bao giờ 0 giả).
// Kết quả lưu bất biến theo số lượt quét.
export const WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export function normalizeHost(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '') || null;
}

export function domainMatches(domain, target) {
  const host = normalizeHost(domain);
  const brand = normalizeHost(target);
  return Boolean(host && brand) && (host === brand || host.endsWith('.' + brand));
}

async function readAll({ client, watch, region = null, maxPages, now }) {
  const ads = new Map();
  let pages = 0;
  let pageToken = null;
  let complete = false;
  let invalid = 0;
  let missingDates = 0;
  let total = null;
  let totalMax = null;
  const tokens = new Set();
  let emptyChecks = 0;
  do {
    const ask = async () => parseCreatives(await client.rpc('SearchService/SearchCreatives',
      buildSearchCreativesReq({ watch: { ...watch, region }, pageToken })));
    let parsed = await ask();
    // Trang đầu rỗng: hỏi lại một lần để xác nhận trước khi tin số 0.
    if (pages === 0 && parsed.ads.length === 0 && !parsed.nextToken) { emptyChecks++; parsed = await ask(); }
    pages++;
    invalid += parsed.invalid ?? 0;
    if (pages === 1) {
      const lower = Number(parsed.extra?.[4]);
      const upper = Number(parsed.extra?.[5]);
      total = parsed.extra?.[4] != null && Number.isSafeInteger(lower) ? lower : null;
      totalMax = parsed.extra?.[5] != null && Number.isSafeInteger(upper) ? upper : null;
    }
    for (const ad of parsed.ads) {
      if (!ad.lastShown || Number.isNaN(Date.parse(ad.lastShown))) { missingDates++; continue; }
      if (!ads.has(ad.creativeId)) ads.set(ad.creativeId, ad);
    }
    if (!parsed.nextToken) { complete = true; break; }
    if (tokens.has(parsed.nextToken)) break;
    tokens.add(parsed.nextToken);
    pageToken = parsed.nextToken;
  } while (pages < maxPages);
  return { ads: [...ads.values()], pages, complete, invalid, missingDates, total, totalMax, emptyConfirmed: emptyChecks > 0 && ads.size === 0, readAt: now().toISOString() };
}

// Đếm trên một lần đọc: mẫu đang chạy (2 ngày tính tới giờ đọc), đúng tên miền, không thuộc chủ.
function count(read, { target, exclude, storedDomains }) {
  const since = Date.parse(read.readAt) - WINDOW_MS;
  const advertisers = new Set();
  const counted = [];
  let unknownDomain = 0;
  const unknownAdvertisers = new Set();
  for (const ad of read.ads) {
    if (Date.parse(ad.lastShown) < since || exclude.has(ad.advertiserId)) continue;
    const stored = storedDomains.get(ad.creativeId);
    const domain = ad.domain?.trim() ? ad.domain : stored?.domain ?? null;
    if (!domain) {
      unknownDomain++;
      unknownAdvertisers.add(ad.advertiserId);
      continue;
    }
    if (!domainMatches(domain, target)) continue;
    advertisers.add(ad.advertiserId);
    counted.push({ creativeId: ad.creativeId, advertiserId: ad.advertiserId, domain, domainSource: ad.domain?.trim() ? 'atc' : stored?.source ?? 'atc' });
  }
  // Mẫu chưa rõ tên miền chỉ làm đổi số khi nhà QC của nó chưa được tính.
  const unresolvedAdvertisers = [...unknownAdvertisers].filter(id => !advertisers.has(id)).length;
  const reasons = [];
  if (!read.complete) reasons.push(`còn trang sau khi đã đọc ${read.pages} trang`);
  if (read.invalid) reasons.push(`${read.invalid} mẫu sai cấu trúc`);
  if (read.missingDates) reasons.push(`${read.missingDates} mẫu thiếu ngày hiển thị`);
  if (unresolvedAdvertisers) reasons.push(`${unresolvedAdvertisers} nhà QC có mẫu đang chạy chưa rõ tên miền`);
  const exact = reasons.length === 0;
  const ids = [...advertisers].sort();
  return { exact, reasons, ids, counted, unknownDomain };
}

export async function runCompetition({
  store, client, watch, profileId = null, regionIds = [], excludeAdvertiserIds = [], maxPages = 10, countryPages = 3,
  now = () => new Date(), scanId = null, requestId = null, progress = () => {}, log = () => {},
}) {
  if (watch.type !== 'domain') throw new Error('Chỉ tính kết quả đối thủ cho mục dự án (tên miền thương hiệu).');
  const exclude = new Set(excludeAdvertiserIds);
  const target = watch.value;
  const steps = 1 + regionIds.length;
  progress({ done: 0, total: steps });
  const global = await readAll({ client, watch, maxPages, now });
  const storedDomains = new Map(await store.storedDomainsFor(global.ads.map(ad => ad.creativeId)));
  const main = count(global, { target, exclude, storedDomains });
  progress({ done: 1, total: steps });
  const windowInfo = { from: new Date(Date.parse(global.readAt) - WINDOW_MS).toISOString(), to: global.readAt };
  const field = (value, exact, reasons, extra = {}) => ({
    value: exact ? value : null, complete: exact, ...(exact ? {} : { reasons, lowerBound: extra.lowerBound ?? null }),
    source: extra.source ?? 'atc_search', readAt: extra.readAt ?? global.readAt, window: windowInfo,
  });

  // Nước của các mẫu được tính: từ quốc gia đã lấy của từng mẫu (nút "Quét quốc gia").
  const regionInfo = new Map(await store.regionsFor(main.counted.map(ad => ad.creativeId)));
  const union = new Set();
  let withCountries = 0;
  let latestRegionRead = null;
  for (const ad of main.counted) {
    const info = regionInfo.get(ad.creativeId);
    if (!info?.checkedAt) continue;
    withCountries++;
    if (!latestRegionRead || info.checkedAt > latestRegionRead) latestRegionRead = info.checkedAt;
    for (const region of info.regions) if (region.iso) union.add(region.iso);
  }
  const countryReasons = [...main.reasons];
  if (withCountries < main.counted.length) countryReasons.push(`${main.counted.length - withCountries}/${main.counted.length} mẫu được tính chưa lấy quốc gia`);
  const countriesExact = countryReasons.length === 0;
  const countries = field([...union].sort(), countriesExact, countryReasons, {
    lowerBound: [...union].sort(), source: 'atc_creative_regions', readAt: latestRegionRead ?? global.readAt,
  });
  countries.coverage = { counted: main.counted.length, withCountries };

  // Đếm theo từng nước (tuỳ chọn): đọc ATC có lọc nước, mỗi nước một giờ đọc riêng.
  const byCountry = [];
  let step = 1;
  for (const regionId of regionIds) {
    const read = await readAll({ client, watch, region: regionId, maxPages: countryPages, now });
    const domains = new Map(await store.storedDomainsFor(read.ads.map(ad => ad.creativeId)));
    const result = count(read, { target, exclude, storedDomains: domains });
    await store.setBrandCount?.(watch.id, regionId, { at: read.readAt, advertiserIds: result.ids, ads: read.ads.length,
      running: result.counted.length, pages: read.pages, complete: result.exact, total: read.total, totalMax: read.totalMax, requestId });
    byCountry.push({
      iso: regionIdToIso(regionId), regionId, readAt: read.readAt, pages: read.pages,
      advertiserCount: result.exact ? result.ids.length : null, complete: result.exact,
      ...(result.exact ? {} : { reasons: result.reasons, lowerBound: result.ids.length }),
      advertiserIds: result.ids, total: read.total, totalMax: read.totalMax,
      window: { from: new Date(Date.parse(read.readAt) - WINDOW_MS).toISOString(), to: read.readAt },
    });
    log(`${target} · ${regionIdToIso(regionId)}: ${result.ids.length}${result.exact ? '' : '+'} nhà QC`);
    progress({ done: ++step, total: steps });
  }

  const result = {
    scanId, requestId, profileId, watchId: watch.id, target, readAt: global.readAt, window: windowInfo,
    excludeAdvertiserIds: [...exclude].sort(),
    fields: {
      advertiserCount: field(main.ids.length, main.exact, main.reasons, { lowerBound: main.ids.length }),
      advertiserIds: field(main.ids, main.exact, main.reasons, { lowerBound: main.ids }),
      countries,
    },
    byCountry,
    read: { pages: global.pages, complete: global.complete, ads: global.ads.length, invalid: global.invalid,
      missingDates: global.missingDates, unknownDomainRunning: main.unknownDomain, total: global.total, totalMax: global.totalMax },
  };
  const incomplete = [main, ...byCountry].some(item => item.exact === false || item.complete === false) || !countriesExact;
  result.status = incomplete ? 'partial' : 'ok';
  await store.saveCompetitionResult(result);
  return {
    status: result.status,
    ...(incomplete ? { partialReasons: [...new Set([...main.reasons, ...countryReasons,
      ...byCountry.filter(item => !item.complete).map(item => `${item.iso}: ${item.reasons.join(', ')}`)])] } : {}),
    competition: { watchId: watch.id, advertiserCount: result.fields.advertiserCount.value },
  };
}

# ATC Iso — API v1 (cho Loomline và công cụ ngoài)

Gốc: `http://atc-iso/api/v1` qua cổng (gateway) hoặc `http://127.0.0.1:4317/api/v1` trên chính máy.
Khi có cổng, máy chủ chỉ nghe 127.0.0.1 — mọi truy cập từ ngoài đi qua cổng. Mọi phản hồi có `X-API-Version: 1`.
Đường `/api/...` (không có v1) chỉ dành cho giao diện; bên ngoài dùng `/api/v1/...`.

## Khoá
`Authorization: Bearer <khoá>`. Hai khoá nằm trong `data/api-keys.json` (tự tạo lần chạy đầu, quyền 600, không vào git):
- `read` (`atcr_…`): mọi lệnh GET.
- `write` (`atcw_…`): GET và mọi lệnh ghi.
Thiếu/sai khoá → `401 UNAUTHORIZED`. Khoá đọc gửi lệnh ghi → `401`.

## Mã yêu cầu (request_id) — chống tạo trùng
Mọi lệnh ghi v1 **bắt buộc** có mã: header `X-Request-Id` (hoặc `Idempotency-Key`) hoặc `request_id` trong thân. Mã 8–128 ký tự `A-Z a-z 0-9 . _ : -`.
- Thiếu mã → `400 REQUEST_ID_REQUIRED`.
- Gửi lại cùng mã + cùng nội dung → trả đúng biên nhận lần đầu, header `Idempotent-Replay: true`, không chạy lại.
- Cùng mã, nội dung khác → `409 REQUEST_ID_CONFLICT`. Lần đầu còn đang xử lý → `409 REQUEST_IN_FLIGHT`.
- Biên nhận lưu trong SQLite **cùng giao dịch** với dòng lượt quét (không có lượt nào mà không có biên nhận và ngược lại). Chỉ lưu khi lệnh được nhận (2xx); lệnh bị từ chối (vd. đang nghỉ) không giữ mã, gửi lại sau được.

## Bắt đầu một lượt
| Lệnh | Việc |
|---|---|
| `POST /scan` `{}` | quét mọi mục; `{ "watchId": "…" }` một mục; `{ "quick": true }` đếm nhanh |
| `POST /profiles/:pid/creatives/:CR/regions` | lấy quốc gia một mẫu |
| `POST /profiles/:pid/watches/:wid/regions` | lấy quốc gia mọi mẫu của một dự án |
| `POST /profiles/:pid/watches/:wid/competition` `{ "countries": ["US"], "excludeAdvertiserIds": ["AR…"] }` | **kết quả đối thủ** (mục dưới); `countries` 0–10 nước, `excludeAdvertiserIds` ≤50 |
| `POST /profiles/:pid/watches/:wid/brand-count` | như `competition` nhưng bắt buộc 1–10 nước (giữ cho giao diện) |

Trả `202 { scanning: true, requestId, scanId }` — `scanId` có ngay khi nhận lệnh.
`409 SCAN_BUSY` khi đang có lượt khác. **Lệnh v1 tôn trọng giờ nghỉ sau chặn**: `409 SCAN_COOLDOWN` kèm `resumeAt` (nút trên giao diện của anh Dai thì vẫn chạy được).
Hồ sơ không theo dõi mục đó → `404`.

## Xác nhận đã xong
`GET /scans?requestId=<mã>` hoặc `GET /scans/:scanId` — lượt giữ mãi trong sổ, không bị xoá sau vài phút.
`GET /scans?limit=20` để xem các lượt gần đây. Lượt `running` mà tiến trình đã mất được chốt `error` / `errorKind: "process_lost"` (khi máy chủ khởi động và khi đọc `/health`).

## Trạng thái lượt (`status`)
- `running` — đang chạy.
- `ok` — xong **và đủ**: mọi mục đọc tới trang cuối (`end`), mọi mẫu lấy quốc gia đều lấy được.
- `partial` — xong nhưng **chưa đủ**, `partialReasons` ghi lý do (chạm giới hạn trang, quét nối tiếp dừng khi gặp lại mẫu cũ, chỉ đếm nhanh, mẫu sai dạng, quốc gia lỗi…). Không kết luận mẫu nào đã tắt cho mục chưa đủ (trừ quét nối tiếp sạch).
- `blocked` — Google chặn thật: `errorKind` = `rate_limited` (429) hoặc `captcha`. Nghỉ 6 giờ.
- `error` — `errorKind` = `redirect` · `html` · `malformed` (thiếu danh sách mẫu, kể cả trả tổng số mà không có danh sách) · `session_lost` (trình duyệt bị đưa sang trang đăng nhập/đồng ý của Google) · `process_lost` · `busy` · `start_failed`.
- `cooldown` — không chạy vì đang nghỉ.

## Độ phủ (`coverage`)
`{ watches, complete, items: [{ watchId, pages, pageLimit, ads, stopReason, complete, saved, finishedAt }] }`
`stopReason`: `end` (đủ) · `known_ads` (dừng sớm khi gặp lại mẫu cũ — **chưa đủ**) · `page_limit` · `repeat_token` · `empty_response` (ATC trả rỗng hai lần trong khi trước đó còn ads chạy — giữ dữ liệu cũ, `saved: false`) · `quick_count`.
Trang đầu rỗng luôn được hỏi lại một lần trước khi tin. `regions`: `{ attempted, ok, failed }`; một dòng nước sai dạng làm cả mẫu tính là `failed`.

## Sức khoẻ
`GET /health` → `{ ok, readAt, scanning, cooldown: { resumeAt } | null, lastScan: { scanId, status, at, errorKind, partialReasons }, lastCompleteScanAt, watches: [{ watchId, lastCompleteReadAt, scanId }], problems: [{ code, message, … }] }`.
App tự báo lỗi của mình qua `problems` (`SCAN_COOLDOWN`, `CAPTCHA`, `RATE_LIMITED`, `SESSION_LOST`, `MALFORMED`, `PROCESS_LOST`…). `ok: false` khi có vấn đề.

## Kết quả đối thủ (bất biến theo lượt)
`GET /profiles/:pid/watches/:wid/competition` → kết quả **đủ** gần nhất; `?latest=any` lấy cả lượt thiếu; `?scanId=` đúng một lượt. Chưa có → `404 NO_RESULT`.
Một lượt ghi đúng một kết quả, không sửa sau khi ghi.

```
{ scanId, requestId, profileId, watchId, target, status: "ok"|"partial", readAt,
  window: { from, to },                       // 2 ngày tính tới giờ đọc
  excludeAdvertiserIds: [...],
  fields: {
    advertiserCount: { value, complete, source, readAt, window, reasons?, lowerBound? },
    advertiserIds:   { value: ["AR…"], … },
    countries:       { value: ["US","DE"], coverage: { counted, withCountries }, … }
  },
  byCountry: [{ iso, regionId, readAt, window, advertiserCount, complete, reasons?, lowerBound?, advertiserIds, total, totalMax }],
  read: { pages, complete, ads, invalid, missingDates, unknownDomainRunning, total, totalMax } }
```
Luật đếm:
- Chỉ mẫu **Search**, **đang chạy** (hiển thị lần cuối trong 2 ngày tính tới giờ đọc), **đúng tên miền** (trùng host hoặc tên miền con; `mybrand.com` không tính cho `brand.com`). Đếm nhà QC **duy nhất**, bỏ các ID trong `excludeAdvertiserIds`.
- Tên miền: ATC trả thì dùng; không có thì dùng tên miền đã biết trong kho (OCR/ảnh chụp/xem trước).
- **Không có số 0 giả**: còn trang chưa đọc, mẫu sai dạng, mẫu thiếu ngày, hoặc nhà QC có mẫu đang chạy chưa rõ tên miền → `value: null`, `complete: false`, `reasons`, `lowerBound` (số tối thiểu đã chắc).
- `countries` = hợp các nước của những mẫu được tính, lấy từ quốc gia đã lấy cho từng mẫu (`source: atc_creative_regions`). Mẫu nào chưa lấy quốc gia → `null` + lý do + `lowerBound`.
- `byCountry`: đọc ATC có lọc nước (tối đa 3 trang/nước), mỗi nước giờ đọc và khung 2 ngày riêng.

## Nhà QC theo nước (giao diện)
`GET /profiles/:pid/watches/:wid/countries` → `{ live: [... source: "atc_search_region_filter"], stored: [... source: "atc_creative_regions", readAt], storedCoverage }`.

## Nhất quán khi đọc
Mỗi lần đọc chạy trong một giao dịch đọc riêng. Chỉ một lượt quét chạy cùng lúc (khoá `data/.scan.lock`). Đợi `GET /scans?requestId=…` có trạng thái cuối rồi mới đọc kết quả.

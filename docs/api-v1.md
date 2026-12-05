# ATC Iso — API v1 (cho Loomline và công cụ ngoài)

Gốc: `http://atc-iso/api/v1` (trong tailnet) hoặc `http://127.0.0.1:4317/api/v1`. Mọi phản hồi có `X-API-Version: 1`.
Đường cũ `/api/...` vẫn chạy cho giao diện, nhưng bên ngoài nên dùng `/api/v1/...`.

## Chống tạo trùng
Mọi lệnh POST/PATCH/DELETE nhận header `Idempotency-Key` (8–128 ký tự `A-Z a-z 0-9 . _ : -`).
- Gửi lại cùng mã + cùng nội dung trong 24 giờ: trả lại đúng kết quả lần đầu, kèm `Idempotent-Replay: true`, không chạy lại.
- Cùng mã nhưng nội dung khác: `422`. Lần đầu còn đang xử lý: `409`. Lần đầu lỗi máy chủ (5xx): mã được bỏ, gửi lại sẽ chạy thật.

## Bắt đầu và xác nhận một lượt
| Lệnh | Việc |
|---|---|
| `POST /scan` `{}` | quét mọi mục; `{ "watchId": "…" }` một mục; `{ "quick": true }` đếm nhanh |
| `POST /profiles/:pid/creatives/:CR/regions` | lấy quốc gia một mẫu |
| `POST /profiles/:pid/watches/:wid/regions` | lấy quốc gia mọi mẫu của một dự án |
| `POST /profiles/:pid/watches/:wid/brand-count` `{ "countries": ["US","DE"] }` | đếm nhà QC đang chạy theo nước (1–10 nước, tối đa 3 trang/nước) |

Trả `202 { scanning: true, requestId }`. `requestId` = Idempotency-Key nếu có gửi, không thì mã ngẫu nhiên.
`409` khi đang có lượt khác hoặc đang nghỉ sau chặn (khi nghỉ có `code: "SCAN_COOLDOWN"` và `resumeAt`).

Xác nhận đã xong: `GET /scans?requestId=<mã>` (404 khi tiến trình chưa ghi lượt) hoặc `GET /scans/:scanId`, `GET /scans?limit=20`.
`GET /status` có `lastRun` (tiến độ lượt gần nhất, giữ tới khi lượt sau bắt đầu, kèm `scanId`, `requestId`, `status`, `finishedAt`).

## Trạng thái lượt (`status`)
- `running` — đang chạy.
- `ok` — chạy xong **và đủ**: mọi mục dừng vì hết trang (`end`) hoặc đã gặp lại toàn mẫu cũ (`known_ads`), mọi mẫu lấy quốc gia đều lấy được.
- `partial` — chạy xong nhưng **chưa đủ**: `partialReasons` ghi lý do. Không kết luận mẫu nào đã tắt cho mục chưa đủ.
- `blocked` — Google chặn thật: `errorKind` = `rate_limited` (429) hoặc `captcha` (trang /sorry, reCAPTCHA). Lượt tự động nghỉ 6 giờ.
- `error` — lỗi khác; `errorKind` = `redirect` (chuyển hướng lạ), `html` (trang web thay vì dữ liệu), `malformed` (thiếu/sai danh sách mẫu) hoặc không có.
- `cooldown` — không chạy vì đang nghỉ.

## Độ phủ (`coverage`)
`{ watches, complete, items: [{ watchId, pages, pageLimit, ads, stopReason, complete, saved }] }`
`stopReason`: `end` · `known_ads` · `page_limit` · `repeat_token` · `empty_response` (ATC trả rỗng trong khi trước đó còn ads chạy — dữ liệu cũ giữ nguyên, `saved: false`) · `quick_count`.
`regions`: `{ attempted, ok, failed }` khi lượt có lấy quốc gia.

## Tên miền
Mẫu ATC không ghi tên miền thì để trống (không tự điền tên miền đang tìm). Tên miền đọc từ ảnh/tệp xem trước có `domainSource` = `ocr` · `snapshot` · `preview`.

## Nhà quảng cáo theo nước
`GET /profiles/:pid/watches/:wid/countries` →
`{ live: [{ iso, advertisers, ads, running, pages, complete, total, totalMax, advertiserIds, at, requestId }],
   stored: [{ iso, advertisers, ads, lastShown }], storedCoverage: { ads, withCountries } }`
- `live`: từ lệnh `brand-count` (đọc ATC có lọc nước). `complete: false` = còn trang sau, số là tối thiểu.
- `stored`: từ quốc gia đã lấy của từng mẫu; `storedCoverage` cho biết bao nhiêu mẫu đã có quốc gia.

## Nhất quán khi đọc
Mỗi lần đọc API chạy trong một giao dịch đọc riêng (thấy dữ liệu tại một thời điểm, không thấy nửa chừng một lần ghi).
Lượt quét ghi từng mục một: khi `status.scanning = true`, các mục chưa tới lượt vẫn là dữ liệu lượt trước — đợi `GET /scans?requestId=…` có trạng thái cuối rồi mới đọc kết quả.
Chỉ một lượt quét chạy tại một thời điểm (khoá `data/.scan.lock`).

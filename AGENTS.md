# ATC Iso — chỉ dẫn cho bên xây
- Đọc `docs/superpowers/specs/2026-11-22-atc-iso-design.md` và `docs/superpowers/plans/2026-11-22-atc-iso.md`. Chỉ làm task được giao, chỉ sửa tệp của task đó.
- Node ≥ 20, ESM, `node:test`. Chạy `npm test` trước khi báo xong.
- Không lách captcha, không đổi user-agent, không xoay IP. Bị chặn là dừng.
- Không chạy git commit/push. Ghi bàn giao vào `handbacks/<task>.md`: đã làm gì, tệp nào, test nào.
- Chữ trên giao diện: tiếng Việt, không chữ kỹ thuật.
- AffHub đọc database của ATC Iso theo `affhub-plugin.json` ở thư mục app trên ổ (không vào git vì có tên máy trong tailnet). Mỗi lần đổi bảng, cột, đường dẫn database hay địa chỉ web: sửa tệp đó trong cùng lần sửa, ghi vào bàn giao, rồi chạy `node bin/affhub.js verify atc-iso` trong thư mục AffHub — phải ra `mismatches: []`.

<div align="center">

<img src="public/sayo-logo.png" alt="Sayo, linh vật bạch tuộc của SayKnow Kit" width="180" />

# SayKnow Kit

**Bộ công cụ AI trên thanh menu — dịch, chat và clipboard trong một cửa sổ.**

`say` (nói) + `know` (biết) — nói là hiểu.

[한국어](README.ko.md) · [English](README.md) · [日本語](README.ja.md) · [中文](README.zh.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · **Tiếng Việt**

[![macOS](https://img.shields.io/badge/macOS-11.0%2B-black?logo=apple)](https://www.apple.com/macos/) · [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows/)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Tổng quan

SayKnow Kit hoạt động trên macOS và Windows: xuất hiện ở **thanh menu macOS** hoặc **khay hệ thống Windows**. Phím tắt mở popup chứa ba công cụ hằng ngày: **dịch**, **chat** và **lịch sử clipboard**.

**Nhiều nhà cung cấp** trong cùng một cửa sổ: OpenRouter, NVIDIA, Z.AI, đăng nhập bằng Claude, Codex, Gemini, Grok hoặc Cursor, và mọi endpoint tương thích OpenAI. Chỉ riêng OpenRouter đã cho phép dùng hơn 360 model (GPT-4o, Claude, Gemini, Llama,...) bằng một khóa duy nhất.

## Tính năng

- 🌞 **Tab công cụ** — trên macOS điều khiển độ sáng (DDC/CI cho màn ngoài; IOKit cho đèn nền màn tích hợp nếu được hỗ trợ). Trên các máy Mac mới được hỗ trợ nhưng không có IOKit, ứng dụng dùng tự động hóa Trợ năng của Trung tâm điều khiển. IOKit và tự động hóa này chỉ dành cho macOS; khả năng DDC tùy phần cứng.
- 📊 **Trạng thái hệ thống** — CPU, bộ nhớ và ổ đĩa hệ thống; trên macOS (Apple Silicon) còn hiển thị nhiệt độ SoC đọc bằng cảm biến không cần quyền nâng cao. Trên Windows hoặc khi không có cảm biến đáng tin cậy, giá trị hiển thị là “không khả dụng”.
- 📈 **Một giờ gần nhất và ứng dụng dùng nhiều nhất** — biểu đồ nhỏ cho CPU, GPU, bộ nhớ, nhiệt độ và mạng, kèm 5 ứng dụng dùng nhiều CPU và bộ nhớ nhất. Lịch sử được ghi khi tab công cụ đang mở, và cả khi cửa sổ đóng nếu đang bật số liệu trên thanh menu hoặc cảnh báo
- 🔔 **Số liệu trên thanh menu và cảnh báo** — một con số (CPU, bộ nhớ, GPU hoặc nhiệt độ) cạnh biểu tượng trên macOS, và thông báo khi CPU quá tải, thiếu bộ nhớ, nhiệt độ cao, sắp hết dung lượng, pin yếu. Bật trong Cài đặt → Giám sát hệ thống; chỉ khi đang bật thì ứng dụng mới đo mỗi 5 giây kể cả khi cửa sổ đóng
- 📊 **Mức dùng (trong tab công cụ)** — đọc trực tiếp nhật ký phiên mà Claude Code, Codex và SayKnow CLI đã ghi cục bộ. Hiển thị khối tính phí 5 giờ (thời gian còn lại, tốc độ tiêu thụ) cùng phần trăm 5 giờ và hàng tuần thật do CLI ghi lại, kèm giờ reset. Cửa sổ đã reset bị gạch ngang và không bao giờ được vẽ như mức hiện tại. Không cần mạng, không cần đăng nhập thêm
- 🧮 **Giới hạn từ ứng dụng Claude** — đọc giới hạn 5 giờ và hàng tuần mà ứng dụng Claude trên máy ghi lại, không cần cài đặt. Chỉ dùng tài khoản Claude Code đang đăng nhập; giờ reset được ước tính từ lịch sử và ghi là "khoảng"
- 📋 **Tab lịch sử clipboard** — thu thập nền, ghi nhớ tự viết nằm chung danh sách, tìm kiếm cả nội dung lẫn ghi chú, ghim, gửi sang dịch và xoá hai mức. Chuỗi rỗng, dạng OTP và khối khoá PEM không bao giờ được lưu. Nội dung trình quản lý mật khẩu đánh dấu không lưu (macOS và định dạng riêng tư Windows) sẽ không được đọc hay đồng bộ
- 🖥️ **Chia sẻ màn hình & điều khiển từ xa qua LAN (Công cụ › Từ xa)** — chia sẻ và điều khiển máy macOS hoặc Windows trong cùng mạng nội bộ qua TLS 1.3 (UDP 47830, TCP 47831, chỉ IPv4, tối đa 1 phiên tại một thời điểm). Ghép đôi lần đầu bằng mã PIN 6 chữ số dùng một lần (SPAKE2) và có thể lưu trong `remote-trusted.json` (`0600`) để kết nối lại bằng 1 chạm hoặc tự động chấp nhận (mặc định tắt). Có một công tắc đồng bộ clipboard duy nhất (mặc định tắt; văn bản nhận không lưu vào lịch sử hay Win+V), thanh trạng thái luôn hiện, ngắt từ khay hệ thống và phím tắt ngắt khẩn cấp (`Ctrl+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`). Chế độ Host yêu cầu macOS 12.3+ (quyền Ghi màn hình, Trợ năng, Mạng cục bộ) hoặc Windows 10 1703+ (bản Windows N/KN cần Media Feature Pack; chỉ cho phép tường lửa trên mạng riêng tư)
- 💬 **Tab Chat (Thường & Chế độ Lập trình)** — hỏi-đáp gọn trong cùng cửa sổ, thanh bên đa cuộc trò chuyện và thao tác theo từng tin nhắn; chuyển ngay từ Cài đặt hoặc menu thả xuống (`⚙️`) trên thanh tab sang chế độ tác nhân cục bộ Sayknow-CLI (`skc`) với chọn thư mục, diff nội tuyến, bash, `/skill:`, phê duyệt quyền và cài đặt `skc` 1 chạm. Bộ chọn mô hình kèm thanh nhà cung cấp cho phép tìm mô hình, chỉnh mức suy luận và đăng nhập nhà cung cấp mới (OAuth hoặc khóa API) ngay trong menu; đính kèm tệp và ảnh bằng kéo thả, dán hoặc nút kẹp giấy
- 🤖 **Đa nhà cung cấp** — OpenRouter / NVIDIA / Z.AI / đăng nhập OAuth / bất kỳ endpoint nào tương thích OpenAI
- 📐 **Chế độ ngang gọn** — 720×240 hai cột, phù hợp để mở thường trực
- 🪟 **Chuyển kích thước cửa sổ** — Gọn ↔ Bình thường ngay tại thanh tiêu đề
- ⚡ **Tự động dịch** — sau 1.5 giây ngừng gõ
- ⌨️ **Chế độ thủ công** — chỉ khi nhấn `⌘⏎` (macOS), `Ctrl+Enter` (Windows) hoặc nút Dịch
- 🪄 **Tinh chỉnh** — Lịch sự / Thân mật / Ngắn / Công sở / Sát nghĩa + prompt tự do
- 🌐 **OpenRouter BYOK** — combobox tìm kiếm 360+ model
- 🟩 **NVIDIA** — mô hình trên build.nvidia.com (DeepSeek, Kimi, Nemotron…), key `nvapi-`
- 🧠 **Z.AI (GLM)** — dùng GLM qua API trả theo dùng hoặc GLM Coding Plan; mỗi nhà cung cấp giữ key riêng
- 🔁 **Model dự phòng** — OpenRouter tự chuyển khi model chính lỗi
- ⏹ **Dừng** — hủy cuộc gọi đang chạy
- 📋 **Tự lấy clipboard** — `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) tự điền text vào ô nhập
- 🕘 **Lịch sử** — tìm kiếm, ghim mục để giữ lại vĩnh viễn
- 📌 **Ghim cửa sổ** — tắt tự ẩn
- 📚 **Thuật ngữ** (Glossary) — dịch nhất quán tên riêng
- ✏️ **Tùy chỉnh system prompt**
- 💰 **Theo dõi chi phí** — token và tiền theo ngày/tháng
- 🌓 **Sáng / tối / hệ thống**
- 🌍 **8 ngôn ngữ giao diện** — tự nhận diện
- 🔄 **36 ngôn ngữ dịch**
- 🔒 **Lưu trữ an toàn** — thông tin xác thực trong kho hệ thống (macOS Keychain / Windows Credential Manager)
- 🧹 **Dọn dẹp trong ứng dụng (macOS)** — cần Mole **1.38.1** đã được kiểm định hành vi không tương tác và không xác thực. Không mở Terminal hay login shell: chạy từng tác vụ một với quyền người dùng, bỏ qua các tác vụ cần quyền quản trị. Các phiên bản khác bị từ chối cho đến khi được kiểm định. Xem trước không xoá gì (Mole vẫn có thể ghi báo cáo của nó). Dọn dẹp thật sự sẽ thay đổi tệp và cài đặt của bạn. Khi hết thời gian chờ hoặc thoát ứng dụng, chỉ nhóm tiến trình của chính nó bị kết thúc.
- 🗑️ **Gỡ ứng dụng (macOS)** — liệt kê ứng dụng qua Mole và hiển thị dữ liệu liên quan khớp chính xác bundle ID (bộ nhớ đệm, tùy chọn, trạng thái đã lưu, WebKit, Application Support). Chỉ ứng dụng và các mục liên quan bạn đánh dấu được chuyển vào Thùng rác; mặc định không mục nào được chọn. Ứng dụng đang chạy, ứng dụng hệ thống hoặc được bảo vệ bị từ chối, và không có gì bị xoá vĩnh viễn.
- 📶 **Đo tốc độ Internet (macOS 12 trở lên)** — đo tốc độ tải xuống, tải lên và độ trễ khi rảnh tới máy chủ đo của Apple bằng `networkQuality` có sẵn trong macOS. Chỉ chạy khi bạn bấm Bắt đầu đo, nằm ở Công cụ › Trạng thái, hiển thị trực tiếp tốc độ tải xuống và tải lên trên hai đồng hồ trong khoảng 20 giây đo, dùng vài trăm MB dữ liệu và có thể hủy.
- 🆕 **Kiểm tra phiên bản mới** — mỗi ngày một lần ứng dụng hỏi bản phát hành mới nhất trên GitHub, chấm dấu lên bánh răng và dẫn tới trang phát hành kèm checksum. Không tự cài đặt sau lưng bạn: macOS ký ad hoc, Windows không ký, nên việc tải về vẫn do bạn quyết định.

## Yêu cầu hệ thống

- macOS 11.0 (Big Sur) trở lên trên Apple Silicon (aarch64)
- Windows 10/11 x64
- OpenRouter API key — lấy tại [openrouter.ai/keys](https://openrouter.ai/keys)

## Cài đặt

### macOS — DMG

1. Tải DMG macOS aarch64 từ [bản phát hành GitHub chính thức](https://github.com/jaybeyond/sayknow-kit/releases).
2. Mở DMG, kéo SayKnow Kit.app vào `/Applications`.
3. Ứng dụng v0.5.0 chỉ có chữ ký **ad hoc**, không có Developer ID hay notarization; cảnh báo Gatekeeper là điều bình thường.
4. macOS 13 trở lên không còn chấp nhận cách chuột phải: mở một lần rồi vào **Cài đặt hệ thống → Quyền riêng tư và bảo mật → Vẫn mở**. Hoặc chạy `xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"`. Nếu mở thẳng từ DMG, macOS chạy ứng dụng từ một bản sao chỉ đọc ngẫu nhiên, nơi quyền trợ năng không bao giờ được lưu. Nếu macOS vẫn đòi quyền trợ năng dù đã cấp, mục đã lưu không còn khớp chữ ký ad hoc mới: chạy `tccutil reset Accessibility com.sayknow.app` rồi khởi động lại ứng dụng.
5. Kiểm tra `SHA256SUMS.txt` được phát hành cùng phiên bản trước khi mở.

### Windows — EXE hoặc MSI

1. Chỉ tải bộ cài NSIS `.exe` hoặc bộ cài MSI `.msi` x64 từ GitHub Release chính thức.
2. Windows SmartScreen có thể cảnh báo vì v0.5.0 chưa được ký; điều này bình thường. Không có Authenticode.
3. Kiểm tra `SHA256SUMS.txt`, sau đó chạy trình cài đặt.
4. Gỡ cài đặt qua **Cài đặt → Ứng dụng → Ứng dụng đã cài đặt → SayKnow Kit → Gỡ cài đặt**.

Trên macOS, gỡ bằng cách xóa SayKnow Kit.app khỏi `/Applications` và xóa dữ liệu Keychain nếu không còn cần.

Chỉ tải từ [GitHub Releases chính thức](https://github.com/jaybeyond/sayknow-kit/releases).

### Cách 2 — Build từ source

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## Sử dụng

1. Một biểu tượng xuất hiện ở thanh menu macOS hoặc khay hệ thống Windows và luôn sẵn sàng ở đó.
2. Bấm biểu tượng → nhập OpenRouter API key → **Kết nối & bắt đầu**. Key được lưu trong kho thông tin xác thực hệ thống.
3. Bấm biểu tượng hoặc nhấn `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) để mở cửa sổ → gõ → tự dịch sau 1,5 giây. Nhấp chuột phải vào biểu tượng để thoát.

### Phím tắt

| Phím tắt | Hành động |
|---|---|
| `⌃⌥⌘S` (macOS) | Mở/đóng cửa sổ (toàn cục) |
| `Ctrl+Alt+Shift+S` (Windows) | Mở/đóng cửa sổ (toàn cục) |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | Mở thẳng tab Dịch / Chat / Bộ nhớ tạm / Công cụ (toàn cục) |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | Viết ghi nhớ mới từ mọi nơi (toàn cục) |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | Chuyển tab |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | Mọi phím tắt — Cài đặt → Phím tắt |
| `⌘⏎` (macOS) / `Ctrl+Enter` (Windows) | Dịch ngay (chế độ thủ công) |

### Cài đặt (cửa sổ riêng)

⚙️ → **Cài đặt** mở cửa sổ có sidebar:
- **Chung** — chế độ, clipboard, ghim, giao diện, ngôn ngữ
- **Phím tắt** — mọi phím tắt theo nơi dùng; đánh dấu phím toàn cục đã bị ứng dụng khác chiếm
- **Kết nối** — model chính/dự phòng, đăng xuất
- **Thuật ngữ** — cặp từ
- **System prompt** — chỉnh sửa prompt dịch/tinh chỉnh
- **Sử dụng** — token và chi phí
- **Thông tin**

## Bảo mật

OpenRouter API key là thông tin tính phí và chỉ được lưu trong kho bảo mật hệ thống:

- macOS **Keychain** và Windows **Credential Manager**
- Không lưu plaintext và không dẫn xuất từ mật khẩu đăng nhập
- Chỉ tải từ GitHub Releases chính thức và kiểm tra `SHA256SUMS.txt`
- Ứng dụng macOS v0.5.0 dùng chữ ký ad hoc, không có Developer ID hay notarization; trình cài Windows không có chữ ký Authenticode. Cảnh báo Gatekeeper và SmartScreen là điều bình thường.

## Giấy phép

[MIT](LICENSE) — chi tiết xem [README tiếng Anh](README.md)

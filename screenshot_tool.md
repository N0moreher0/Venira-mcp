# screen_inspect / screen_act

Look at the host screen and control it. Zero npm packages; the engine is tools/screenshot.ts.

## Platforms
- Windows: a resident PowerShell worker.
- macOS: screencapture + osascript.
- Linux: grim/maim/scrot/import + xdotool/ydotool.
A missing OS helper returns [screen_unsupported].

## Tools
- screen_inspect: capture, then return numbered UI elements (a11y or edge detection) and a marked JPEG. include_image=false returns the map without the image (cheaper for repeated checks); crop_box / max_output_width / jpeg_quality keep the image small. skip_if_unchanged skips work on an unchanged screen. diff_elements=true returns only added/changed/removed against the previous capture of the same window_title (first call = baseline; the baseline is kept per target, max 8). ocr_fallback runs Windows.Media.Ocr (auto = only when UIA found nothing) for UIA-blind screens; OCR lines carry text_source=ocr.
- screen_act: up to 40 actions (click, double_click, right_click, type, hotkey, scroll, wait, wait_for), then a verify capture.
- wait_for polls a capture until an element label containing `label` appears: one call replaces the inspect -> wait -> inspect round trips. On timeout it fails with [screen_wait_timeout] and the last element map, so the chain state is visible.

## Approval (lib/screen-policy.ts)
Follows VENIRA_SECURITY_PROFILE only; no action is blocked outright.

| profile | screen_act |
|---|---|
| strict | every call needs approval |
| balanced (default) | approval for risky hotkeys and keyboard input into a terminal window |
| trusted, off | no approval |

screen_inspect never asks. Retry an approved call with the same actions plus approval_id.
If a terminal gains focus mid-chain, the chain stops: send only the remaining actions.
Terminal detection reads the foreground window title, so it is best-effort.

----------------------------
Mục mới (chưa review trước, cần review)


1. Mục tiêu & Phạm vi

Chuyển đổi khung hình chụp màn hình trực tiếp (screen_inspect) hoặc tệp ảnh cục bộ (image_path) thành bức tranh lưới ký tự ASCII 2D có cấu trúc, kết hợp đồng thời hình khối vật thể, mảng sáng tối, văn bản/nhãn tương tác đúng tọa độ và ngữ nghĩa màu sắc dạng mã Hex (#RRGGBB) mà không làm vỡ bố cục cột của bức tranh. Giải pháp giúp các model thuần chữ (Text-only) hoặc API bị khóa Vision "nhìn" thấu cả giao diện chuẩn lẫn khung hình đồ họa/game với chi phí ~1,300–2,000 tokens và độ trễ dưới 10ms.

2. Giao diện đầu vào & đầu ra (I/O Contract)


Đầu vào (Inputs)

• Nguồn ảnh (bắt buộc 1 trong 2):
	• Bộ đệm pixel thô (RGBA/BGRA/RGB) lấy trực tiếp từ worker chụp màn hình của screen_inspect.
	• Đường dẫn tệp ảnh cục bộ (image_path: PNG, JPG, BMP) đọc qua API giải mã ảnh có sẵn của OS (trên Windows dùng System.Drawing / WIC có sẵn trong .NET/PowerShell, không cài thư viện ngoài).
• Dữ liệu ngữ nghĩa tùy chọn (elements): Danh sách phần tử đã bóc tách từ Windows UIA hoặc Windows.Media.Ocr, gồm: mã định danh ngắn (ref), nhãn văn bản (label/text), loại phần tử (role), và khung bao tọa độ gốc (bounds: [x, y, width, height]).
• Tham số cấu hình:
	• render_mode: thêm giá trị "ascii" bên cạnh chế độ mặc định.
	• ascii_width: số cột ký tự chiều ngang (mặc định 100, giới hạn 60..160).
	• edge_threshold: ngưỡng phát hiện cạnh (mặc định mức trung bình để lọc nhiễu nền phẳng).
	• include_colors: cờ bật/tắt trích xuất mã màu Hex (mặc định true).

Đầu ra (Output)

• ascii_art: chuỗi văn bản nhiều dòng biểu diễn bức tranh hoàn chỉnh (tuyệt đối không nhúng chuỗi mã Hex vào bên trong lưới này để tránh lệch cột).
• grid_meta: kích thước lưới (cols, rows), tỷ lệ quy đổi từ lưới về pixel gốc (scale_x, scale_y), và bảng ánh xạ elements_map chứa tâm tọa độ click thực tế kèm cặp màu fg (màu chữ) và bg (màu nền) dạng #RRGGBB cho từng mã ref.
• color_regions: danh sách các cụm mảng màu chủ đạo (c1, c2...) cho các vùng không có phần tử UIA/OCR (dùng cho Game, Engine, biểu đồ), gồm mã Hex trung bình và vùng tọa độ trên lưới [col1, row1, col2, row2].

3. Quy trình xử lý 5 bước (Pipeline)


Bước 1: Chuẩn hóa ảnh & Tính toán lưới bù tỷ lệ (Aspect-Ratio Grid)

1. Tính kích thước lưới bù tỷ lệ Monospace: Vì ký tự đơn cách (monospace) có chiều cao xấp xỉ gấp 2.0 lần chiều rộng, chiều cao lưới bắt buộc phải chia đôi theo tỷ lệ ảnh gốc:
	• cols = ascii_width
	• rows = round(cols * (image_height / image_width) * 0.5)
2. Lấy mẫu vùng đồng thời cho RGB và Mức xám (Area Averaging): Thu nhỏ ảnh về kích thước cols x rows bằng cách tính trung bình cộng từng kênh màu (R, G, B) của khối pixel tương ứng để giữ lại thông tin màu gốc phục vụ Bước 4, đồng thời tính giá trị độ sáng mức xám (0.299*R + 0.587*G + 0.114*B) phục vụ Bước 2.

Bước 2: Dựng Lớp 1 (Đường nét biên) & Lớp 2 (Mảng sáng tối)

Duyệt qua từng ô (col, row) trên lưới mức xám đã thu nhỏ:
1. Tính đạo hàm không gian (Bộ lọc Sobel 3x3): Tính độ biến thiên độ sáng theo trục ngang (Gx) và trục dọc (Gy).
2. Phân loại điểm ảnh (Biên vs. Nền):
	• Tính độ lớn gradient M = sqrt(Gx^2 + Gy^2).
	• Nếu M >= edge_threshold (Lớp 1 - Đường nét hình khối): Tính góc hướng của cạnh theta = atan2(Gy, Gx) và ánh xạ sang đúng 4 ký tự định hướng:
		• Cạnh thẳng đứng (quanh 0° hoặc 180°): dùng |
		• Cạnh nằm ngang (quanh 90° hoặc -90°): dùng - (hoặc _ nếu nằm sát đáy khối)
		• Cạnh chéo phải (quanh 45° hoặc -135°): dùng /
		• Cạnh chéo trái (quanh 135° hoặc -45°): dùng \
	• Nếu M < edge_threshold (Lớp 2 - Đổ bóng mảng sáng tối): Ánh xạ độ sáng vào thang 8 mức từ tối đến sáng (@, #, %, *, +, :, ., và khoảng trắng   cho vùng sáng/trống).

Bước 3: Dựng Lớp 3 (Vẽ đè văn bản & Nhãn tương tác)

1. Sắp xếp thứ tự đè (Z-Order): Sắp xếp danh sách elements từ vùng chứa lớn (container/panel) đến phần tử con nhỏ nhất (button/text) để phần tử con luôn đè lên phần tử cha.
2. Quy đổi tọa độ: Chuyển khung bao pixel [x, y, w, h] của từng phần tử sang tọa độ lưới [c1, r1, c2, r2] theo tỷ lệ cols / image_width và rows / image_height.
3. Vẽ khung & Xóa nhiễu nền:
	• Với phần tử dạng nút bấm/khung nhập liệu đủ lớn (rộng >= 4 cột, cao >= 3 dòng), vẽ khung bằng +, -, | và xóa trắng toàn bộ ký tự đổ bóng/cạnh nằm bên trong lòng khung.
	• Với phần tử nhỏ hoặc chữ đơn lẻ, chỉ xóa trắng vùng chữ sẽ đè lên.
4. Ghi đè nhãn định danh: Hiển thị theo mẫu [ref: text] (hoặc text nếu là nhãn tĩnh). Nếu chuỗi dài hơn vùng chứa trên lưới, cắt bớt phần đuôi và thêm ký tự … để tuyệt đối không làm tràn hoặc vỡ cấu trúc hàng ngang.

Bước 4: Trích xuất ngữ nghĩa màu Hex (Không làm vỡ khung lưới)

Khi include_colors: true, thực hiện tách thông tin màu ra khỏi lưới ký tự để giữ bức tranh 2D sạch sẽ:
1. Màu phần tử tương tác (fg / bg trong elements_map):
	• Với mỗi phần tử trong elements, lấy mẫu các pixel sát mép trong khung bao (hoặc màu xuất hiện nhiều nhất trong vùng) để tính mã Hex màu nền bg (ví dụ #DC2626 cho nút đỏ, #16A34A cho nút xanh).
	• Lấy pixel có độ tương phản độ sáng lớn nhất so với bg ở vùng trung tâm phần tử để tính mã Hex màu chữ/icon fg (ví dụ #FFFFFF).
2. Phân vùng mảng màu đồ họa (color_regions cho Game / Canvas):
	• Trên lưới màu RGB đã thu nhỏ ở Bước 1, bỏ qua các ô đã bị elements che phủ và bỏ qua màu nền chiếm diện tích lớn nhất.
	• Gom nhóm các ô liền kề có khoảng cách màu Euclidean trong không gian RGB nhỏ hơn ngưỡng (ví dụ < 35) bằng thuật toán loang (Flood-Fill) trên lưới cols x rows.
	• Lọc lấy tối đa 8 cụm màu lớn nhất (bỏ qua các đốm nhiễu 1–2 ô), xuất ra danh sách gọn gồm: mã vùng (c1, c2...), mã Hex trung bình (#RRGGBB), tỷ lệ diện tích (%), và khung tọa độ trên lưới [col1, row1, col2, row2].

Bước 5: Đóng gói & Tích hợp vào Venira-mcp

• Tích hợp screen_inspect: Khi truyền render_mode: "ascii" (hoặc bật chế độ tự động khi phát hiện model thuần chữ / biến môi trường VENIRA_TEXT_ONLY_VISION=1), bỏ qua bước mã hóa ảnh base64 và trả về ascii_art + grid_meta + color_regions.
• Hỗ trợ đọc ảnh độc lập: Cho phép truyền image_path (đã qua kiểm tra khóa VENIRA_WORKSPACE hoặc thư mục cho phép) để Agent dùng chính công cụ này đọc và phân tích màu sắc/bố cục các tệp ảnh tĩnh có sẵn trên máy.

4. Ràng buộc kỹ thuật & Tiêu chí nghiệm thu (Acceptance Criteria)

1. Zero External Dependencies: Không cài thêm thư viện xử lý ảnh bên ngoài (sharp, canvas, jimp, opencv). Xử lý mảng byte pixel thuần bằng TypeScript hoặc tận dụng luôn worker C#/PowerShell có sẵn của Windows.
2. Độ trễ thực thi: Tổng thời gian từ lúc nhận buffer ảnh Full HD (1920x1080) đến lúc xuất ra chuỗi ascii_art kèm bảng màu Hex phải dưới 10ms (p50).
3. Bảo toàn bố cục tuyệt đối: Mọi dòng trong chuỗi ascii_art đầu ra phải có độ rộng hiển thị bằng nhau tuyệt đối (display_width === cols), xử lý chuẩn ký tự tiếng Việt có dấu UTF-16/Unicode và tuyệt đối không để chuỗi mã Hex làm lệch cột dọc.
4. Đồng bộ tọa độ: Tọa độ tâm của từng mã ref trong elements_map và vùng color_regions phải quy đổi chính xác về tọa độ màn hình thật (đã tính cả bù trừ crop_box và DPI Scaling) để screen_act thao tác trúng 100%.

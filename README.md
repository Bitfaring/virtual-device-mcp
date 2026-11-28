# GamePilot

MCP server cho Claude (và script test) **chơi thử game Unity** trên mọi nền tảng: Android emulator / máy thật, iOS,
tvOS, visionOS Simulator và bản macOS. Claude bấm nút theo tên, đọc trạng thái game, chụp màn hình và đọc log, để tự
chơi thử một bản build rồi báo lỗi trước khi phát hành.

Trạng thái: **ý tưởng / thiết kế**, chưa có code. Ghi lại ngày 2026-11-28, sau đợt chơi thử Brick Race 2.0.0.

## Vì sao cần

Game Unity tự vẽ toàn bộ giao diện, nên các công cụ có sẵn không thấy nút nào:

| Công cụ | Vấn đề |
|---|---|
| `adb shell input tap` | Chạm theo toạ độ, đổi bố cục là vỡ. `adb screencap` ra **ảnh đen** khi game vẽ qua ANGLE trên emulator (phải dùng `adb emu screenrecord screenshot`). |
| `xcrun simctl` | Không có lệnh chạm / bấm phím. Chỉ chụp màn hình và đọc log. |
| AXe, idb, mobile-mcp, XcodeBuildMCP | Chạm theo toạ độ trên iOS Simulator; không (hoặc rất hạn chế) với tvOS và visionOS. |
| cliclick / computer-use | Cần quyền Accessibility, phụ thuộc cửa sổ đang focus; Apple TV chỉ nhận phím khi cửa sổ Simulator được chọn. |

Thứ cần có: **một cách điều khiển chung cho cả 5 nền tảng, theo tên nút, đọc được trạng thái thật của game.**

## Ý tưởng

Hai phần:

1. **Pilot bridge trong game** (package Unity, đặt cạnh Bitfaring GameKit). Chỉ biên dịch vào bản build có define
   `GAMEKIT_PILOT` (bật bởi `make run`, giống `GAMEKIT_TEST_ADS`), **không bao giờ có trong `make release`**. Bridge mở
   một HTTP server nhỏ trên `127.0.0.1:<port>` và:
   - nhận lệnh nút theo tên (`left`, `right`, `start`, `boost`, `back`, `pause`...) và đẩy vào đúng đường input của game
     (không giả lập toạ độ chạm);
   - trả trạng thái game (màn đang ở, điểm, level, mạng, có popup nào đang mở) qua một interface mà game tự khai báo;
   - chụp màn hình bằng chính Unity (`ScreenCapture.CaptureScreenshotAsTexture`), tránh lỗi ảnh đen của ANGLE;
   - gom log Unity (`Application.logMessageReceived`), đếm exception / error từ lúc mở.
2. **GamePilot MCP server** (Node / TypeScript, stdio). Nối tới bridge theo từng nền tảng và lộ ra các tool cho Claude.

```
Claude ──MCP(stdio)──> GamePilot ──HTTP──> Pilot bridge (trong game)
                          │
                          ├─ Android: adb forward tcp:<port> tcp:<port>
                          ├─ iOS / tvOS / visionOS Simulator: 127.0.0.1 (simulator dùng chung network với Mac)
                          ├─ macOS player: 127.0.0.1
                          └─ iPhone thật: chưa có (xem "Câu hỏi mở")
```

## Giao thức bridge (HTTP JSON, localhost)

| Lệnh | Ý nghĩa |
|---|---|
| `GET /info` | Tên game, version, nền tảng, danh sách nút game hỗ trợ, có `GAMEKIT_TEST_ADS` không |
| `GET /state` | `{ screen, score, level, lives, popup, paused, extra: {...} }` do game điền |
| `POST /press {button, holdMs?}` | Bấm (hoặc giữ `holdMs`) một nút theo tên |
| `POST /sequence [{button, holdMs?, waitMs?}]` | Chuỗi thao tác, chạy trong game cho đúng nhịp frame |
| `POST /wait {screen?, timeoutMs}` | Chờ tới khi `state.screen` bằng giá trị cho trước |
| `GET /screenshot?scale=0.5` | PNG do Unity chụp |
| `GET /logs?since=<id>&level=warning` | Log Unity kể từ mốc, kèm stack trace của exception |
| `POST /prefs/reset` | Xoá PlayerPrefs (test lần mở đầu: xin quyền thông báo, help...) |

Bảo mật: chỉ bind `127.0.0.1`, token ngẫu nhiên ghi vào `persistentDataPath/pilot.json` lúc mở (MCP đọc qua
`adb shell run-as` / `simctl get_app_container` / đường dẫn Mac). Không có trong bản phát hành.

## Phía game

Game khai báo một interface, ví dụ:

```csharp
public interface IPilotTarget
{
    IReadOnlyList<string> Buttons { get; }          // "left", "right", "start", "boost", "back"...
    void Press(string button, bool down);           // nối vào input sẵn có của game
    PilotState State { get; }                       // screen, score, level, lives, popup...
}
```

- Bốn game Brick (Brick Race, Brick Blaster, Brick Tank, Brick Jump) dùng chung `brick-core`: map nút **một lần** trong
  `brick-core` là dùng được cho cả bốn.
- Candy Pads, Fishing Paradise, Grandma's Garden tự cài `IPilotTarget` riêng.
- Popup hệ thống (quyền thông báo, ATT, consent của kit) không nằm trong Unity: bridge báo `popup` khi biết (consent
  của kit), còn popup hệ điều hành thì MCP xử lý riêng (Android: `adb shell input` vào nút Allow; iOS Simulator:
  `xcrun simctl privacy ... grant` trước khi mở).

## Tool MCP

| Tool | Việc |
|---|---|
| `devices` | Liệt kê máy (gọi `make devices` của kit) |
| `launch {game, device}` | `make run DEVICE=...` rồi chờ bridge sẵn sàng |
| `press`, `hold`, `sequence` | Bấm nút |
| `state`, `wait_for` | Đọc / chờ trạng thái |
| `screenshot` | Ảnh màn hình (trả về image cho Claude xem) |
| `logs`, `errors` | Log và danh sách exception |
| `reset_prefs` | Về trạng thái cài mới |
| `playtest {game, device, script?}` | Kịch bản chơi thử chuẩn: mở, qua popup, vào chơi, chơi tới game over, quay về title; trả báo cáo (ảnh từng bước, exception, thời gian) |

## Kịch bản chơi thử chuẩn (playtest)

Rút từ đợt test Brick Race 2.0.0:

1. Cài mới (`reset_prefs`), mở game: popup quyền thông báo có hiện ngay không, consent / ATT có đè nhau không.
2. Màn help / title hiện đúng, không có exception.
3. START -> chọn chế độ -> vào ván.
4. Đổi làn, giữ BOOST, nhặt item; chơi tới game over.
5. Màn kết quả, TOP 5, về title; quảng cáo (nếu có) là quảng cáo test.
6. Pause / resume, vào nền rồi quay lại (thông báo nhắc được lên lịch rồi xoá).
7. Tổng hợp: exception, warning, ảnh từng bước.

## Lộ trình

1. Bridge tối thiểu trong kit (`/info`, `/press`, `/state`, `/screenshot`, `/logs`) + define `GAMEKIT_PILOT` bật từ `make run`.
2. `IPilotTarget` trong `brick-core`, thử với Brick Race.
3. MCP server: `launch`, `press`, `state`, `screenshot`, `logs` cho Android emulator và iOS Simulator.
4. Thêm macOS, tvOS, visionOS Simulator.
5. Tool `playtest` + báo cáo.
6. Các game khác (Candy Pads...).

## Câu hỏi mở

- iPhone thật: localhost của máy không tới được Mac. Cần đường riêng (usbmux / `devicectl` tunnel, hoặc bridge kết nối
  ngược về Mac qua Wi-Fi). Để sau, máy ảo là đủ cho chơi thử.
- Đặt code ở đâu: bridge trong `apps/bitfaring/games/sdk/unity/package` (cùng kit) hay package Unity riêng trong repo
  này; MCP server trong repo này.
- Có cần chế độ ghi lại thao tác của người chơi để phát lại thành kịch bản test không.

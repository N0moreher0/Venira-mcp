# venira-mcp - handoff note

## 2026-12-23: bench2 chi EN+VI (.tmp-ocr/bench2.py, 160 dong)
- CER vi/en: stock 13.2/0.54%; sirimiri 0.19/1.05%; lai 0.19/0.63% (doc lai 79/160 dong). Toc do lan nay nhieu, khong tin.

## 2026-12-23: bench model tieng Viet (.tmp-ocr/bench.py, 120 dong tong hop)
- CER vi: sirimiri 0.19% (dung ca dong 91%), stock v6 small 13.2%, antialb 9.8%, vietocr 10.5%. CER code: stock 0.98%, sirimiri 4.2% (mat "_", "\\"), vietocr 15.9%.
- Rec sirimiri 61 ms/dong. So do det/full tren anh Orca: .tmp-ocr/speed.log.

## 2026-12-23: model rec tieng Viet co san - chua can train
- HF sirimiri/vocr-models-ppv6-v3 (PP-OCRv6 small, inference.onnx + dict/vi_vietnam.txt) trong .tmp-ocr/vi6: anh Orca 6.65 s, 67 dong, dau tieng Viet va code rat tot (loi nho: "/fx"->"/x", dinh chu). Script .tmp-ocr/cmp.py. CHUA ghi license -> chua dong goi vao repo.
- antialberteinstein/PP-OCRv6-small-rec-vi (Apache-2.0): train tu don, dinh chu tren dong day.
- User muon fine-tune bang Colab (tabhand); cho quyet dinh sau khi xem ket qua. Buoc ke: toi uu toc do, gan vao screen_inspect.

## 2026-12-23: fine-tune rec cho tieng Viet (moi phan tich)
- Dict rec thieu chu Viet: PP-OCRv6 small/medium thieu 88/134, latin v5 thieu 99/134 (script .tmp-ocr/dict.py) -> nguyen nhan mat dau.
- Huong: fine-tune bang PaddleOCR voi dict mo rong + anh chu man hinh tong hop, export ONNX, nap vao RapidOCR.

## 2026-12-23: thu VietOCR ONNX (vgg_seq2seq) - chua tich hop
- Model: github duchoa1297/vietocr-onnx release ocr-v1 (SHA-256 khop README) trong .tmp-ocr/vi; script .tmp-ocr/vo.py (det PP-OCRv6 small + VietOCR).
- Anh Orca: det 2 s + rec 13 s, 78 dong, dau tieng Viet tot; tieng Anh/code/duong dan sai nhieu hon. Chua thu vgg_transformer.
- De xuat: lai 2 model (PP-OCRv6 cho Anh/code, VietOCR cho dong tieng Viet) + gom batch de giam thoi gian.

## 2026-12-23: thu RapidOCR (chua tich hop vao screen_inspect)
- .tmp-ocr/v (venv, rapidocr 3.10.1 + onnxruntime), r.py/r2.py; anh Orca 960x1080.
- PP-OCRv6 SMALL: 6.8 s, 72 dong, giu duoc dau "đ","ư", con mat nhieu dau. v5 latin MOBILE: 13.6 s, mat đ/ư. v6 MEDIUM: 92 s, khong dang.
- So do khi p.py (PaddleOCR cua chat truoc) con treo (PID 24820, ~600 MB) nen toc do co the bi keo cham.

## 2026-12-23 (chat 18): screen process + OCR - XONG
- screen_inspect: them process, list_windows; OCR gop khi a11y < 6, doc anh da chup; helper OCR viet lai bang WinRT (ban C# cu chua tung chay).
- Test live: chrome 189 phan tu, Orca ocr_fallback=on +24 dong. Can restart MCP.
- Con lai: S3 (role Text/Custom/Document, macOS/Linux); OCR tieng Viet mat dau (chua co pack vi). test:memory 5 fail do code memory chua commit cua chat khac.

## 2026-12-23 (chat 17): screen_* nhieu app - buoc 1 XONG, DA PUSH
- WakeChromium + Get-ControlsAwake trong WIN_WORKER_SOURCE (tools/screenshot.ts, chuoi JSON 1 dong: parse/stringify de sua). Test Edge moi: 10/10 link + nut. test:screen-v3 pass. Can restart MCP de nap dist.
- Con lai de xuat: target theo process/list windows; bat OCR khi a11y qua it; them role (Text, Custom, Document); macOS/Linux chua dong toi.

## 2026-12-23 (chat 17): gom skill con 1 - XONG, DA PUSH
- Repo plugin G:\Venira\Venira-mcp-skills: chi con skills/venira-coding-workflow (day du), xoa add-tool/debug-ci/git-pr/memory, plugin 2.0.0; check-skills pass. AGENTS.md/GEMINI.md cua server da dong bo.
- Chua commit (khong phai cua chat nay): Update-venira-mcp.txt, scripts/test-memory.ts, tools/project-memory.ts, Update-npcgame-map.txt, scripts/smoke-screen-v3.ts.
- Con lai: user upload lai venira-mcp.plugin vao app.

## 2026-12-14 (chat 16): screen_act `drag` + doc SDK - XONG, DA COMMIT
- User muon AI bam/test nhu nguoi dung that: dung chuot that (stealth:"off") va them keo-tha. KHONG dua lai PostMessage/SendInput toi hwnd (tier 2 da cat o chat 12, app bo qua post message).
- Them action `drag` {element_id|x,y -> to_element_id|to_x,to_y, button left|right, steps 2-120 (20), hold_ms 0-3000 (120)}. Worker Windows: C# W.Drag (SetCursorPos + SendInput move co nut giu, release trong finally, Escape huy) + lenh PS 'drag'; ScreenBackend.drag? (chi Windows; macOS/Linux -> [screen_unsupported]); stealth auto -> [screen_stealth_unsupported] kem goi y stealth:"off"; stale guard kiem ca element dau va cuoi. Files: tools/screenshot.ts, tools/project-register-screen.ts, tools/project-docs.ts, lib/sdk-registry.ts (cung sua doc screen_act: snap_id, stealth, wait_for), screenshot_tool.md, CHANGELOG.md.
- Test: scripts/smoke-drag.ts (+ smoke-drag.ps1) mo form WinForms, keo 320,320 -> 700,560, form thay down/up dung toa do + 25 move. npm run verify 558 passed; schema-budget khong doi.
- Bay: execute_js mac dinh chi doi 30 s (dung timeout_s); cua so test sot lai tu run bi timeout se DE len form moi va nuot su kien chuot - kill truoc khi chay lai. shell_run lap lai cung lenh fail bi chan [repeated_failure]: doi lenh nho. Engine giu worker PowerShell -> script tsx phai process.exit.
- Con lai: (1) timeout per-call: execute_js/shell_run da co timeout_s, chi can kiem tra venira.shell() trong SDK truyen duoc timeout_s + doc SDK; (2) context drop/keep (server MCP khong xoa duoc context client, chi lam dong tom tat + co drop); (3) co the them drag cho macOS (CGEvent LeftMouseDragged) / Linux xdotool mousedown+mousemove+mouseup neu can.


## 2026-12-05 (chat 15): test screen_act stealth tu chat Claude - KHONG SUA CODE
- User bao: dung Chrome roi chuyen app khac thi AI thay "ok" nhung thuc te khong thay gi. Repo da co Screen v3 (snap_id + stealth, commit 8845237) nen khong con loi im lang.
- Test: screen_act stealth:auto len nut "Show sidebar" (window_title Claude) -> ok:false [screen_stealth_unsupported] kem goi y stealth:"off". Khong dung chuot that. Guard hoat dong dung.
- venira.help("screen") (SDK) chua liet ke snap_id/stealth/window_title cho screen_act: doc SDK cu hon doc tool.
- Chua commit: khong doi code; cay git con file khac chua commit (Update-*.txt, scripts/smoke-screen-v3.ts).


## 2026-12-05 (chat 14): stealth invoke fallback theo vi tri - XONG, DA COMMIT + E2E
- Commit 8845237 (da push origin/main): control khong co AutomationId (Chromium, WinUI) tim bang vi tri click (InvokeLocator {x,y,name,role}), chi nhan cung role + name; khong khop -> screen_stealth_unsupported voi thong diep dung nguyen nhan. File: tools/screenshot.ts, lib/error-codes.ts, scripts/test-screen-v3.ts. build exit 0, test:screen-v3 pass, npm run verify 558 passed.
- E2E sau restart (Chrome that, window_title "Google Chrome", khong activate): click nut "Xem thong tin trang web" stealth auto -> detail "stealth invoke", popup mo, dong lai bang click stealth nut "Dong" (chuot khong bi chiem). ListItem (khong co pattern) -> screen_stealth_unsupported voi thong diep moi dung; snap cu -> screen_stale_element. Deu dung.
- Luu y: snap_id chon dung snapshot moi nhat; monitor va window co id khac nhau. npm run verify mat ~5 phut: chay background + shell_status (foreground bi timeout 4 phut).

## 2026-12-05 (chat 12): cat tier 2-3 triet de - XONG (CHUA COMMIT)
- Context: chat truoc (TUI OpenCode) chon phuong an chat tier 2-3 triet de, roi chet vi loi 50110 insufficient balance giua chung. Code da patch nua duong, chua verify.
- Kiem tra code that: worker KHONG con lenh post / click_restore; engine chi con mot duong stealth (accessibility pattern) + duong chuot cho stealth off. Tier 2-3 da cat that trong code.
- Sua tiep 5 file cho khop code: lib/error-codes.ts (hint + title cua screen_act_failed bo tu tier), tools/screenshot.ts (comment lastTargetHwnd), CHANGELOG.md (runtime id -> automation id, bo post / click_restore), screenshot_tool.md (danh sach worker commands, budget 12 440 -> 12 732 B, row error codes + session cache).
- Verify tren may host: npm run build (tsc) exit 0; npm run verify -> 558 checks passed, chay 2 lan (truoc va sau khi sua doc). test:screen-v3, test:screen-policy, test:schema-budget (minimal 12 732 B), test:minimal-mode deu xanh.
- Snapshot: snap-20261205-012954-826b77 (truoc khi sua doc). CHUA COMMIT - worktree van dirty cho ca lat Screen v3.
- Bai moc thao: venira.edit voi array nhieu file la ALL-OR-NOTHING - 1 edit fail thi moi file bi restore, khong con gi thay doi. Edit tung file mot de biet file nao lech. Replace ky tu dac biet (chi ~, em dash) se lam old_text khong match.

## 2026-12-05 (chat 11): Screen v3 - hwnd + snap_id + stealth (CHUA COMMIT)
- Spec tai screenshot_tool.md (section Screen pipeline v3). Ba thang: screen_inspect lay hwnd (PrintWindow PW_RENDERFULLCONTENT, restore khong activate, fallback desktop khi Chromium blank); screen_act nhan snap_id (stale-ID guard, fail-open, abort ca chain khi mismatch); screen_act nhan stealth auto|off (auto = chi accessibility pattern, khong bao gio cham chuot; control khong co pattern -> screen_stealth_unsupported).
- Worker Windows them lenh capture_window, probe, invoke. Tier 2 (PostMessage) va tier 3 (cursor-restore) da bi cat triet de - app do bo qua post message, cursor-restore van nhay con va lay focus.
- Error codes moi: screen_stale_element, screen_window_capture_unsupported, screen_act_failed. Approval subject phai hash snap_id, stealth, hwnd.
- Files: tools/screenshot.ts, tools/project-register-screen.ts, tools/project-docs.ts, lib/error-codes.ts, scripts/schema-budget.json, README.md, CHANGELOG.md, AGENTS.md, screenshot_tool.md. Budget minimal: 11 019 -> 12 732 B.

## Chat 4-10 (2026-12-04/05): tom tat
- ASCII Vision v1/v2 (asciiRender, #ID labels, colors cap), include_image, diff_elements/wait_for/ocr_fallback, tool screen_inspect/screen_act (tools/screenshot.ts, zero-dependency, gate lib/screen-policy.ts). Update-venira-mcp.txt / Update-npcgame-map.txt la file local cua user - KHONG BAO GIO commit. Release: bump package.json, package-lock.json, server.json, lib/version.ts.

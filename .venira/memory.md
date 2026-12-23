# venira-mcp - handoff note

## 2026-12-23: OCR bo qua khi man hinh doi nhieu - XONG (cho restart)
- ocr_fallback=auto: doi > 40% so voi khung truoc -> khong OCR, co warning; khung on dinh sau do doc day du. 'on' luon doc. Test .tmp-ocr/busy.py + screen-v3 pass; chua test live.

## 2026-12-23: OCR chi doc lai vung doi (buoc 2) - XONG (cho restart)
- WORKER trong tools/ocr-external.ts: regions()/read_frame(); giu dong cu ngoai vung doi, doi > 40% thi doc ca khung. Test .tmp-ocr/dirty2.py 1920x1080: 0.4-0.6 s so voi 2.3-3 s. Cuon man hinh khong nhanh hon.
- build + test:screen-v3 pass; chua test live.

## 2026-12-23: OCR bo qua khung giong het - XONG (cho restart)
- buoc 2 (chi doc vung doi) chua lam.

## 2026-12-23: cache dong OCR - XONG (cho restart)
- worker trong tools/ocr-external.ts, key = vung co muc; batch size tang khong loi.

## 2026-12-23: sua loi box OCR bi cong goc cua so 2 lan - XONG (cho restart)
- tools/screenshot.ts doi box OCR global -> local; commit f0abb3e. Buoc ke: chup lai sindra-studio kiem khung.

## 2026-12-23: loc ky tu Han le (icon bi doc nham) - XONG (cho restart)
- cleanOcrText trong tools/ocr-external.ts; EN/VI la ngon ngu chinh. build + test:screen-v3 pass; chua test live.

## 2026-12-23: gan model OCR fine-tune vao screen_inspect - XONG (cho restart)
- tools/ocr-external.ts (worker RapidOCR, loi/timeout -> WinRT); bat bang ~/.venira/ocr.json {python, model}. Dang tro toi .tmp-ocr/v va .tmp-ocr/quick/rec_vi.onnx (dung xoa .tmp-ocr).
- shot.jpg: lan dau ~18 s, sau ~6 s. Buoc ke: test live, giam thoi gian.

## 2026-12-23: fine-tune quick (40k x 3) XONG
- acc 93.3%; model .tmp-ocr/quick/rec_vi.onnx (Drive venira_ocr/quick/result.zip; rclone remote gdrive: trong WSL Ubuntu).
- bench_ft.py CER vi/en/code: finetune 0.74/0.48/1.31; sirimiri 0.19/1.05/4.21; stock 13.2/0.54/0.98. ~71 ms/dong. Loi con lai: nham dau tieng Viet (ấ/ắ, ể/ễ).
- Buoc ke: chon full 240k x 8 hoac gan model vao screen_inspect.

## 2026-12-23: Colab CLI - DA CAI trong distro Ubuntu moi (F:\\WSL-Ubuntu, user root)
- Goi: wsl -d Ubuntu -u n0moreher0; colab 0.8.1 + keyrings.alt, DA dang nhap Google (token luu khong ma hoa). Runtime web hien [?]; khong chay `colab ssh` tron khi dang train.
- Debian (F:\\WSL) van emergency_ro, chua sua. docker-desktop tren C: chi ~0.1 GB.

## 2026-12-23: full train OCR tieng Viet - DA DUNG theo yeu cau user (~step 900, chua co checkpoint epoch)
- Da them Drive backup + resume + --quick vao script (upload len Colab), dang cho user cap quyen drive.mount; sau do chay --quick. Truoc do: chon (ban nhanh 40k x 3 hay giu 240k x 8).
- Notebook drive/1AeJc57mj-Zr45BqMMT29fbA-nZbNRZeW, script ocr-finetune/train_colab.py (da push 772616f). Smoke EXIT 0; full 240k anh/8 epoch, log /content/full.log.
- Xong tai /content/ocr/result.zip ngay (mat khi runtime ngat, chua co resume).
- Export/convert chay trong venv py3.12 voi paddle 3.2.1; USE_TORCH=0. Go lenh Colab bi tu chen ngoac: gui qua base64.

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


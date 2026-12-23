# venira-mcp - handoff note

## 2026-12-23: DA PHAT HANH v6.3.1 (tag ad3d7bb)
- Release run #94 thanh cong, npm venira-mcp latest = 6.3.1 (kiem tra qua github.com + registry).
- Con de y: phan shell policy trong verify thinh thoang timeout 60s tren may local; CI xanh.
- Poll CI: tong thoi gian cho cua 1 execute_js < 3 phut (client cat o 4 phut, timeout_s khong keo dai duoc), roi goi tiep.

## 2026-12-23: planner + snapshot EPERM - XONG
- npm run verify exit 0. Planner search dung skip_ignored; fixture planner chuyen ra verify-plan-fixture-* (vi .verify-tmp bi ignore). storeBlob retry EPERM/EACCES/EBUSY (chua co test rieng cho race).
- Chua lam: npm 6.2.0 da deprecate (xac nhan bang npm view), da restart MCP.

## 2026-12-23: memory outline/append/replace/drop + don file - XONG (7780375)
- test:memory 61/61. Local verify con fail plan_read_batch_ranks_source vi quet .tmp-ocr (bug nho: planner khong theo .gitignore).
- npm 6.2.0 da deprecate.

## 2026-12-23: DA PHAT HANH v6.3.0 (f15cbe8)
- Tag v6.3.0 da push; release.yml: build/release/docker success, npm = 6.3.0. Gom fix node:sqlite fallback.

## 2026-12-23: better-sqlite3 khi npm 12 chan script - XONG (chua tag v6.2.0)
- lib/sqlite.ts fallback node:sqlite (Node >= 22.13); launcher chi rebuild tren Node cu. Win npm 12.2.3 cai goi: native=false, audit ghi/verify OK; verify 558 pass (worktree sach). Goi moi: .tmp-ocr/venira-mcp-6.2.0.tgz.
- Worktree chinh: npm run verify fail o test-tool-envelopes do tools/project-memory.ts dang sua do (chat khac).

## 2026-12-23: minimal ci/health + search - XONG (cho restart)
- venira.ci()/health() trong lib/sdk-child-runtime.ts; noi lai health/trace/audit/shell_cancel_session. Search theo .gitignore (.tmp-ocr da ignore). CI xanh 45152ce. Skill repo venira-skills 3.0.0 (dee9d4f), chi minimal.

## 2026-12-23: OCR screen_inspect + Dependabot + CI - XONG
- tools/ocr-external.ts: worker RapidOCR (loi -> WinRT), bat bang ~/.venira/ocr.json -> .tmp-ocr/v va .tmp-ocr/quick/rec_vi.onnx (dung xoa .tmp-ocr). Cache dong, khung giong het tra ngay, chi doc vung doi; auto bo OCR khi doi > 40%.
- Model tu fine-tune quick 40k x 3: acc 93.3%, CER vi 0.74 / en 0.48. Full train da dung theo y user; script ocr-finetune/train_colab.py.
- Lockfile cross-spawn 7.1.2, hono 4.13.26, semver va; CI xanh (e0895cf). Buoc ke neu can: log thoi gian trong worker khi man hinh doi nhieu.
- Chia viec: web dung Tabhand, screen_inspect cho app desktop.

## 2026-12-23: Colab CLI - DA CAI trong distro Ubuntu moi (F:\\WSL-Ubuntu, user root)
- Goi: wsl -d Ubuntu -u n0moreher0; colab 0.8.1 + keyrings.alt, DA dang nhap Google (token luu khong ma hoa). Runtime web hien [?]; khong chay `colab ssh` tron khi dang train.
- Debian (F:\\WSL) van emergency_ro, chua sua. docker-desktop tren C: chi ~0.1 GB.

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


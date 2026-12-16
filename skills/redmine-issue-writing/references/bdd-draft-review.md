# BDD 全文送審與回讀

適用階段、最終驗收、更正、精簡、無圖及重試。add_issue_note、update_issue.notes 同規則，禁止改走批次、概述、手動貼上或拆成數則避審。一般開單、留言、欄位更新、附件上傳與其他插件的一般呼叫維持舊參數，省略 review_key。僅為相容舊呼叫保留 general，與省略欄位同樣接受檢查。

## 凍結實際待送內容

1. 在原站讀完整概述、歷程（含所有相關分頁）、附件與 updated_on，確認授權、重複註記、既有圖片及工具能力。更正先定位原註記，逐句查遍原文與後續紀錄，再彙整所有需更正處、正確結論及範圍為一則。沒有新事實不追加。
2. 依[模板](bdd-verification-note.md)完成修正結果標題、逐項業務結果、必要圖說、引用與附件清單。保留逐句證據索引（句子→原件路徑、行號／情境、受測版本、執行範圍）。原件、圖檔、Git 差異、測試輸出留本機。審核前禁止上傳任何檔案或正式寫入。
3. 用下方 snapshot 固定完整送審包，交給**未參與撰寫的獨立唯讀子代理**，只允許讀原件、看圖及回傳報告，不改稿、不寫檔、不上傳、不寫單。審核者核對指紋、原始需求、Git、驗證紀錄與下列全文清單。可兼任一致性與截圖審核，分列結論。
4. bdd-skills 負責實測、原始證據、版本及驗證結論，Redmine 負責最終文案、模板、圖片引用及送出一致性。可沿用 bdd-skills 的獨立全文 PASS，須核實相同站單、完整草稿、附件位元組與證據版本，且涵蓋全部檢查。有可驗證的原送審包可重算指紋比對，不可替舊報告直接補簽目前指紋。僅測試、審圖或摘要 PASS、不能證明同一份時重新派審。未安裝時由 Redmine 直接派獨立唯讀子代理依本頁執行。

## 子代理逐項清單

- 依 bdd-skills 的 issue-reply-draft 核對 body 與 notes。標題後直接逐項交代業務結果，含影響判定的未驗、部分驗證、待確認、失敗或阻塞。逐句對照原件，檢查漏項與過度宣稱。前言、受測版本、測試摘要、整批結論、技術分析或「其他資訊補充」（含改名、空段）均給 FAIL，退回重審。缺少這些資訊不扣分。業務數值與必要圖說須保留。
- 以下統計、版本及技術細節在本機原件與報告核對，保留 counts、versions 審核及逐句證據索引，不放進 notes。
- 每次執行分列全量、篩選條件、局部複測、歷史結果。從原始輸出重算各組、總數、通過、失敗、阻塞、未執行，排除重複計入。區分列、情境、前置準備與測試筆數。未保留輸出不得宣稱該次結果。「偶發失敗」需同條件多次紀錄，「與本單無關」「不影響其他功能」需隔離比對與相應回歸證據。
- 核對修正前後版本、各批受測版、重拍與實際重跑範圍。點名未重跑項目，不得跨版合併宣稱同版全過。例如篩選測試有 120 筆紀錄，全量測試未保存輸出，僅能報告篩選結果。A 組 30 列加 B 組 12 列共 42 列，應說明是否包含前置準備列。舊版回歸若未在新版重跑，須單獨列為歷史結果。
- 依模板逐張實際看最終遮罩圖，核對操作、狀態、可見結果、圖號、檔名、說明與全部交叉引用。檢查非圖片附件內容。無附圖仍核對證據與不適用理由。
- 回報「段落／原句或圖號｜原件定位與觀察｜PASS／FAIL／UNVERIFIED／UNAVAILABLE｜修正或補驗方式」，一次列出全部問題。錯誤 FAIL、缺證或原件不可讀 UNVERIFIED、無獨立審核者或工具 UNAVAILABLE。任何非 PASS、未審或缺欄均停止上傳及寫入，列出阻礙。在本機修正、補證後重審全文。審核 PASS 代表陳述正確，階段失敗可如實回報，不能據以結案。

## 本機檢查（Node 22+）

先查 tools/list。upload_attachment、add_issue_note 與 update_issue 均須支援 review_key，留言需同時支援 dry_run、expected_updated_on、idempotency_key。缺欄就停止，不能用舊服務試送。下列命令相對於本 skill 目錄，使用者與本機 MCP 服務須共用同一帳號和家目錄。JSON、原件、上傳回傳及權杖放在受限目錄，不提交、不公開。命令失敗就停止。

### 1. 建立完整 draft.json

- 固定 site、issue_id、原 updated_on、kind（stage、final、correction）、author（撰稿代理 ID）、version、tool（add_issue_note 或 update_issue）、唯一 idempotency_key、notes 全文。私有註記用 add_issue_note 加 private_notes=true。一次只送註記及附件，其他欄位另依授權處理。
- sources 列出索引、原始輸出、結構化執行紀錄與其他原件的路徑。每筆 runs 用 output 指向原始輸出、excerpt 逐字引用含總數的文字，record 指向該次實測的獨立 JSON 紀錄，索引從零起算。執行紀錄含下例 run 的 label 至 notRun 及原始輸出的 output_sha256，不含 output、record、excerpt。優先使用執行時產生的紀錄，格式不同時，由獨立審核者從原始輸出、版本及指令核實正規化的各欄。**不得從文案倒填或自行補造測試輸出**。缺件、來源無法核對時停止並補證。
- 使用 all、filtered、retest 或 history。前三種限受測版，history 列原受測版本且不得據以結案。label 限簡短測試名稱或篩選條件，unit 為列、筆、個情境或項。可用 summary(run) 產生本機報告統計，禁止寫入 notes。無測試結果的純說明才可 runs=[]，仍需原件。
- attachments 按順序填 path、filename、image，無則 []。唯一檔名使用文字、數字、點、底線及連字號。新圖只能以 {{image:1}} 等占位符獨佔一行，依附件次序從 1 起，其他引用用「同圖片 N」。提交前確認每個來源和附件可讀。

以下為合成資料的欄位示例，實際 notes 要含完整模板。

```json
{"site":"demo","issue_id":42,"updated_on":"2026-12-15T12:00:00Z","kind":"stage","author":"writer","version":"rev1","tool":"add_issue_note","idempotency_key":"demo-42-batch-1","notes":"## 修正結果\n### 修正項目 1：查詢訂單\n結果：已修正。查詢後清單顯示 2 筆訂單。","sources":["run.log","record.json","observations.txt"],"attachments":[],"runs":[{"output":0,"record":1,"excerpt":"passed 2 of 2","label":"查詢","scope":"filtered","version":"rev1","unit":"筆","groups":[2],"total":2,"passed":2,"failed":0,"blocked":0,"notRun":0}]}
```

### 2. 獨立送審

執行 `node scripts/bdd-review.mjs snapshot draft.json` 取得包含全文、原件及附件的 SHA-256 fingerprint。SNAPSHOT 自動撤銷同操作鍵的舊許可，本身不放行。獨立子代理回傳報告後，原樣保存結論為 review.json。lines 依序覆蓋每一非空行（含標題、圖說及占位符），text 逐字一致，source 指向 sources，location 是原件定位，quote 必須可在該文字原件找到。每個 run 另在本機核對 output、excerpt 與 record。圖說可引本機操作紀錄，另按順序對每個附件填寫 filename、sha256、observation（實際看到的依據）、status。

```json
{"fingerprint":"受審指紋","reviewer":"reader","independent":true,"readOnly":true,"status":"PASS","issues":[],"checks":{"fullText":"PASS","evidence":"PASS","counts":"PASS","versions":"PASS","images":"PASS","impact":"PASS","consistency":"PASS"},"lines":[{"text":"## 修正結果","source":2,"location":"observations.txt 第 1 行","quote":"查詢後清單顯示 2 筆訂單。","status":"PASS"},{"text":"### 修正項目 1：查詢訂單","source":2,"location":"observations.txt 第 1 行","quote":"查詢後清單顯示 2 筆訂單。","status":"PASS"},{"text":"結果：已修正。查詢後清單顯示 2 筆訂單。","source":2,"location":"observations.txt 第 1 行","quote":"查詢後清單顯示 2 筆訂單。","status":"PASS"}],"attachments":[]}
```

### 3. 鎖定、上傳、預覽、正式送出

1. 有授權且全部 PASS 後，執行 `node scripts/bdd-review.mjs upload draft.json review.json` 取得 review_key，無圖也要執行。命令只建立本機核准紀錄。每次實際上傳前重查，同一批每檔只上傳一次。upload_attachment 帶 site、review_key、filename 及核准檔。MCP 在傳輸前比對檔名、類型與同一份位元組的 SHA-256。逐筆保存回傳，核對 sha256、bytes、token、filename、content_type 與 markdown。只替換對應圖片占位符。失敗或回應不明先停，禁止盲目重傳。
2. delivery.json 包含 tool、receipts（依序完整上傳回傳，無則 []）、request、preview。request 只填 site、issue_id、notes、review_key、expected_updated_on、idempotency_key、dry_run=false。私有時才加 private_notes=true，有附件才加 uploads，每筆限 filename、token、content_type。先以相同工具與參數只改 dry_run=true 取得 preview，確認 changes 空白、註記摘要 note_sha256 與完整請求摘要 request_sha256 存在。單純預覽不呼叫上傳。
3. `node scripts/bdd-review.mjs send draft.json review.json delivery.json` 核對預覽與實際請求，PASS 才由主流程原樣送出 request。腳本本身不呼叫 Redmine。服務在送出前再核對工具、站單、時間、鍵、全文、可見性、附件順序、token 和預覽。衝突、unknown、replayed 等沿用安全寫入規則，不換鍵重送。
4. 核准紀錄存於 ~/.redmine-mcp/bdd-reviews，許可限一小時。建立快照時會另存站台、單號與註記或操作鍵組合的雜湊，附件以站台及檔案內容雜湊標記。撤銷許可仍保留這些識別紀錄，防止省略鍵、改檔名或拿 BDD token 改走一般工具。重跑 upload 會清除原預覽與送出許可，保留已嘗試的附件紀錄。重審前、撤回、改稿、換檔或補證前先以**原草稿**執行 `node scripts/bdd-review.mjs revoke draft.json`；檢查失敗也會嘗試撤銷同一操作鍵。新版本重新 snapshot、全文派審。無法確認撤銷時停止。不可省略 review_key 或改用 general、直接 API 或舊服務。

### 一般呼叫及附件的相容性

- 一般開單、留言、更新與上傳沿用舊參數。省略 review_key、傳 null 及舊值 general 的一般留言和上傳經相同檢查。一般預覽不產生 BDD 送出許可。已登記文字會比對自動嵌圖前後、換行和空白差異。核准送出仍逐字比對最終文案。
- 一般上傳會在同一目錄寫入站台與 token 組合的雜湊及檔案 SHA-256，須有寫入權限。之後若檔案納入 BDD，不能沿用原 token 繞過審核。開單掛檔也會檢查。舊版或外部服務簽發且未留下紀錄的 token 無法回溯檔案內容。
- 同一服務設定中的別名依 URL 來源及子路徑分組，忽略結尾斜線。攔截共用登記資訊，核准仍限原站台名稱及單號。不同網域或跨帳號、跨家目錄無法自動關聯。
- 上傳時還沒有單號，因此同站其他單重用同內容的已登記檔案也會被擋。遇到共用附件、目錄無法寫入或誤判，先核對用途和登記狀態，禁止刪除審核紀錄、改名或改走其他入口重傳。

### 4. 回讀與結案

獨立審核者依相同版面與逐項標準複核本次回讀內容，另查更正取代關係，不改歷史註記。服務送出後讀取 journals 與 attachments，核對新增註記、作者、可見性、全文、附件 ID、名稱及大小。確認 bdd_readback.status=PASS、journal_id 及摘要，再以 get_issue 讀回實際註記與附件，逐圖核對位置、顯示與引用；必要時下載比對 SHA-256。結果不明、重複或不符即停止結案，回報差異，不自動重送、補傳或追加更正。階段及更正不能當成最終結案依據。

工具可核對資料一致性，無法驗證同一作業系統帳號下申報的代理身分、原件是否造假或任何自由文字的真偽。服務會攔截已登記的內容及明顯的 BDD 模板與結論。尚未建立快照、無識別資訊的自由文字或普通檔名無從可靠判斷用途，所有 BDD 呼叫者都必須先建立快照、完成全文審核再呼叫工具。

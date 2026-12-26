# TextRPG Engine

[繁體中文](README.zh-TW.md) | [English](README.md)

**[直接在 GitHub Pages 上使用](https://hsinyu-chen.github.io/text-rpg/)**

<sub>LLM 設定好之後，可以直接打開 chat header 的**[內建 AI Agent](#5-內建-ai-agentkb-編輯--qa--ui-引導)**問「遊戲怎麼玩？」——它熟悉所有指令、存檔 / Auto-Update 流程，以及 KB 結構。</sub>

> [!NOTE]
> 此 GitHub Pages build 未配置 GCP OAuth 憑證，**Google Drive 同步功能已停用**。其他功能（Gemini API、OpenAI 相容 endpoint、本地檔案系統、llama.cpp）均正常運作——請自備 API Key。若需要 Drive 同步，請自架並填入自己的 OAuth client（見 [GCP 配置](#gcp-配置-oauth)），或改用 S3 / Local Folder 後端。

一個本地優先（Local-First）的 TRPG 引擎，專注於嚴謹的狀態管理與長窗口敘事。Gemini、任何 OpenAI 相容 endpoint、llama.cpp 皆為一等公民 Provider；本地 llama.cpp 路徑為功能最完整的一條（即時 PP/TG 速度指標、持久化 slot KV cache、tool-call 探測）。

TextRPG 是一個**本地優先 (Local-First)**、**自帶金鑰 (Bring Your Own Key)** 的 Web 應用程式，圍繞長窗口 LLM 而設計（也支援打包為 Tauri 桌面版，見 [部署指南](#部署指南)）。它不同於傳統的 AI 聊天機器人，而是將 LLM 視為一個嚴謹的「地下城主 (DM)」，透過結構化思考與邏輯判定推進劇情，並把遊戲狀態（物品、任務、劇情摘要）持久化於本地 Markdown 檔案中。透過 JSON Schema 強制模型執行「判定優先」的流程。

## 目錄

- [功能展示](#功能展示)
- [快速開始](#快速開始)
- [安裝為 PWA](#安裝為-pwa)
- [建議使用流程](#建議使用流程)
- [遊戲指令使用指南](#遊戲指令使用指南)
- [技術架構](#技術架構)
- [功能特性](#功能特性)
- [LLM 服務商選項](#llm-服務商選項)
- [編輯與自動化](#編輯與自動化)
- [開發](#開發)
- [部署指南](#部署指南)
- [本地化指南](#本地化指南)
- [建立新遊戲與匯出模版](#建立新遊戲與匯出模版)
- [提示詞調教指南](#提示詞調教指南)
- [授權協議](#授權協議)

## 功能展示

![主要遊戲介面 — 回合播放與分析軌跡](images/1.png)
![任務完成與多 NPC 反應、狀態追蹤](images/2.png)
![自動世界更新 — 逐段差分審核](images/3.png)
![自動世界更新 — 完整檔案差分檢視](images/4.png)
![內建 AI Agent 在獨立的 Picture-in-Picture 視窗中回答「故事裡 Luna 在哪則訊息給我目前的任務？她有提到獎勵嗎？」](images/5.png)

---

## 快速開始

1. **安裝與啟動**:
    *   下載專案原始碼 (請確保已拉取子模組：`git submodule update --init --recursive`)。
    *   在專案資料夾開啟終端機。
    *   輸入 `npm install` 安裝所需依賴。
    *   輸入 `npm start` 啟動網頁介面。
    *   *(如果您覺得 `npm` 聽起來像是在清喉嚨，強烈建議諮詢您身邊的 AI 助手——它們對此非常有耐心！)* 🤖

2. **初始設定**:
    *   點擊介面左上角的 **Settings** (設定) 按鈕。
    *   填入您的 **Google Gemini API Key**。
    *   檢查 **Output Language** (預設為繁體中文)。

## 安裝為 PWA

本 App 內建 service worker 與 manifest，可安裝為 PWA — 取得全螢幕、桌面圖示、App 內時間/電量顯示，以及經由 service worker 中繼的串流通道（鎖屏短時間內 LLM 回合不會被切斷）。Chrome 在 Android 已不再自動跳出安裝提示，請從瀏覽器選單手動安裝：

*   **Android Chrome / 桌面 Chrome / Edge**：瀏覽器選單（三個點）→ **Install app** / **Add to Home screen**。
*   **iOS Safari**：分享按鈕 → **Add to Home Screen**。iOS 沒有 Battery Status API，App 內的電量指示會隱藏，其他功能正常。

## 建議使用流程

1. **首次遊玩 (Act I)**
   *   **開始**: 前往 **Session** 分頁 → 點擊 **New Game**。**建議走 Generate 分頁** —— 用一段描述告訴 AI 您想要的世界與主角，讓 Agent 自動填寫全部 9 個世界檔案（詳見下方〈AI 世界生成器〉）。**Pre-build** 分頁目前僅內建一個非常陽春的 demo 劇本，用來快速試玩引擎可以，認真遊玩請走 Generate。
   *   **遊玩**: 與 AI 進行角色扮演與劇情推演。
   *   **章節結束**: 一個劇情段落收尾時，按輸入欄旁的 **Save** 按鈕（磁碟片圖示）→ 確認 dialog → 跑 SaveAgent。
   *   **更新世界**: 存檔完成後跳的 **Auto-Update** 視窗會逐條列出 KB 更新建議。兩種套法:**套用到本幕**(寫進目前這本書、在聊天留一條存檔痕跡、並鎖住新回合直到你開下一幕),或 **套用並開新幕**(預設;保留本幕不動、可重玩,直接開下一幕套用更新並開場)。

2. **備份（重要）**
   *   **雲端同步**: 在 **Session** (冒險之書列表) 點擊 **"Sync All"**，將所有 Book 與 Collection 與目前選定的 Sync Provider 雙向同步。同一本 Book 在兩台裝置上都玩過時，兩個版本都會留下，其中一個另存為衝突副本。在側邊欄頂端的 **同步來源** 切換 Provider:
       *   **S3-compatible** *（強烈建議）* — 貼上 endpoint / bucket / access key / secret key 即可。已用 SeaweedFS 實測；任何相容 SigV4 + path-style URL 的 S3 服務（MinIO、R2、AWS）理論上都能用。自架的話一個 `docker-compose up` 就跑起來，日常使用速度也比 Drive 快。
       *   S3 表單提供 Import / Export 按鈕，可將設定以 JSON 來回複製，跨裝置部署不必重打欄位。
       *   bucket 的 CORS 規則由 App 自己寫：沒有任何規則允許 App 目前的來源（origin）時補一條；原有的規則保留，只替沒有露出 `x-amz-meta-last-active` 的規則補上這個同步要讀的 header。**其他允許的來源（選填）** — 一行一個 `scheme://host[:port]` — 會把這些來源也加進去。瀏覽器或桌面版所在的來源不在 bucket 的規則裡時，那台完全連不上 bucket（連改規則都不行），所以要在已經能同步的那台裝置把它加到這一欄；被擋下的那台，S3 的錯誤訊息會這樣提示並寫出要加的來源（桌面版依 Tauri 的預設，Windows 是 `http://tauri.localhost`、macOS / Linux 是 `tauri://localhost` — 未實測）。這一欄跟著 JSON Import / Export 走，除此之外只存在這台裝置。
       *   **Google Drive** — App Data 資料夾；需要 GCP OAuth Client ID。*只有在你真的完全不想自架任何儲存服務時才推薦這條路* — Drive App Data API 明顯比自架 S3 慢，OAuth 設定也繁瑣。詳見下方 [GCP 配置 (OAuth)](#gcp-配置-oauth) 章節。
       *   **Local Folder**（本地資料夾）— 透過 File System Access API 選一個本機資料夾。**僅 Chromium 系**（Chrome / Edge / WebView2；Firefox / Safari 上 radio 灰反白）。Auto-sync 為 opt-in,只在 FSA 權限為 `granted` 狀態下生效 — 請在瀏覽器權限提示中勾選 **「Allow on every visit」（永久允許）**,grant 才會跨 reload 持久化。若只給了 transient（"Allow this time"）權限,下次 reload 會掉回 `prompt`,此時 auto-sync flag 會被自動關閉並彈出 snackbar 提示重新授權;避免 toggle 顯示開啟但實際上什麼都沒在同步。*零基建跨裝置同步選項*:把選定的資料夾指到桌面端 cloud client（Dropbox / Google Drive 桌面版 / iCloud Drive / Syncthing）同步的位置。注意 — 這等於串了兩層 sync(本 App → 資料夾 → cloud client),擴散速度慢,且兩台裝置同時編輯時容易產生衝突檔（`Foo (1).json`、`.sync-conflict-*.json`)。`list()` 會自動過濾掉這類檔案,但底層 cloud client 若不會自動處理就得手動解決。
   *   **Local KB Files**(本地 KB 檔案):側邊欄 **Files** tab 內的 **Local File System** 區塊 — 選一個資料夾後可用 **Load**(disk → IndexedDB)或 **Sync**(book ↔ 資料夾,逐檔決定)在目前 book 的 KB 檔(world / system / lore 之類 markdown)與本機之間來回搬。**Sync** 逐檔列出兩邊:左邊是資料夾裡的內容,右邊是同步後的內容、可以直接修改;勾選的檔案會寫到和右邊不一樣的那一邊。book 裡有內容、資料夾沒有或內容不同的檔案預設勾選,寫到資料夾;只在資料夾裡、或在 book 裡是空白的檔案預設不勾:資料夾裡有內容時,勾了就帶進 book;在 book 裡是空白、資料夾沒有的檔案,勾了就寫到資料夾。**Load** 以資料夾的內容取代目前 book 的 KB 檔;資料夾讀不到、或裡面沒有任何劇情檔時,book 不會變動。適合用外部編輯器改 KB 或做版本控管。這只處理「目前 book 的 KB *檔案*」,**不是完整 book 備份** — 跨裝置 book 同步請用上面的 provider。

3. **下一章節 (Act II+)**
   *   **建立下一章**: 一個 Act 結束時，點擊側邊欄的 **"Create Next"** 按鈕，系統會自動建立一本新的冒險之書（例如 "Act 2"），繼承所有記憶與數值。新書會落在與來源書相同的 Collection 內。
   *   **繼續遊玩**: 開啟 **Session** (冒險之書列表) -> 選擇最新的冒險之書繼續。
   *   **循環**: 遊玩 -> **Save** 按鈕 -> 在 **Auto-Update** 審核 -> **套用並開新幕**(或 **套用到本幕**,之後再 **Create Next**)。

---

## 遊戲指令使用指南

### 行動 (Action) : 推進劇情的主要方式
**格式**: `([心境]動作)台詞或內心獨白`  
*範例*: `([緊張]抱著女主角，說)你還好嗎??`  
> [!TIP]
> 任何行動皆為「嘗試」，AI 會根據能力、環境與隨機事件判定成敗。
>
> **降低被擋機率的技巧**：強烈建議使用**第三人稱**完整句描述行動（例如：「里昂擁抱了瑪莉」），盡量避免使用省略主詞（「擁抱了瑪莉」）或第一人稱（「我擁抱了瑪莉」）。明確的主詞能顯著降低 AI 誤判並減少觸發 API 安全性阻擋的機率。

### 快轉 (Fast Forward) : 跳過平淡時段
**格式**: `目標時間或地點`  
*範例*: `三天後` 或 `回到旅館`  
> [!NOTE]
> 若快轉期間發生特別事件（如 NPC 拜訪），系統會自動停止快轉並進入對話。

### 系統 (System) : 劇情修正或提問
**格式**: `命令內容`  
*範例*: `這個 NPC 的反應不符合他的設定，他應該更謹慎`  
> [!IMPORTANT]
> 用於 OOC 對話或對劇情提出質疑。AI 會直接修正劇情或提供邏輯解釋。

### 存檔 (Save) : 分析並同步狀態
**操作**: 點輸入欄旁邊的 **Save** 按鈕（磁碟片圖示）；按下後跳確認 dialog，確認即直接執行（不需要在輸入欄打任何字）。
> [!NOTE]
> 存檔走 multi-agent 路徑：由 SaveAgent 把本 ACT 自 `--- ACT START ---` 起的 logs 與摘要整理成一份 hunk manifest（一串逐字的 KB 編輯），再交給 Auto-Update 視窗讓你逐條審核。審核後兩種出口:**套用到本幕**（寫進目前 KB、在聊天留一條存檔痕跡、並鎖住新回合直到你開下一幕）或 **套用並開新幕**（保留本幕可重玩，把更新套進新建的下一幕）。整個流程不經過主敘事 turn engine。
>
> 進階存檔 agent（預設關閉）會在交給 Auto-Update 前再精修 manifest —— 全開時的完整 agent 執行順序見 [AGENT-EXECUTION-ORDER.md](AGENT-EXECUTION-ORDER.md)。

### 繼續 (Continue) : 自然推進
**動作**: 直接點擊發送或輸入 `繼續`  
> [!TIP]
> 用於等待 NPC 反應或觀察環境變化。

---

## 技術架構

### 1. 雙階段推理流程 (Two-Stage Reasoning)
為了避免 LLM 常見的邏輯不一致與幻覺問題，每一回合的生成被嚴格定義為兩個階段：
*   **Analysis Phase (Hidden)**: 強制模型輸出 `analysis` 欄位，進行意圖識別、規則檢核與環境狀態檢查。此階段的輸出不會顯示給終端用戶。
*   **Generation Phase (Visible)**: 基於 Analysis 的結果生成 `story`，並同時更新 JSON 格式的 `inventory_log` (物品)、`quest_log` (任務) 與 `world_log` (世界事件、地標物產、裝備科技與魔法開發)。

### 2. 混合式上下文管理 (Hybrid Context Management)
針對 Gemini 3 的長窗口特性，引擎實作了多種 Context 策略：
*   **Smart Context**: 動態組裝「劇情大綱（Markdown）」+「完整對話歷史」。
*   **Context Caching Integration**: 整合 Gemini API 的 Context Caching 功能。當 Token 數超過閾值（如 32k），自動建立服務端 Cache，將重複的 System Prompt 與歷史訊息快取，顯著降低 Time-to-First-Token (TTFT) 與 API 成本。

### 3. 兩次呼叫模式 (Resolver + Narrator) — 選用

把每回合的故事生成拆成兩次 LLM 呼叫的另一條引擎路徑：

1. **Resolver call** — 產出結構化 `analysis` 物件（場景快照 + 原子動作 `steps[]`，每步含 `breaks_ideal: boolean` + 全場景 NPC／物件反應，**含 NPC 原文台詞**），加上玩家意圖欄位 `ideal_outcome` / `ideal_strength`。**不產敘事**。Schema 與 1-call 的 `analysis` 完全相同，兩種模式產出同一份結構化 trace。
2. **截斷 (Truncation)** — 程式掃過 `steps`，從第一個 `breaks_ideal=true` 步驟之後全部砍掉，這樣未執行的對白／動作就無法滲漏到敘事裡。
3. **Narrator call** — 只收到截斷後的 analysis（所有 NPC 對白皆已綁好）與 resolver 的 `ideal_outcome` / `ideal_strength`，由它寫出真正的 `story` 與 `*_log` 更新。因為每個 NPC 反應都附 verbatim `dialogue` 欄位，narrator 會直接引用台詞原文，不再用「用 XX 口吻回應」這類動作轉述代替。

切換 chip 標示為 **`1 Call`** / **`2 Call`**，位於輸入欄正上方的狀態列；點一下即切換。設定是裝置本地的（存在 localStorage），且**僅作用於 story intent**（`action` / `continue` / `fast_forward`）；`system` 走單次呼叫；存檔走獨立的 multi-agent 路徑（見〈存檔 (Save)〉），不受此 toggle 影響。預設 `1 Call`。

**什麼時候用 2-Call 比較有幫助**
*   多步驟動作場合，single-call 的 narrator 常常會「順勢演完」一個主角其實做不到的事 — 例如握手被 NPC 婉拒、施法但魔力不足。
*   邊界判定 — analysis 階段已經看到應該停下的理由，敘事卻仍然流暢地寫了過去。
*   想把「推演判定」跟「敘事產出」分開 inspect — resolver 的逐步 trace 會渲染在既有的 **Atomic Breakdown & Check** 面板。

**選填的使用者自訂 `ideal_outcome`**

引擎模式 chip 旁邊有一個 **`理想結果`** chip（1-Call / 2-Call 兩種模式都可用）。點開會展出輸入欄正上方的單行文字框。填了之後判定行為會改變：
*   模型被指示**一字不漏地**用你給的文字當 `ideal_outcome`，並以此為基準判定每一步；不可以再自行 infer。
*   留空 / 收合 = 模型自行從你的動作文字 infer `ideal_outcome`（預設行為）。
*   設定值會跟著使用者訊息一起保存 — 「編輯後重送 (Edit & Resend)」會把欄位重新填回，`<System>` 校正後的自動重跑也會把它帶過去（這樣修正後的重跑會看到相同的 constraint）。
*   訊息送出後，使用者氣泡下方會顯示一個小 chip（`理想：...`），所以 constraint commit 後仍可見。

適用情境：複合行動裡模型自然 infer 可能會猜錯目標 — 例如「精準命中眉心」（perfectionist）、「打贏這場架」（pragmatic）、「逃出包圍」（desperate）。相同的動作字串配不同的 `ideal_outcome` 判定結果會不一樣。

**模式間的差別**：2-Call 把 `ideal_outcome` 列為 resolver schema 必填欄位（必須 verbatim echo），narrator 再讀一次，等於兩層強化；1-Call 只在 prompt 層面提醒一次，沒有 schema 級保證。小模型 / 嚴格 constraint（如「不被任何人察覺」這類 binary 目標）建議搭 2-Call 使用。

**成本特性**

*   一回合兩次呼叫 → 單純看大約是 2× token 成本，但 system prompt + KB 的 cache 前綴在兩次呼叫間共享，所以 prefill 成本只在每回合那段（很小的）尾巴翻倍。
*   側邊欄的 context window bar 顯示的是 **narrator-only** 的回合結束後 cache 佔用（resolver 的前綴會在 narrator 執行時被覆寫）。Session 總成本一行則照樣會計兩次呼叫的費用。
*   遊玩中途從 2-Call 切回 1-Call，先前的 2-Call 回合不會被重新生成，會以敘事原文留在歷史中。

### 4. 本地優先儲存 + 雲端同步 (Local-first Storage with Cloud Sync)
Books、Collections、Settings 都存在每台裝置的 IndexedDB 中；雲端 backend 負責跨裝置同步，但本地 store 才是權威來源 — 離線時仍可正常使用。
*   **Source of Truth**: IndexedDB。讀取走本地、寫入先寫本地再透過 sync 層擴散。
*   **同步策略**: 每台裝置為每個同步位置的每本 Book 記一份基準：上次兩邊一致時，這本 Book 在這台與雲端的 `lastActiveAt`，以及當時的書名、Collection、內容雜湊、訊息與 KB 檔的數量。從那之後變過的一邊蓋過沒變的一邊，不看哪台的時鐘比較快。兩邊都變過，或沒有基準時（從沒有基準的版本升級後第一次同步、新裝置、沒同步過的同步位置），改看內容：一邊的內容仍與基準相同，代表它只改了書名或 Collection，就採用另一邊的內容；否則一邊有另一邊的每一則訊息與每一個 KB 檔，就由它取代另一邊。基準之後只有一邊改過的書名或 Collection 會留下，不論採用哪一邊的內容；兩邊都改過時，用內容被採用那一邊的，就算另一邊改得比較晚；這台沒有的 Collection 不採用。沒有基準時分不出是誰改過書名、Collection 或倒過帶：書名與 Collection 跟著內容走，內容較完整的版本會取代倒帶過的。誰也沒有包含誰，或被包含的那一邊訊息與 KB 檔比基準少（在那裡刪過訊息，也就是倒帶，或刪過檔案）時，兩個版本都留：原本那本換成雲端的版本（其他裝置也是用這個 id 認得它），這台的版本另存成「X(衝突副本)」，雙向同步會上傳副本，只拉時副本留在這台；正開著那本時，會直接在副本上繼續。只推時這種 Book 兩邊都不動，等你做一次雙向同步：自動同步只提醒一次，手動同步每次都會說。這台只改過書名或 Collection、別處改過內容的 Book，也要等雙向同步才合併，這時不會通知。Collections 以 `updatedAt` 做 newer-wins。時間戳記在雲端物件的 metadata。
*   **被取代的版本**: 同步用來取代的版本若少了原版本的一部分（例如別台重新產生過回答），被取代的版本會留在這台；別台刪除一本 Book 時，同步在這台刪掉的那一版，以及在雲端刪掉、這台沒看過的那一版，也都會留下。強制拉取與還原在這台換掉或刪除的版本，也用同樣的方式留下。位置在 *進階同步工具 → 被同步取代的版本*：每本 Book 最新 3 份，保留 14 天；互相包含的版本只留內容最多的那一份。
*   **刪除**: 跨裝置刪除靠 per-id tombstones（帶自己的 `deletedAt`）傳遞，長時間離線的裝置回來後仍能收到刪除訊息；那台從上次與雲端一致之後做的變更會另存成衝突副本。雲端有刪除的那台沒看過的版本時不會刪，那本 Book 會回到那台（只推的裝置除外）；沒有基準時，只有比刪除時間新的版本不會刪；較舊的版本會先留在刪除的那台（列為被取代的版本）再從雲端移除，留不住時刪除會先等著。
*   **同步位置**: 第一次寫雲端的同步會在雲端建立 `location.json`，和 Book 的資料夾放在一起，裡面是一個隨機 id。基準跟著這個 id：另一個 bucket、前綴、資料夾或帳號就是另一個位置，換回先前的位置時接著那裡的基準：這段期間玩的、改名的、倒帶的都留著；別台在那裡刪除一本 Book 之前，這台玩下去的內容會另存成衝突副本並通知（刪除之後才玩的，那本 Book 維持原樣）。在一個位置強制拉取或還原換進來的內容不算這台的變更（書名與 Collection 算）：它比這台上次在別的位置同步的版本少了內容，或兩邊各有對方沒有的內容時，下次在那裡同步會像衝突一樣兩邊都留並通知（只推時兩邊都不動，也會通知）；那裡的版本只是從它接著玩下去時，改用那裡的；那裡的內容它都有時才上傳。之後在這台刪除那本 Book，不會刪掉別的位置那一版。這台還沒同步過的位置，包括清空重來的雲端，第一次同步照內容判斷。只拉的同步不會建立這個檔。沒有這個檔、或拒絕建立它的雲端（金鑰只能讀、空間不足）照樣同步，同一種來源的這類雲端都算同一個位置，之後有了這個檔就算新的位置。整份複製出來的雲端和原本的算同一個位置：複製時不要帶 `location.json`。還沒送出的刪除，會送到這台下一個寫入的位置；只拉的同步已經把那本 Book 帶回來時，只有那個位置就是它來的地方才會送出。已經送出的刪除不會傳到其他位置：換回還有那本 Book 的位置同步時，它會再出現，要在那裡也刪一次。先前版本存下的基準，歸更新後第一個同步到、有 id 的位置；之後又退回先前版本時它存的，會被捨棄。所以要換位置之前，先在目前的位置同步一次（不要用只拉）；和沒有 id 的雲端同步時，基準就用在那裡，有同步改動過基準之後就不再給別的位置。先前的版本不會讀、也不會動這個檔。
*   **一直失敗的項目**: 自動同步整體成功、只有個別的 Book 或 Collection 失敗，或讀不到雲端的刪除紀錄時，第一次不通知；同一項連續兩次自動同步都失敗，才跳一則通知，寫出這台查得到的名稱（最多兩個），只說一次，等它有一次同步沒失敗、換了 backend、同步位置或方向，或重新開啟 App 之後，又連續失敗兩次才會再說。
*   **連不上同步位置**: 自動同步整次失敗連續三次，就停用並跳一則通知，要到側邊欄頂端的 **同步來源** 自己打開。瀏覽器離線時的失敗不算，連線回來幾秒後會自己同步一次。S3 伺服器 30 秒沒有回應（上傳大的檔案時等久一點）就當作失敗並說明，不會一直等。
*   **新舊版本混用**: 沒有基準的舊版只比時間，仍可能蓋掉雲端或它自己那台上別的版本；基準只有時間的舊版，仍可能把別台改過的書名或 Collection 改回去，或讓倒帶失效。請把每台裝置都更新。
*   **快照與還原 (Snapshots & Restore)**: `Force Push` / `Force Pull` 在覆蓋前會自動建一份時間點快照（push 拍雲端，pull 拍本機）。使用者也可手動建快照，restore 前會自動建一份 `preRestore` 救援點。所有快照在 *Advanced Sync Tools* dialog 中列表，可 restore / delete / 編輯 note；auto-trigger 的快照有保留上限，手動快照永久保留。還原會把雲端改寫成和快照一樣，並把快照裡的 Book 與 Collection 換到這台；這台上快照裡沒有的留著不動，結束時的訊息會寫出是哪幾本 Book（最多五本）與總數；快照記著已刪除的會在這台刪除（裡面有留下來的 Book 的 Collection，等下次會下載的同步才刪，Book 之後列在 `root`）。強制拉取則是讓這台變成目前雲端的鏡像，雲端沒有的 Book 與 Collection 會在這台刪除。兩者都先存好開著的 Book，會少掉訊息或 KB 檔的 Book 先留一份（在這台改過、還沒上傳的書名與 Collection 不留）；留不住的維持原樣並回報。兩者都不動設定。還原之後，有 Book 或 Collection 不在快照裡的裝置，包括做還原的這台，下次會上傳的同步會把它們帶回雲端；有變更還沒上傳，或沒有基準的其他裝置，也可能把自己的版本帶回雲端。
*   **File System Access**: 透過瀏覽器 File System Access API 提供可選的磁碟匯入 / 匯出 — 用於與 VS Code / Obsidian 等外部工具互通，不是主儲存層。

## 功能特性

| 特性模組 | 技術實作細節 |
| :--- | :--- |
| **冒險之書 & Collection** | Books 透過 **Collection** 分組管理。`New Game` 會以 `${玩家名} · ${場景名}` 規則自動建立 Collection;`Create Next` 與 `Create Scene` 繼承來源書的 Collection。Books 可透過 dialog 在 Collection 之間搬移,active book 所在的 Collection 會 highlight。保留一個 `root` Collection 收容未分類或舊版資料(在 Collection 概念引入前已存在的書會自動遷移到此)。 |
| **同步後端 (Sync Backends)** | 可插拔 Provider 註冊機制 — Books、Collections、Settings 全部走同一個 `SyncBackend` 介面。內建三個 Backend:**Google Drive**(App Data folder)、**S3-compatible**(`@aws-sdk/client-s3`,lazy-loaded,使用 Drive 時 SDK 不進 initial bundle),以及 **Local Folder**(File System Access API,僅 Chromium 系 — `isAvailable` capability gate 在沒有 `showDirectoryPicker` 的瀏覽器上自動把 radio 灰反白)。雙向同步依這台的基準判斷每本 Book,誰也不能取代誰的 Book 兩個版本都留;Collections 以 `updatedAt` 做 newer-wins,並以跨裝置 tombstones 傳遞刪除。 |
| **快照與還原 (Snapshots & Restore)** | `Force Push` / `Force Pull` / Restore 在執行前會自動建立時間點備份(push 拍雲端、pull 拍本機、preRestore 拍雲端),使用者也可手動建快照。*Advanced Sync Tools* dialog 列出所有快照並提供 restore / delete / 編輯 note 等操作;auto-trigger 的快照會自動 retention,手動快照永久保留。Restore 期間本機會 quiesce auto-sync,並提示使用者其他裝置先暫停同步。對話框的「被同步取代的版本」分頁列出 Book 被同步、強制拉取或還原換掉或刪除時留在這台裝置上的版本(不上傳,每本留最新的 3 份、最久 14 天),每一份都可以另存成新書或刪除。 |
| **狀態追蹤** | 利用 Gemini 的 JSON Mode 輸出結構化資料，自動解析並更新前端狀態 (Signals)。 |
| **World Log** | 新增 `world_log` 追蹤欄位，專門記錄世界事件、勢力動向與科技魔法發展，實現自動化的世界觀演進。 |
| **Currency** | 內建即時匯率轉換 (TWD, USD, JPY, KRW...)，可自訂顯示幣別，精確掌控 Token 消耗成本。 |
| **Prompt Injection** | 支援動態注入 System Instructions，允許在 Runtime 修改 `<Action>` 與 `<System>` 模式的底層邏輯。(存檔走 multi-agent 存檔管線,使用專屬 prompt。) |
| **Token Cost Tracking** | 內建 Token 計算器與匯率轉換模組，即時監控 Input/Output/Cache 消耗並預估費用。 |
| **UI/UX** | 基於 Angular 21 (Zoneless/Signals) 與 Angular Material 3，提供現代化的響應式介面。 |
---

## LLM 服務商選項

TextRPG 透過 Provider 介面抽象化 LLM 後端。目前內建三種選擇：

### Gemini（雲端，預設）
最容易上手，可直接使用 Gemini 3 系列的長窗口能力，並透過 **Context Caching**（伺服器端內容快取，TTL 計費）大幅降低長遊玩的成本。

### OpenAI 相容（雲端或自架）
一個 Provider 走 **OpenAI Chat Completions API**，可同時指向：
*   **api.openai.com**（GPT-4o、o1、o3-mini 等）—— 內建模型清單與 context size，價格欄位刻意留空讓使用者自行填寫（OpenAI 費率會變）。
*   **聚合服務**如 OpenRouter、Together —— 同樣的協定，自行輸入模型 id 與費率。
*   **自架的 OpenAI 相容伺服器** —— vLLM、TGI、Ollama、llama.cpp 自帶的 OpenAI endpoint、LM Studio 等。任意輸入模型 id 都會以 `Custom: <id>` 形式列入並走同一條程式碼路徑。
    *   ⚠️ **若您的後端是 llama.cpp，建議改用下方專屬的 llama.cpp Provider。** 只有專屬 Provider 才會顯示 PP（prompt processing）tokens/sec、生成 tokens/sec、總耗時等進階速度指標，以及 Slot Save/Restore 持久化 KV cache —— 這些功能透過 OpenAI 相容 endpoint 都拿不到。

設定面板實際提供以下控件（以 [angular-ui-openai/src/index.ts](lib/hcs-llm-monorepo/packages/angular-ui-openai/src/index.ts) 為準）：
*   **Base URL / API Key / Model ID** —— 指向任何 OpenAI 相容 endpoint。Model ID 為自由輸入，若不在預設清單會以 `Custom: <id>` 列入。
*   **Preset Pricing** 下拉 —— 內建 GPT-4 / GPT-5 / o1 / o3 / o4 等模型的 input / cached / output（每 1M）三欄價格 preset，選擇後自動填入，也可手動覆寫。
*   **Sampling** —— Temperature、Max Tokens、Frequency Penalty、Presence Penalty。
*   **Tool Calling → Native Tool Calls** —— Auto / Yes / No 三態。Auto 預設為 Yes；若您的端點 / 模型 tool call 實作不完整可釘成 No，引擎會 fallback 到 JSON-mode tool emulation。
*   **Extended Config (OpenRouter / O1 / O3) → Use Chat Template Kwargs** —— 勾選後會把額外 kwargs 透傳給支援模板的伺服器（vLLM / OpenRouter 等）。打勾後會展開兩個子控件：
    *   **Enable Thinking** —— 對開放思考通道的模型啟用 reasoning 顯示。
    *   **Reasoning Effort** —— Low / Medium / High（僅在 Enable Thinking 勾選時出現）。

什麼情況選這個 Provider：想用**雲端品質但不走 Google**、想在 OpenRouter / Together 測試模型再決定、或您本地的 stack 本來就會講 OpenAI 方言（vLLM、Ollama），不想另外起一支 llama.cpp 服務時。

### llama.cpp（本地，自架）
適合想要**完全離線**運行自有 GGUF 模型的玩家（需搭配 [llama.cpp server](https://github.com/ggerganov/llama.cpp)）。這條路徑以模型原生品質換取隱私、零經常性成本以及可預測的延遲。主要優勢：

> [!TIP]
> **使用本地模型時，建議切換到「本地版」prompt profile。** 點擊輸入列上方的 **⚙ Config 按鈕**開啟 Dynamic Prompt Settings 對話框，在側欄頂端的 **Prompt Profile** 切換器選擇 **本地版（Local）**。本地版是針對小模型常見失敗模式特化的提示集，並非單純的精簡版：
> - **更壓縮的指令措辭**——把雲端版的長句重寫成短列表，降低小模型在長 prompt 下的指令遺漏率。
> - **NPC 主動性鐵則**——透過「動作 / 表情·眼神 / 台詞或內心獨白」三層推演避免 NPC 變成沉默的背景板。每位在場 NPC 與每個關鍵物件的覆蓋本身由結構化分析 schema(`npc_reactions[]` / `object_reactions[]`)上游強制保證。
> - **NPC 台詞原文強制**——禁止以「咒罵著…」「怒斥主角放人」等動作化轉述帶過 NPC 發聲，必須在正文以引號寫出實際台詞（僅在主角物理上聽不見時可豁免）。這是針對小模型偷懶傾向的硬性約束。
> - **`使用者角色` vs NPC 範圍鐵則**——反覆標註原子動作拆解、禁止邏輯補完等限制**只**適用於使用者角色；NPC 必須完整、自主地演出多步驟行為，避免小模型誤把限制套到 NPC 身上而壓抑反應。
> 
> 雲端版（預設）保留完整的 jailbreak 提示與較長的散文式說明，較適合 Gemini / OpenAI 相容雲端 endpoint，這些模型對長指令的吸收能力比較強，也更需要明確的越獄段落來解開內建安全對齊。

*   **零 API 成本、資料不出機器** — 整個劇情、知識庫與對話歷史皆留在本機。對於長時間、尺度較重的劇本特別友善，不受雲端審核或帳單困擾。
*   **Prefix KV Cache 重用** — 重複的前綴 token 會被重用（透過 `cache_prompt`），後續回合的首字元響應時間 (TTFT) 大幅下降。
*   **Slot Save/Restore（持久化 Prompt Cache）** — 引擎會在一次真正的生成「之後」才把 llama.cpp 的 slot 狀態快照到硬碟的 `.bin` 檔，確保存起來的 KV 跟下次恢復時要送的 token 序列完全一致。當你重啟伺服器或重新打開冒險之書時，系統會直接 **restore** 這份 KV，而不是重新跑完整個 PP（prefill），**完全跳過最耗時的 prompt processing**。檔名以冒險之書 ID 為 key（一本書一個檔），KB / system / model 變動時會自動覆蓋，不會留下孤兒檔。
    *   在 **Settings → llama.cpp Provider → 「Persist Slot to Disk」** 啟用。
    *   啟動 llama.cpp 時需加上 `--slot-save-path <dir>`，例如：
        ```bash
        ./llama-server -m <model.gguf> --slot-save-path ./kv_cache --host 0.0.0.0
        ```
    *   當 KB 被修改時，下一次送出前會先把 slot 清空（erase），讓生成從乾淨的 KV 重建；生成結束後再把新的 KV 存下來，覆蓋掉過時的 `.bin`。
*   **即時速度指標** — 每回合的 prompt/completion tokens-per-second 以及總耗時都會顯示在側邊欄，方便調整硬體與量化設定。
*   **思考/推理支援** — 對於提供 `reasoning_content` 通道的模型（如 Qwen3、GLM 4.5 等），會正確處理 `reasoning_budget` 與思考內容。
*   **結構化輸出** — JSON Schema 強制與 Gemini 行為一致，「Analysis → Generation」雙階段流程完整保留。

> [!NOTE]
> **快取機制與 Gemini 不同。** Gemini 的快取是把內容存在伺服器端（以 cache name 引用，請求時不必重送 KB）。llama.cpp 則是以 **prefix token 匹配** 來命中 KV cache，所以 KB 仍然會被放進 prompt，存下來的 `.bin` 只是避免重算那段前綴的 KV。引擎透過 `cacheBakesContent` capability flag 自動處理這個差異。

#### 推薦模型與參考組態

針對 TRPG 這類長上下文敘事遊玩，**dense 架構、≥30B** 在指令遵循與世界觀一致性上明顯優於同等級的 MoE —— 即使 MoE 有空間跑更高精度也是如此。實測下 `gemma-4-26b-a4b`（MoE）在 Strix Halo 128 GB 上以 **Q8** 全精度跑，效果仍落後 `gemma-4-31b-it` 在 **IQ3_M** 量化下的表現。所以 VRAM 該花在 dense 模型本身，不該花在 MoE 的更高量化。最低建議組合為：

*   **模型**：`gemma-4-31b-it`（dense, instruction-tuned）。
*   **變體**：請選用**反審查（uncensored）版本** —— Gemma 原版的安全對齊在尺度較重的劇情中過於積極，常會於場景中途拒絕或自我消音。社群合併版本如 [`mradermacher/gemma-4-31b-it-heretic-ara-i1-GGUF`](https://huggingface.co/mradermacher/gemma-4-31b-it-heretic-ara-i1-GGUF) 在保留 Gemma 敘事品質的同時移除了這類拒絕行為。

##### 參考啟動指令 —— RTX 4090 24 GB

下列組態以 IQ3_M 量化權重搭配 q8_0 KV cache 量化，可在 24 GB VRAM 內塞下 31B dense 模型 **+ 140 K context**：

```bash
llama-server \
  -m gemma-4-31b-it-heretic-ara.i1-IQ3_M.gguf \
  --flash-attn 1 \
  --temp 1 --top-k 64 --top-p 0.95 \
  -c 143360 \
  -ctk q8_0 -ctv q8_0 \
  --n-gpu-layers 99 \
  -np 1 \
  --slot-save-path cache
```

逐項說明：

| 參數 | 用途 |
| :--- | :--- |
| `-m gemma-4-31b-it-heretic-ara.i1-IQ3_M.gguf` | 對 24 GB 卡跑 31B dense 而言，IQ3_M 是甜蜜點 —— 夠小可以保留長 KV 空間，又位於 3 bpw 以上避免明顯的品質懸崖。 |
| `--flash-attn 1` | 啟用 FlashAttention；下方 q8_0 KV cache 必須搭配它才有效益。 |
| `--temp 1 --top-k 64 --top-p 0.95` | Gemma 官方推薦的 sampling 預設值；無特殊理由不要動。 |
| `-c 143360` | 140 K 上下文窗口，貼近 Gemma 4 的有效長窗口範圍，給 KB + 章節歷史在跨多幕戰役下保留充足空間，避免被截斷。 |
| `-ctk q8_0 -ctv q8_0` | 將 KV cache 量化為 8-bit，相對 fp16 大致省一半 VRAM 且品質損失可忽略 —— 這正是讓 140 K context 與模型權重共存於 24 GB 的關鍵。 |
| `--n-gpu-layers 99` | 全部層 offload 到 GPU（任何 ≥ 層數的值皆可）。 |
| `-np 1` | 單一 slot。引擎會把每本冒險之書釘在同一個 slot 上以維持 prefix cache 穩定；單人遊玩開更多 slot 只會白白切走 VRAM。 |
| `--slot-save-path cache` | 持久化 KV `.bin` 的存放目錄。前面提到的 **「Persist Slot to Disk」** 功能必須要有這個參數。 |

> [!TIP]
> **IQ3_M 是我們實際驗證過的最低量化等級。** IQ2 / IQ1 在 31 B dense 上未經測試 —— 此尺寸下繼續往下推量化已知會踩到品質懸崖。若 24 GB 顯得吃緊，請先降 `-c`（例如到 64 K）再考慮降量化；若仍撐不住 IQ3_M，建議改用**較小的 dense 模型**（如 12 B 跑 Q4–Q5），而非把 31 B 進一步壓縮。

兩種 Provider 皆可在 **Settings** 中設定並即時切換，每本冒險之書的上下文都會被保留。

---

## 編輯與自動化

引擎提供多種介入手段，讓您能完全掌控劇情走向：

### 1. 修正重發 (Edit & Resend)
如果 AI 的回應不滿意，您不需要重新輸入。只需點擊**訊息上方工具列**的 **"Edit & Resend"** (筆記圖示) 按鈕，即可修改您上一輪的指令或對話，讓 AI 重新生成。

### 2. 日誌與摘要編輯
AI 產生的 **Inventory (物品欄)**、**Quest Log (任務)**、**World (世界/技術)** 與 **Summary (摘要)** 皆可手動修改。
*   點擊對話氣泡中的鉛筆圖示，即可增刪道具或修改任務狀態。
*   這些修改會即時寫入記憶體，影響 AI 下一回合的判斷。

### 3. 自動世界更新 (Automatic World Update)
存檔不只記錄進度，還會**更新世界設定檔**：
*   **觸發方式**: 點擊輸入框旁的 **Save**（磁碟片圖示）按鈕 → 確認 dialog → 存檔直接執行,彈出 Auto-Update 視窗。存檔流程本身不在聊天留訊息;但若你在 Auto-Update 選 **套用到本幕**,套用後會在聊天留下一條存檔痕跡訊息(選 **套用並開新幕** 則不留)。
*   **運作機制**: **SaveAgent**（單次 LLM call）檢視本 ACT 自 `--- ACT START ---` 起的 logs 與摘要，整理出一份 **hunk manifest** —— 一串逐字的 KB 編輯（新增 / 取代 / 刪除），每條都錨定到目標檔案 + 標題。Settings 啟用任何進階存檔 agent 時,manifest 會先經過進階存檔階段(額外的 opt-in LLM 處理:drop / revise / 補完 hunk)再交給 Auto-Update;否則直接送進 Auto-Update 視窗。
*   **審核介面**: 跑完跳 **"Auto-Update"** 視窗，逐檔逐條 diff 預覽（如 `2.劇情綱要.md` / `6.勢力與世界.md` / `3.人物狀態.md`），可勾選要套用的 hunk。兩個套用動作:**套用到本幕**（寫進目前這本、留存檔痕跡、鎖住新回合直到開下一幕）或 **套用並開新幕**（預設;本幕不動,把更新套進新建的下一幕並開場）。

### 4. 知識庫檔案編輯 (KB File Editing)
除了對話與日誌外,您也可以直接編輯遊戲的底層知識庫(Markdown 檔案):
*   **進入方式**: 點擊側邊欄的 **"檢視檔案"**(資料夾圖示)按鈕。
*   **功能**: 開啟 **File Viewer** 視窗,左側列出所有載入的 Markdown 檔案,中央是 Monaco 編輯器。
*   **編輯**: 檔案隨時可編輯 — 在左側點選後直接打字即可。有未儲存編輯的檔案會在清單顯示標記,切換檔案時不會遺漏進行中的修改。
*   **儲存**: 點擊對話框右上角的 **Save Changes** 把編輯寫進 IndexedDB,引擎下一回合就讀得到;若有未儲存編輯時關閉對話框會跳確認。
*   **大綱導航**: 對話框底部提供當前檔案的 Markdown **Outline**(左下切換),點章節即可跳轉。
*   **跨檔搜尋取代**: 左側另有 **Search** 分頁,支援 regex / 大小寫 / 全字匹配等選項。

### 5. 內建 AI Agent(KB 編輯 + Q&A + UI 引導)

嵌在遊戲內的 LLM 驅動 Agent。可以幫你改 KB 檔、回答關於世界 / 機制 / 對話歷史的問題、引導你到還沒找到的 UI 功能。它用自己的 LLM Profile(與主遊戲分離),所以你可以指派一個小而便宜的模型負責編輯,主遊戲跑更重的模型敘事。

Agent 有 **兩個 surface**,共用同一套服務:

| Surface | 開啟方式 | 權限 |
| :--- | :--- | :--- |
| **Chat 側邊面板**(sidebar,**預設唯讀**) | 從 chat header 切換 | Q&A 與 UI 引導;寫入工具會在 executor 被擋下,除非同時開啟編輯 surface(File Viewer)——詳見下方「跨 surface 編輯」。 |
| **File Viewer 面板**(讀 + 寫) | 開啟 File Viewer(側邊欄 **檢視檔案**),從 dialog header 切換 agent panel | 可讀可寫。編輯先進 Monaco in-memory buffer;按 dialog header 的 **Save Changes** 才寫進 IndexedDB。 |

支援 Document Picture-in-Picture API 的瀏覽器(Chrome 116+),Chat 側邊面板會自動彈出成**獨立的 PiP 視窗**,在你繼續玩遊戲時保持浮動在所有對話框之上——見 [images/5.png](images/5.png)。不支援 PiP 的瀏覽器則退而使用 native body-portal popover,與 Material dialog 處於同一 top-layer。

Agent 引導你到特定 UI 時,可以輸出**可點擊的 UI 麵包屑**(例如「側邊欄 › Files 分頁 › Local File System」)——每一段都是獨立連結;點下去會自動捲到該位置、把沿路的容器(分頁、側拉、收合面板)一併打開,並在目標元素上脈動 spotlight,讓你一眼看見答案落在哪。

**跨 surface 編輯。** 當 File Viewer 開啟時,Chat 側邊面板(或它彈出的 PiP 視窗)會把讀寫都接到 File Viewer 的 unsaved buffer 上——你可以一邊在主畫面繼續玩,一邊請浮動的 Agent「把每個 NPC 個人檔壓到三行」,接著在 File Viewer 的 Monaco editor 看 diff,確認後再按那邊的 **Save Changes**。沒開 File Viewer 時,Chat 側邊面板維持唯讀。

可以把它當成**遊戲內建的 wiki + 編輯器**:有關世界、機制、存檔狀態、KB 結構的任何問題都可以問;在 File Viewer 開啟時可以請 Agent 直接改檔。Agent 的系統提示已涵蓋引擎的歸類規則、存檔 / Auto Update 流程、訊息工具列的取捨、KB↔chat 同步診斷,所以下列場景的回答會基於遊戲規則,而不是 generic LLM 猜測。

**常見場景**:

| 詢問 | 你會得到的回應 |
| :--- | :--- |
| 「主角撿到一把魔法劍要記哪?」 | 依 §4 routing 規則回答(主寫 `Inventory`,若有詳細規格 / lore 加 `Tech Equipment`)。 |
| 「我 save 完 Inventory 還是空的。」 | 調查實際 KB,反問上次 **Auto-Update** dialog 是否有忽略掉相關 hunk、或選了 **套用並開新幕**(更新進了新書、本書維持不動);若是漏勾就推薦重跑 **Save**;最後才提案直接改檔。 |
| 「兩回合前 NPC 沒提到 X,幫我處理。」 | 同時列三條方案:劇情推進(附建議 action-intent 台詞)、Edit text 補白(附以 NPC 個性 + 派系慣例 grounding 的具體插入內容)、Fork / Delete + 重玩。 |
| 「把 CHARACTER_STATUS 每個 NPC 壓到三行。」 | File Viewer agent 一次 batch `readSection` 所有 NPC heading,再 batch `replaceSection` 全部送回。 |

**Profile 與工具呼叫模式**:

*   兩個 surface 各自從主遊戲共用的 LLM Profile pool 挑(Settings → LLM Profile 清單)。可獨立切換 — 例如指派一個小而快的模型給 Agent 處理編輯工作,主遊戲跑更重的敘事模型。
*   **Agent 角色已驗證的模型**(以下兩款 end-to-end 過完 smoke-test 題庫:檔案歸類問題、KB↔chat 同步診斷、修舊回合三路選項、in-character vs Edit text 補白建議、未記錄 UI 的 fail-safe):
    *   `gemma-4-31b-it`(dense,IQ3_M+) — 與主遊戲推薦同款;Agent 角色同樣勝任。
    *   `gemma-4-26b-a4b`(MoE,Q8) — **僅限 Agent 角色使用。** 在結構化、有工具呼叫的 file-agent 任務上能達到與 dense 相當的品質;MoE 的指令遵循差距在這類任務上明顯縮小。**主遊戲不要用 MoE** — 長 context 敘事連貫性與世界觀一致性仍輸 dense,詳見 [llama.cpp 推薦模型段](#推薦模型與參考組態)。建議搭配:主遊戲 dense + Agent MoE。
*   **Tool Call Mode**: **Auto** / **Native**(服務商原生 function calling)/ **JSON**(以 Schema 約束文字輸出)。Auto 會在每個 Profile 第一次跑時偵測 native 支援情況並 cache。

**Console / 操作**:

*   執行紀錄會顯示使用者輸入、模型回覆(Markdown 渲染)、思考過程、Tool 呼叫、Tool 結果 — 每一段可獨立摺疊。
*   即時顯示目前用量佔 Context Window 的比例。
*   以 Enter 或送出按鈕送出;運行中按停止按鈕中斷;清空按鈕重置對話。

### 6. 提示詞 Profile、本地 Patch 與同步

引擎自己的提示詞(system prompt、各 intent 注入、存檔 agent 提示)可由使用者自訂,與 KB 分開 —— 在輸入列上方的 **⚙ Config 按鈕**(Dynamic Prompt Settings 對話框)管理。

*   **Profile**: 內建 **雲端 (cloud，預設)** 與 **本地 (local，小模型特化)** 兩種；可 **clone** 成具名的使用者 profile 後自由改寫其提示詞，內建 profile 的 base 文字為唯讀。
*   **本地 Patch (hunk overlay)**: 不想 clone 時，可在任一 profile 的 base 提示詞上疊 **本地 patch** —— 圈選要替換的目標片段並填入替換內容，執行時 compose 在 base 之上。Patch 在內建 profile 上也能用（免 clone）。若 base 文字漂移到 patch 配對不上，該 patch 會被標記並**擋住送出**，直到修正或移除。
*   **同步 (三條都會帶 patch)**:
    *   **雲端** (上傳 / 下載): 跨裝置完全鏡像每個 profile 的提示詞 + patch；下載會把本機覆寫成雲端的樣子。
    *   **磁碟** (推送 / 拉取，透過 File System Access 資料夾): 以目前作用中的 profile 為單位的快照。內建 profile 只同步 patch（base 提示詞是出廠資產），所以內建 profile 推送時至少要有一個 patch。
    *   **JSON 匯出 / 匯入**: 單一 profile 進出檔案，含 patch。

---

## 開發

### 技術堆疊
*   **Frontend**: Angular 21 (Standalone, Signals)
*   **Styling**: SCSS, Angular Material 3
*   **State**: RxJS, Angular Signals
*   **SDK**: Google GenAI SDK (`@google/genai`)
*   **可選桌面外殼**: Tauri 2 (Rust) — 僅在打包成桌面 native binary 時用到

### 環境建置

```bash
# 0. 複製專案與子模組
# 本專案包含子模組。複製時請務必加上 --recursive 參數：
# git clone --recursive <repository-url>
# 或者如果您已經複製了專案：
git submodule update --init --recursive

# 1. 安裝依賴
npm install

# 2. 啟動 Web 開發模式 (Hot Reload)
npm run start

# 3. 啟動桌面應用開發模式（Tauri）
npm run desktop
```

> [!NOTE]
> **系統 Prompt 是 generated 檔案。** Source of truth 為 [prompts/source/](prompts/source/)（base + layer slots）。`public/assets/system_files/{zh-tw,en}/...` 底下的 runtime 檔案是 gitignored build artifact —— 由 `npm run prompts:build` 產生；`npm start` 由 `tools/dev.ts` 在同一個 process 內跑 prompts watcher 與 `ng serve`，編輯 `prompts/source/` 會自動 rebuild。`npm run build` / `npm test` / `npm run watch` 透過 `prebuild` / `pretest` / `prewatch` hook 自動串 `prompts:build`。**請編輯 `prompts/source/`，勿動 generated 檔（gitignored，下次 build 會被覆寫）。** CI 用 `npm run prompts:check` 把關 source 與 manifest 是否一致。

### 配置說明
首次啟動需在 Settings 面板配置：
*   **API Key**: Google Gemini API Key.
*   **Model ID**: 支援 `gemini-3-pro-preview`, `gemini-3-flash-preview` 等模型。
*   **Exchange Rate**: 用於即時成本估算的匯率。
*   **故事語言**: AI 寫故事使用的語言（繁體中文、英文，或自己填）；還沒有故事時跟著介面語言。

> [!TIP]
> **成本優化建議**：使用 Gemini 模型時，強烈建議在 `Settings` -> `Gemini Provider` 中啟用 **Explicit Context Caching** (顯式上下文快取)，以大幅降低長窗口遊玩的 Token 費用。
>
> **重要提醒**：結束遊玩時，請務必點擊側邊欄的 **"Clear Current Cache"** (清除快取/掃把圖示) 按鈕，以停止快取租賃計費！

### Dev Bridge（從 MCP client 驅動 app）—— 僅開發用

調整 prompt / engine 時，可以從瀏覽器外部驅動一個執行中的 dev build。App 內建一個受 `isDevMode()` 限制的 **Debug Bridge**（Settings → Debug Bridge），透過 WebSocket 連到一支小型 relay server（[text-rpg-test-bridge](https://github.com/hsinyu-chen/text-rpg-test-bridge)）。該 relay 對外是一個原生 **MCP-over-HTTP** server，所以任何 MCP client（例如 Claude Code）都能送出回合、檢視 chat / KB 狀態、fork 冒險之書、刪除並重試一組對話，或驅動 app 內的 file-agent —— 不必再手動複製貼上 LLM 輸出。

這只是開發 / 測試用的便利設施：受 `isDevMode()` 限制、production build 不含此功能，需要 relay 執行中且 Debug Bridge 開啟，且 relay 沒有 auth token 就拒絕啟動。並非面向使用者的功能。

---

## 部署指南

本專案支援三種主要的部署方式：

### 1. Web 靜態部署 (Static Web App)
適用於 Nginx, Apache 或靜態託管服務 (Vercel, GitHub Pages)。

```bash
# 建立建置檔
npm run build
```
*   **輸出位置**: `dist/text-rpg/browser`
*   **部署**: 將該目錄下的所有檔案上傳至您的 Web 伺服器根目錄。
*   **注意**: 需配置伺服器 Rewrite 規則以支援 Angular 路由 (指向 index.html)。

### 2. Docker 部署
適用於 NAS (Synology), Linux Server 或雲端容器服務。

```bash
# 建置 Docker Image
docker build -t text-rpg .

# 啟動 Container (Mapping Port 8080 -> 80)
docker run -d -p 8080:80 --name text-rpg-instance text-rpg
```
*   內建 Nginx 設定已優化 Angular 路由支援。

### 3. Tauri 桌面打包（可選）
同一份 Web app 也可以透過 Tauri 打包成 Windows / macOS / Linux 的 native binary，適合偏好獨立桌面執行檔、不想開瀏覽器分頁的使用者。

```bash
# 建置安裝檔
npm run build:desktop
```
*   **Windows**: `src-tauri/target/release/bundle/msi/`
*   **macOS**: `src-tauri/target/release/bundle/dmg/`
*   **Linux**: `src-tauri/target/release/bundle/deb/`

### GCP 配置 (OAuth)

> **不建議使用此選項，除非你真的不想架 S3。** Google OAuth 的設定流程繁瑣（需要 GCP 專案、OAuth consent screen、發布審核等），而且 Drive App Data API **明顯比自架 S3 endpoint 慢** —— 每次 list/read/write 都要走 Google 的 auth + quota stack，相較於指到 LAN 上的 MinIO 同步起來會頓頓的。S3-compatible backend（SeaweedFS / MinIO / R2）通常一個 docker-compose 就能跑起來，維護成本低、速度也快得多。建議只有在完全不想自架任何儲存服務時才走這條路。

若要啟用 Google Drive 同步，您需要配置自己的 GCP OAuth 憑證：

1.  **建立 GCP 專案**：前往 [Google Cloud Console](https://console.cloud.google.com/)。
2.  **配置 OAuth 同意畫面**：設定 OAuth 同意畫面。
3.  **建立 OAuth 2.0 用戶端 ID** — 視你跑的版本：
    *   **Web 版**：建立 **「網頁應用程式」** 類型 client ID，並把你部署的 origin（例如 `http://localhost:4200`）加入 *Authorized JavaScript origins*（App 內走的是 GIS popup flow，認 origin 不認 redirect URI，所以「Authorized redirect URIs」可以留空）。
    *   **Tauri 桌面版**：建立 **Desktop app** 類型 client ID。**Tauri PKCE flow 不能用網頁應用程式類型** — 必須用 Desktop 類型搭配 client secret 才能 token exchange。
4.  **提供憑證**：
    *   **Web** — 擇一即可：
        *   *烘進 build*（不想用 runtime UI 的自架者）：在 `src/environments/environment.ts` 與 `environment.development.ts` 填入 `gcpOauthAppId`。
        *   *執行時貼入*（不需重新 build）：`gcpOauthAppId` 留空，到 **Settings → Sync → Google Drive** 貼 Client ID。只有 environment 留空時才出現輸入欄位。不會建立的話可以問你的 AI 朋友：「how to create a Google OAuth Web-application client id with the `drive.appdata` scope」。
    *   **Tauri** — env-only（必須 rebuild）：本專案沒有提供官方桌面版 release，使用者一律從 source build，因此憑證必須在 build 前烘進去 — 在 environment 檔填好 `gcpOauthAppId_Tauri` 與 `gcpOauthClientSecret_Tauri` 後再執行 `npm run build:desktop`。

### 語系切換

TextRPG 將語言拆成**兩個設定**，有了故事之後互不影響：

#### 1. 介面語言（UI Chrome）
*   **位置**：Settings → Game Settings → Interface Language
*   **可選值**：`Follow system`（預設）／`繁體中文`／`English`
*   **真實來源**：`AppConfigStore.interfaceLanguage`，KV key 為 `app_interface_language`
*   **`'system'` 解析**：在讀取時走 `UI_LOCALES` 註冊表的 `matchPrefixes` 比對 `navigator.language`，所以 OS locale 改變不需要重寫設定值就會跟著生效
*   **影響範圍**：對話框標題、按鈕、意圖標籤、placeholder、snackbar、Settings 對話框本身 —— 所有透過 `I18nService` / `TranslatePipe` 即時渲染的文字

#### 2. 故事（輸出）語言（LLM 綁定）
*   **位置**：Settings → Game Settings → Story Language
*   **預設**：還沒有故事時跟著介面語言，有了第一個故事就固定下來
*   **可選值**：自由字串 —— 可從預設清單選（`Traditional Chinese`、`English`），或自填任意字串（如 `Klingon`）；LLM 會被告知用該字串對應的語言寫故事
*   **影響範圍**：
    *   AI 生成的故事內容語言
    *   `summary`、`inventory_log`、`quest_log`、`world_log` 等結構化輸出
    *   系統文件名稱（如 `2.Story_Outline.md` vs `2.劇情綱要.md`）
    *   包在使用者輸入外面的 `<intent>` XML marker（`<Action>` vs `<行動意圖>`）
    *   分析軌跡的 markdown 標籤（會跟訊息一起存進 chat history）
    *   AI 世界生成器：Quick Preset、身份清單、空白世界模板資料夾（`blank_world_zh` / `blank_world_en`）以及世界生成 Prompt 模板（`create_world_prompt_zh.md` / `create_world_prompt_en.md`）

#### 3. 混合語言組合
有了故事之後，這兩個設定是**故意解耦**的，所以中文母語的使用者想練英文時可以設定 `Interface Language = 繁體中文` + `Story Language = English`（或反過來）而不會打架。

> [!WARNING]
> 不過劇情中途切換 **Story Language** 仍有風險：歷史訊息保留原語言、角色名/地名可能在切換點前後不一致，劇本檔本身也只有一種語言版本。建議在開新遊戲前就先決定好故事語言；介面語言可以隨時切。

#### 4. 切換注意事項
*   **現有遊戲**：切換 Story Language 後，新 AI 回應會使用新語言，但歷史訊息保持原語言
*   **劇本相容性**：確保選擇的劇本有對應 Story Language 版本（參見下方本地化指南）
*   **自訂 Story Language**：填一個 UI 字典沒有的字串（例如 `Klingon`）只會影響 LLM 寫作；UI 仍依 Interface Language 渲染

---

## 本地化指南

TextRPG 用**兩層**系統，各自由上述兩個設定驅動：

*   **Engine 層 — `AppLocale`**（[src/app/core/constants/locales/locale.interface.ts](src/app/core/constants/locales/locale.interface.ts)，由 `outputLanguage` 驅動）：放 LLM-bound 的 prompt 片段、JSON Schema 描述、檔名對應，以及任何會被寫進 chat 內容（必須跟存檔語言對齊）的字串。透過 `getLocale(outputLanguage)` 查找，由 services / engines 消費。
*   **UI 層 — `I18nService` + dotted-key 字典**（[src/app/core/i18n/](src/app/core/i18n/)，由 `interfaceLanguage` 驅動）：放對話框標題、按鈕、錯誤訊息 —— 所有即時渲染給 user 的文字。透過 `translate` pipe / directive 或 `i18n.translate('ui.X')` 消費。

### 已內建支援的語言

| 層 | 語言 | 註冊位置 |
| :--- | :--- | :--- |
| Engine（`AppLocale`） | 繁體中文（`zh-TW`，亦為 `default` fallback）、英文（`en-US`） | [src/app/core/constants/locales/index.ts](src/app/core/constants/locales/index.ts) — `LOCALES` map |
| UI（`I18nService`） | 繁體中文（`zh-TW`）、英文（`en`） | [src/app/core/i18n/ui-locales.ts](src/app/core/i18n/ui-locales.ts) — `UI_LOCALES` 陣列 |

Engine 層解析（[src/app/core/constants/locales/index.ts](src/app/core/constants/locales/index.ts)）：
*   `getLocale(lang)` — 回傳對應 `AppLocale`，找不到時依 `id` 比對，再不行則回 `'default'`。
*   `getLangFolder(lang)` — 回傳該 locale 的 `folder` 欄位，用來解析 `public/assets/system_files/<folder>/` 下分桶素材。
*   `getLanguagesList()` — 餵給 Settings 的 **Story Language** 下拉。

UI 層解析：`I18nService.currentLang()` 讀取 `AppConfigStore.interfaceLanguage()`，遇 `'system'` 就走註冊表 `matchPrefixes` 解析，再以 dotted key 走訪當前字典。新增 UI 語言只要在 `UI_LOCALES` 加一筆 + 寫一份字典檔；resolver 與 `AppConfigStore` 型別都不用動。

### 各層涵蓋範圍（自動本地化）

**Engine 層（`AppLocale`，隨 Story Language 切換）：**

| 介面 | `AppLocale` 上對應欄位 |
| :--- | :--- |
| AI 回應 JSON Schema 的描述 | `responseSchema` |
| 系統提示詞前綴的成人內容聲明 | `adultDeclaration` |
| 寫入歷史紀錄的章節標題 | `actHeader` |
| 角色檔（`BASIC_SETTINGS` → `1.Base_Settings.md` / `1.基礎設定.md` 等）對應的實際檔名 | `coreFilenames` |
| 強制模型以目標語言輸出的語言規則注入 | `promptHoles.LANGUAGE_RULE` |
| Markdown 區段標題（`START_SCENE`、`INPUT_FORMAT`） | `sectionHeaders` |
| 分析軌跡的 markdown 標籤（會被存進 chat-message analysis 文字內） | `analysisTrace` |
| 包覆使用者輸入的 `<intent>` XML marker，以及載入舊存檔時做反向對應 | `intentTags` |
| Engine 寫成 chat 內容、或回送給 LLM 的字串（如 `INTRO_TEXT`、`LOCAL_INIT_ANALYSIS`、regenerate-save prompt 等） | `engineStrings` |

**UI 層（`I18nService` dotted-key namespace，隨 Interface Language 切換）：**

| Namespace | 涵蓋 |
| :--- | :--- |
| `ui.*` | 聊天區按鈕、snackbar、alignment 九宮格、批次搜尋取代、regenerate-save 對話、Calibrate 模式、Profile 管理、同步狀態文字、Turn-update 面板 |
| `intent.labels.*` / `intent.descriptions.*` | 意圖選單標籤（`Action` / `行動`）與 tooltip |
| `placeholder.*` | 各意圖對應的輸入 placeholder（`<textarea>` 內顯示文字） |
| `settings.*` | Settings 對話框的欄位 label 與 hint（`Interface Language`、`Story Language`、`Follow system` 等） |
| `dialog.*` | 共用對話框 —— confirm / prompt / Payload 預覽 / Auto-update / Advanced Sync / Sync-to-disk / Agent Console |
| `sidebar.*` | 側邊欄外殼 + 書本清單、檔案檢視器、成本預估、Create-Scene 精靈、New-Game 對話框、控制列、本地檔案同步 |
| `app.*` | App shell —— Setup-Required / Resuming-Session 阻擋層、KB 同步 loading 訊息、PWA 更新與雲端較新版 snackbar |
| `screensaver.*` | 閒置螢幕保護的 aria-label 與啟動提示文字 |

過大不適合放在字串內的系統提示詞素材，則放於 `public/assets/system_files/<folder>/`，透過 `getLangFolder()` 載入。

### 仍需手動翻譯的部分

#### 1. 劇本內容 (Scenario Content)
劇本 `.md` 檔不屬於 locale 物件 —— 每個劇本各自帶語言版本，並在 [public/assets/system_files/scenario/scenarios.json](public/assets/system_files/scenario/scenarios.json) 註冊；其中的 `lang` 欄位（`zh-TW`、`en-US`...）正是 New Game 對話框用來篩選顯示的依據。

要為現有劇本新增語言版本：
1.  將劇本資料夾（如 `public/assets/system_files/scenario/demo_world/`）複製到同層的新資料夾。
2.  翻譯其中的 `.md` 檔，且檔名必須對應到某個現有 locale 的 `coreFilenames` —— 例如 `en-US` 應使用 `1.Base_Settings.md`、`2.Story_Outline.md`、`3.Character_Status.md`、`4.Assets.md`、`5.Tech_Equipment.md`、`6.Factions_and_World.md`、`7.Magic.md`、`8.Plans.md`、`9.Inventory.md`。
3.  在 `scenarios.json` 加入一筆新項目，包含唯一的 `id`、對應的 `lang`、`baseDir`，以及把每個角色檔（`BASIC_SETTINGS`、...）映射到實際檔名的 `files` 區塊。
4.  保留 `Character_Status.md` 內的 `<!uc_*>` placeholder tag —— New Game 對話框會解析它們以預填主角表單（見 [new-game-dialog.component.ts](src/app/features/sidebar/components/new-game-dialog/new-game-dialog.component.ts) 的 `loadDefaultValues`）。

#### 2. AI 世界生成器素材
Generate 分頁會吃以下三種**獨立於 locale 物件**的語言分桶素材：
*   **空白世界模板**：`public/assets/system_files/scenario/blank_world_zh/` 與 `blank_world_en/` —— 各自包含 9 個帶 `{{PROTAGONIST_*}}` 佔位符的 `.md` 起始檔。
*   **世界生成 Prompt**：`public/assets/system_files/create_world_prompt_zh.md` 與 `create_world_prompt_en.md` —— Agent 的 system prompt，含 `{{GENRE}}`、`{{TONE}}`、`{{SETTING}}`、`{{PROTAGONIST_*}}`、`{{NPC_PREFERENCES}}`、`{{SPECIAL_REQUESTS}}` 等替換點。
*   **Quick Preset 與 Identity 選項**：[src/app/core/constants/world-preset.ts](src/app/core/constants/world-preset.ts) 中的 `WORLD_PRESETS.zh` / `WORLD_PRESETS.en` 陣列。

目前生成器以 `isZhLang()` 二分（zh-TW vs 其他全部 fallback 到 `en`），新增第三語言時要稍微改一下 [new-game-dialog.component.ts](src/app/features/sidebar/components/new-game-dialog/new-game-dialog.component.ts) —— 將 `submitCreateWorld()` 內的 `isZh` 三元判斷與 `langPresets()` dispatch 改為 locale id 多分支。

### 添加新語言（以日文為例）

新增語言通常需要動**兩層** —— Engine 層的 `AppLocale`（LLM 對接側）跟 UI 層的字典（介面渲染側）。

**Engine 層（`AppLocale`）：**
1.  **建立 locale 檔**：新增 `src/app/core/constants/locales/ja.ts`，匯出實作 `AppLocale` 全部欄位（見上方 engine 層表）的 `JA_JP_LOCALE`，挑一個穩定的 `id`（如 `ja-JP`）與 `folder`（如 `ja`）。
2.  **註冊**：在 [src/app/core/constants/locales/index.ts](src/app/core/constants/locales/index.ts) 的 `LOCALES` map 中加入該 locale，使用一個易讀的 key（例如 `'Japanese'`）。新增後即會透過 `getLanguagesList()` 自動出現在 Settings → Story Language 下拉中。
3.  **提供系統提示詞素材**：在 `public/assets/system_files/<folder>/` 建立對應目錄，仿照 `en/`、`zh-tw/`。
4.  **提供劇本內容**：至少翻一個現有劇本（見上面〈劇本內容〉），或改用 AI 世界生成器 —— 若選後者請順便做下面第 5 步。
5.  **（選用）擴充 AI 世界生成器**：在 `world-preset.ts` 加上 `WORLD_PRESETS.ja`，提供 `blank_world_ja/` 與 `create_world_prompt_ja.md`，並把 `new-game-dialog.component.ts` 中的 `isZhLang()` 二分改為以 locale id 區分的多分支。

**UI 層（`I18nService`）：**
6.  **寫字典**：新增 `src/app/core/i18n/dictionaries/ja.ts`，匯出與既有 `zh-tw.ts` / `en.ts` 同樣 namespace（`ui.*` / `intent.*` / `placeholder.*` / `settings.*` / `dialog.*` / `sidebar.*` / `app.*` / `screensaver.*`）結構的 `TranslationDict`。漏譯的 key 會在 UI 上 fallback 為原始 dotted key（例如 `ui.START_GAME`），所以部分翻譯是**可見**的失敗，不會靜默。
7.  **註冊**：在 [src/app/core/i18n/ui-locales.ts](src/app/core/i18n/ui-locales.ts) 的 `UI_LOCALES` 加一筆：
    ```ts
    { id: 'ja', label: '日本語', matchPrefixes: ['ja'], dictionary: ja },
    ```
    新 id 自動成為 `interfaceLanguage` 的合法值、Settings 下拉自動有對應選項，`'system'` 解析也會把 `navigator.language` 開頭為 `ja` 的使用者帶到日文。Resolver 程式一行不動。

---

## 建立新遊戲與匯出模版

本引擎內建「劇本模版生成」功能，您不需要手動建立檔案：

1.  點擊左側邊欄的 **"Session"** 標籤頁。
2.  點擊 **"New Game"** 按鈕。
3.  選擇劇本（Scenario）並填寫主角設定（或使用預設值）。
4.  點擊 **"Start Game"**，引擎會自動在記憶體中生成所有所需的 Markdown 檔案。
5.  **匯出模版**: 新書載入後，切到側邊欄 **Files** 分頁，捲到檔案列表下方的 **Local File System** 區塊，點擊 **資料夾圖示** 選擇一個空資料夾，接著點擊 **"Sync"**。
6.  系統會將所有自動生成的設定檔寫入您的資料夾，您隨後即可使用 VS Code 進行編輯。

### AI 世界生成器（Generate 分頁）

New Game 對話框的 **Generate** 分頁可讓您不依賴預設劇本，透過 AI Agent 從零建構一個全新的世界：

1.  點擊 **New Game** → 切換至 **Generate** 分頁。
2.  可選擇 **Quick Preset**（如劍與魔法、武俠江湖、賽博龐克等）— 它會自動填入類型／基調／世界設定，並為主角帶入一個預設 **Identity / Role（身份）**，連同其背景、陣營、興趣、外貌、NPC 提示與特殊要求一併套用。Preset 清單、身份與預填文字會跟隨目前 Output Language 自動切換（`WORLD_PRESETS.zh` / `WORLD_PRESETS.en`）。
3.  填寫 **Genre（類型）**、**Tone（基調）** 與 **World Setting（世界設定）**。
4.  填寫主角資訊：
    *   **Name（姓名）**、**Gender（性別，可留空）**、**Age（年齡，可留空）**。
    *   **Identity / Role（身份）** — 從 preset 清單中挑選，或點選 **✏ Custom...** 自行輸入。從下拉切換身份時，會重新套用該 preset 的背景、陣營、興趣、外貌、NPC 提示與特殊要求。
    *   **Alignment（陣營）** — 從九宮格中挑選。
    *   **Background（背景）**、**Interests / Hobbies（興趣）**、**Appearance（外貌）**。
5.  選填欄位：
    *   **NPC Preferences** — 描述您希望出現的 2–3 位核心配角（如可發展戀情的夥伴、宿敵、神秘導師等）。
    *   **Special Requests** — 額外的主題或限制（如「不要金手指」、「加入戀愛支線」等）。
6.  選擇 **AI Profile for Generation** — 由哪個 LLM Profile（服務商／模型／System Prompt）驅動世界生成 Agent；預設為您目前的 active profile。
7.  點擊 **Generate World** 啟動 Agent。引擎會載入空白世界模板（`assets/system_files/scenario/blank_world_zh` 或 `blank_world_en`），把主角資料代入 `3.人物狀態.md` / `3.Character_Status.md`，並在 **Create World** 模式下開啟 File Viewer，讓 Agent 補完其餘 8 個世界檔案。內建的完成度驗證器會拒絕仍含有 `（種族）`、`（起始位置）`、`(Race)`、`To be filled in by the world generator` 等佔位符的提交，並要求 Agent 重試直到所有欄位填滿。
8.  審閱並調整生成內容後，點擊 File Viewer 底部的 **Start Game** 開始遊戲。

---

## 提示詞調教指南

為了確保模型運作順暢，請遵循以下標準作業程序：

### 1. 塗抹聖油
在 System Prompt 中必須添加大量的 "Do not" 與 "Must follow" 指令。無須探究其中哪一句真正發揮效用，為了保險起見，應將其視為聖油全部塗抹，以確保邏輯迴路的純淨。

### 2. 安撫機魂
當遭遇模型降智時，禁止嘗試查詢不存在的 Log。正確的處置方式為立即關閉 Session 重啟，或轉換為更溫柔的語氣重新提問。這是安撫機魂情緒的必要儀式，而非迷信。

### 3. 異端審判
一旦偵測到模型產生幻覺，應視同亞空間惡魔入侵。操作者須立即按下 Stop 終止程序，並透過劇烈調整 Temperature 參數，試圖重建蓋勒力場以抵禦污染。

### 4. 遵循 STC
網路上流傳的「超級 Prompt」即為神聖的 STC 碎片。操作者應直接複製並執行，無須理解背後原理。任何對原始文本的微小改動，皆將被視為對標準建造模板的褻瀆。

---

### 祝福

在此以二進制的聖歌為你的開發之路祈福：

`01010000 01110010 01100001 01101001 01110011 01100101`

**願歐姆彌賽亞今日賜予你低延遲的響應，願你的 Context Window 永遠純淨，願所有的 Token 都免於亞空間的腐蝕。**

---

## 授權協議

Copyright (C) 2026 hsinyu.chen

本專案是自由軟體，採用 **GNU Affero General Public License** 第 3 版，或你選擇的任何更新版本（`AGPL-3.0-or-later`）。你可以照它的條款再發布或修改，本專案不提供任何擔保。全文在 [LICENSE](LICENSE)。

內附的芫荽（Iansui）字型採用 [SIL Open Font License 1.1](src/fonts/Iansui-OFL.txt)。

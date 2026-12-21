# AI 產出審查工作台（公開部署版）

審查 AI 產出內容的邏輯、事實、嚴謹性：絕對詞與確定性措辭檢查、法條引用比對（民法／刑法／勞動／人身安全等 39 條常用法條＋法規索引）、官方來源即時查證、must-fix／nice-to-have 分級、評分錨點（核心錯誤架構可救 40–49 分 blocked）、可複製貼回原 AI 的修改指令。

**不用任何 AI 金鑰。** 查證使用公開搜尋（Bing，備援 DuckDuckGo Lite，無金鑰）找官方來源（.gov.tw／.edu.tw 等），法條連結直達法務部全國法規資料庫 https://law.moj.gov.tw/ 。搜尋失敗或未找到官方來源時，一律標「未查證」，不假裝已驗證。

## 本機執行

需求 Node.js 18 以上（用到內建 fetch）。

```bash
cd review-workbench-deploy
npm start
# 開 http://localhost:3000
```

無第三方套件，`npm install` 不需要下載任何東西（Render 流程仍可跑）。

## API

- `GET /api/health` 健康檢查
- `GET /api/laws?q=加班費` 法條庫與法規索引搜尋
- `POST /api/review` 審查

```bash
curl -X POST http://localhost:3000/api/review \
  -H 'Content-Type: application/json' \
  -d '{"content":"在台灣簽約後七天內都可以無條件解約。","preset":"legal","factCheck":true}'
```

`preset`：`general`／`teaching`／`legal`／`itinerary`／`medical`／`finance`。回傳 `status`（ready／pending／blocked／insufficient_evidence）、`score`、`coverage`、`confidence`、`mustFix`、`niceToHave`、`citations`、`verification`、`revisionInstruction`。

## 部署到 Render（免費）

1. 把本資料夾推上 GitHub（見下方 GitHub 步驟）。
2. 到 https://render.com 註冊（可用 GitHub 登入，不用信用卡）。
3. Dashboard → **New +** → **Web Service** → 連結你的 GitHub repo。
4. 設定：
   - Environment：`Node`
   - Build Command：`npm install`
   - Start Command：`npm start`
   - Instance Type：`Free`
   - Health Check Path：`/api/health`（repo 內的 `render.yaml` 已寫好，也可用 Blueprint 一鍵建立）
5. 按 **Create Web Service**，等部署完成，Render 會給公開網址 `https://<服務名>.onrender.com`。
6. 之後每次 push 到 GitHub，Render 會自動重新部署。

注意：Render 免費版閒置 15 分鐘會休眠，下一個請求約等 1 分鐘喚醒；免費時數每月 750 小時。

## 推上 GitHub

```bash
cd review-workbench-deploy
git init
git add .
git commit -m "AI review workbench deploy version"
git branch -M main
git remote add origin https://github.com/<你的帳號>/<repo名>.git
git push -u origin main
```

先在 GitHub 網站建一個空 repo（不要勾 README），再跑上面指令。

## 檔案結構

```
review-workbench-deploy/
├── server.js          # Node 後端：審查規則、法條比對、官方查證、API
├── public/index.html  # 前端頁面
├── data/laws.json     # 法條庫 39 條＋法規索引＋常見誤寫陷阱
├── package.json
├── render.yaml        # Render Blueprint 設定
├── .gitignore
└── README.md
```

## 限制與免責

- 規則審查抓的是絕對詞、矛盾、已知法條陷阱與引用錯誤；事實真偽靠公開搜尋找官方來源，仍須人工核對原文是否真的支持主張。
- 法條摘要為白話重點，正式適用以全國法規資料庫原文與最新修法為準；`data/laws.json` 的 `updated` 為整理日期。
- 法律、醫療、財務內容僅供審查輔助，不構成專業意見，個案請諮詢專業人士或主管機關。

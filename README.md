# Reply

Apple 官網極簡風格 × GSAP ScrollTrigger 產品介紹頁，搭配 **Reply** 免動手語音私人重訓教練應用程式與 Vercel Serverless 多帳號隔離雲端後端。

- 產品官網首頁：https://reply-fit.vercel.app/
- 行動應用程式入口：https://reply-fit.vercel.app/app

## 檔案說明
- `index.html`：Reply 產品官網首頁（GSAP 3.12 + ScrollTrigger 動效、互動式語音私教舞台、Bento 功能體驗與方案定價）。
- `app.html`：Reply 獨立行動版健身應用程式（支援獨立帳號註冊／登入／修改密碼、登出快取清零、多帳號記憶隔離與懸浮語音光球）。
- `api/tts.js`：免費 Edge-TTS 自然神經人聲合成端點（`GET` / `POST /api/tts`，免 API Key）。
- `api/coach/chat/stream.js`：SSE 即時串流私人教練對話端點（`POST /api/coach/chat/stream`，請求級無狀態隔離與關節保護降階）。
- `api/gateway.js`：獨立帳密驗證（`/api/auth/*`）、個人初始同步（`/api/user/bootstrap`）、管理員稽核（`/api/admin/*`）、系統層硬注入 MCP（`/mcp`）、語意路由（`/api/coach/route`）、語音辨識（`/api/stt`）與餐點辨識（`/api/vision/analyze-meal`）。
- `api/_lib/isolation.js`：PBKDF2 密碼雜湊、HS256 JWT / HttpOnly Cookie 驗證、多帳號分區狀態與確定性關節安全護欄核心。
- `api/_lib/gemini.js`：共用語音角色對照、可用模型探索與故障轉移輔助函式。
- `assets/onboarding/`：產品介紹與訓練情境高畫質攝影素材。
- `icon.svg`、`manifest.json`：Reply 品牌圖示與 PWA 設定。
- `vercel.json`：Vercel 靜態資源與 `/api/*`、`/mcp` Serverless Functions 路由設定。
- `.env.example`：環境變數範本（實際金鑰請設定於 Vercel 後台，切勿提交進 Git）。

# Hold On Coach

Apple 官網極簡風格 × GSAP ScrollTrigger 產品介紹頁，搭配 Hold On Coach 行動健身應用與 Vercel Serverless 雲端後端。

## 檔案說明
- `index.html`：Hold On Coach 產品官網首頁（GSAP 3.12 + ScrollTrigger 動效、互動式語音私教舞台、Bento 功能體驗與方案定價）。
- `app.html`：Hold On Coach 獨立行動版健身應用程式（由官網首頁 CTA 直接啟動）。
- `api/tts.js`：免費 Edge-TTS 自然神經人聲合成端點（`GET` / `POST /api/tts`，免 API Key）。
- `api/coach/chat/stream.js`：SSE 即時串流 AI 私人教練對話端點（`POST /api/coach/chat/stream`）。
- `api/gateway.js`：語意意圖路由（`/api/coach/route`）、多語語音辨識（`/api/stt`）、餐點拍照營養辨識（`/api/vision/analyze-meal`）、健康檢查（`/api/health`）與前端同步端點。
- `api/_lib/gemini.js`：共用語音角色對照與 Gemini API 呼叫輔助函式。
- `assets/onboarding/`：產品介紹與訓練情境高畫質攝影素材。
- `icon.svg`、`manifest.json`：品牌圖示與 PWA 設定。
- `vercel.json`：Vercel 靜態資源與 `/api/*` Serverless Functions 路由設定。
- `.env.example`：環境變數範本（實際金鑰請設定於 Vercel 後台，切勿提交進 Git）。

## 設定 Google AI Studio API Key（零外洩部署）
1. 前往 [Google AI Studio API Keys](https://aistudio.google.com/apikey) 登入 Google 帳號並點選 **Create API key**。
2. 進入 Vercel 專案後台 → **Settings → Environment Variables**，新增：
   - Name：`GEMINI_API_KEY`
   - Value：貼上你剛複製的 Key
3. 儲存後於 **Deployments** 頁面點擊最新一筆部署旁的 **Redeploy**，即可啟用雲端語音辨識、即時對話與拍照算熱量。

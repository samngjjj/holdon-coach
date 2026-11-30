import {
  buildCoachSystemPrompt,
  callGeminiGenerate,
  discoverFlashModels,
  extractJsonObject,
  formatGeminiHistory,
  getActiveModel,
  getGeminiKey,
  intentToAgentRouting,
  normalizeLang,
  readJsonBody,
  readRawBody,
  resolvePersona,
  setCors,
} from './_lib/gemini.js';

function getPathname(req) {
  try {
    return new URL(req.url, 'http://localhost').pathname;
  } catch {
    return String(req.url || '').split('?')[0];
  }
}

const VALID_ACTION_TYPES = new Set([
  'COMPLETE_SET',
  'ADJUST_WEIGHT',
  'COMPLETE_AND_ADJUST',
  'ADD_SET',
  'REMOVE_SET',
  'SWAP_EXERCISE',
  'SKIP_REST',
  'SET_REST',
  'NONE',
]);

function normalizeWorkoutAction(raw, userMessage = '') {
  if (!raw || typeof raw !== 'object') {
    return { type: 'NONE' };
  }
  const rawType = String(raw.type || 'NONE').trim().toUpperCase();
  let type = VALID_ACTION_TYPES.has(rawType) ? rawType : 'NONE';
  if (type === 'NONE') {
    return { type: 'NONE' };
  }
  const toOptNum = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const hasExplicitCompletion = /(?:做完|搞掂|推完|蹲完|拉完|舉完|完成|done|finish|complete)/i.test(String(userMessage || ''));
  if ((type === 'COMPLETE_SET' || type === 'COMPLETE_AND_ADJUST') && !hasExplicitCompletion) {
    const hasLoad = toOptNum(raw.weightDelta) !== null || toOptNum(raw.targetWeight) !== null || toOptNum(raw.targetReps) !== null;
    if (type === 'COMPLETE_AND_ADJUST' && hasLoad) {
      type = 'ADJUST_WEIGHT';
    } else {
      return { type: 'NONE' };
    }
  }
  return {
    type,
    actualReps: toOptNum(raw.actualReps),
    actualWeight: toOptNum(raw.actualWeight),
    weightDelta: toOptNum(raw.weightDelta),
    targetWeight: toOptNum(raw.targetWeight),
    targetReps: toOptNum(raw.targetReps),
    restSeconds: toOptNum(raw.restSeconds),
    applyAllRemaining: Boolean(raw.applyAllRemaining),
    replacementQuery: raw.replacementQuery ? String(raw.replacementQuery).trim() : null,
  };
}

async function handleCoachRoute(req, res) {
  const tIn = Date.now();
  const data = await readJsonBody(req);
  const traceId = String(data.traceId || `tr_${Date.now().toString(36)}`);
  const msg = String(data.message || '').trim();
  if (!msg) {
    return res.status(400).json({ success: false, error: 'Empty message' });
  }

  if (!getGeminiKey()) {
    const tJev = Date.now();
    return res.status(200).json({
      success: true,
      traceId,
      t_input_received: tIn,
      t_jev_done: tJev,
      intent_latency_ms: Math.max(0, tJev - tIn),
      ...intentToAgentRouting({ intent: 'GENERAL_CHAT', confidence: 0.5 }),
      workoutAction: { type: 'NONE' },
    });
  }

  try {
    const workout = data.context?.workout || {};
    const workoutStatus = workout.inWorkout ? 'ACTIVE' : 'NONE';
    const exName = workout.exerciseName ? `, exercise=${workout.exerciseName}` : '';
    const sysPrompt = [
      'Classify the user fitness message (Mandarin/Cantonese/English/Code-switching) into ONE JSON object:',
      '{"intent":"CREATE_WORKOUT|MODIFY_ACTIVE_WORKOUT|LOG_MEAL|SKIP_OR_REST|GENERAL_CHAT","confidence":0.95,"workoutAction":{"type":"COMPLETE_SET|ADJUST_WEIGHT|COMPLETE_AND_ADJUST|ADD_SET|REMOVE_SET|SWAP_EXERCISE|SKIP_REST|SET_REST|NONE","actualReps":null,"actualWeight":null,"weightDelta":null,"targetWeight":null,"targetReps":null,"restSeconds":null,"applyAllRemaining":false,"replacementQuery":null}}',
      'Intent rules:',
      '- CREATE_WORKOUT: plan/build/schedule a new workout or ask for a routine.',
      '- MODIFY_ACTIVE_WORKOUT: report finishing a set, change sets/reps/weight, subjective too-heavy/too-light feedback during workout, swap exercise, skip rest, or report pain/fatigue during workout.',
      '- LOG_MEAL: log food/protein shake or ask about calories/macros.',
      '- SKIP_OR_REST: explicitly refuse/skip training today or ask for a rest day.',
      '- GENERAL_CHAT: greetings, pure why/how questions ("為什麼/點解/可以嗎/好不好"), or general chat.',
      'workoutAction rules (when user gives a workout control/feedback statement, NOT a pure question):',
      '- Reporting set finished ONLY when current message explicitly states finishing a set ("我做完第一組了/做完呢組/推完了/finished set"): type="COMPLETE_SET" (fill actualReps/actualWeight only if stated). NEVER use COMPLETE_SET or COMPLETE_AND_ADJUST for standalone effort replies like "還好吧", "剛剛好", "還行", "有點重" that do not explicitly state completing a set.',
      '- Finished set + subjective difficulty ("做完覺得太重/好重/吃力"): type="COMPLETE_AND_ADJUST", weightDelta=-2.5, applyAllRemaining=true. ("做完好輕鬆/太輕"): type="COMPLETE_AND_ADJUST", weightDelta=2.5, applyAllRemaining=true.',
      '- Neutral post-set effort feedback ("還好吧/剛剛好/還行/唔錯/正常"): MUST use type="NONE" (do NOT complete another set or change weight).',
      '- Subjective/explicit load or rep change ("太重了幫我調輕一點/減5公斤/加2.5公斤/改成65公斤"): type="ADJUST_WEIGHT" (if no number given for too heavy/lighter -> weightDelta=-2.5, applyAllRemaining=true; too light/heavier -> weightDelta=2.5, applyAllRemaining=true; explicit delta/target -> fill weightDelta or targetWeight and applyAllRemaining=true unless single set specified).',
      '- "再加一組" -> type="ADD_SET"; "減一組/少一組" -> type="REMOVE_SET".',
      '- "換動作/換成..." -> type="SWAP_EXERCISE" (fill replacementQuery if named).',
      '- "跳過休息" -> type="SKIP_REST"; "休息改90秒" -> type="SET_REST" (fill restSeconds).',
      '- Pure questions ("為什麼/點解/可以嗎/好唔好/?") or unrelated chat -> type="NONE".',
      `Current workout status: ${workoutStatus}${exName}`,
    ].join('\n');

    const raw = await callGeminiGenerate({
      systemInstruction: sysPrompt,
      contents: [
        ...formatGeminiHistory(data.history).slice(-4),
        { role: 'user', parts: [{ text: msg }] },
      ],
      temperature: 0.1,
      responseMimeType: 'application/json',
    });

    const parsed = extractJsonObject(raw);
    const tJev = Date.now();
    return res.status(200).json({
      success: true,
      traceId,
      t_input_received: tIn,
      t_jev_done: tJev,
      intent_latency_ms: Math.max(0, tJev - tIn),
      ...intentToAgentRouting(parsed),
      workoutAction: normalizeWorkoutAction(parsed.workoutAction, msg),
    });
  } catch {
    const tJev = Date.now();
    return res.status(200).json({
      success: true,
      traceId,
      t_input_received: tIn,
      t_jev_done: tJev,
      intent_latency_ms: Math.max(0, tJev - tIn),
      ...intentToAgentRouting({ intent: 'GENERAL_CHAT', confidence: 0.5 }),
      workoutAction: { type: 'NONE' },
    });
  }
}

async function handleCoachChat(req, res) {
  const data = await readJsonBody(req);
  const msg = String(data.message || '').trim();
  if (!msg) {
    return res.status(400).json({ success: false, error: 'Empty message' });
  }

  const gender = String(data.gender || 'female').toLowerCase() === 'female' ? 'female' : 'male';
  const coachPersonaReq = String(data.coachPersona || data.coachName || '').trim();
  const { langKey, coachName } = resolvePersona(data.outputLang || 'zh', gender, coachPersonaReq);

  if (!getGeminiKey()) {
    return res.status(503).json({
      success: false,
      error: '尚未設定 GEMINI_API_KEY，請先於 Vercel Environment Variables 新增',
    });
  }

  try {
    const reply = await callGeminiGenerate({
      systemInstruction: buildCoachSystemPrompt(
        langKey,
        coachName,
        data.context || {},
        data.agentRole || 'SUPERVISOR_AGENT',
        data.mcpPrescription || null
      ),
      contents: [
        ...formatGeminiHistory(data.history),
        { role: 'user', parts: [{ text: msg }] },
      ],
      temperature: 0.45,
    });
    return res.status(200).json({ success: true, reply, coachName, lang: langKey });
  } catch (err) {
    return res.status(502).json({ success: false, error: err?.message || 'Coach chat failed' });
  }
}

async function handleStt(req, res) {
  if (!getGeminiKey()) {
    return res.status(503).json({
      success: false,
      error: '尚未設定 GEMINI_API_KEY，請先於 Vercel 環境變數新增',
    });
  }

  const urlObj = new URL(req.url, 'http://localhost');
  const ctype = String(req.headers['content-type'] || '').toLowerCase();
  let audioBase64 = '';
  let mimeType = 'audio/wav';
  let sttLang = urlObj.searchParams.get('sttLang') || 'zh-HK';
  let activeExercise = urlObj.searchParams.get('activeExercise') || '';

  if (ctype.includes('audio/') || ctype.includes('application/octet-stream')) {
    const buf = await readRawBody(req);
    if (!buf.length) {
      return res.status(400).json({ success: false, error: 'Missing audio data' });
    }
    audioBase64 = buf.toString('base64');
    if (ctype.includes('webm')) mimeType = 'audio/webm';
    else if (ctype.includes('mp4') || ctype.includes('m4a')) mimeType = 'audio/mp4';
    else if (ctype.includes('ogg')) mimeType = 'audio/ogg';
  } else {
    const data = await readJsonBody(req);
    let raw = String(data.audioBase64 || '').trim();
    if (raw.startsWith('data:') && raw.includes(',')) {
      const [header, b64] = raw.split(',', 2);
      const mimeMatch = header.match(/^data:([^;]+)/i);
      if (mimeMatch) mimeType = mimeMatch[1];
      raw = b64;
    }
    if (!raw) {
      return res.status(400).json({ success: false, error: 'Missing audio data' });
    }
    audioBase64 = raw;
    sttLang = String(data.sttLang || sttLang);
    activeExercise = String(data.activeExercise || activeExercise);
  }

  try {
    const prompt = [
      'Transcribe the spoken fitness voice command verbatim in Traditional Chinese (Hong Kong Cantonese or Taiwan Mandarin) and/or English.',
      `Preferred speech hint: ${sttLang}.`,
      activeExercise ? `Active exercise context: ${activeExercise}.` : '',
      'Preserve exact kg numbers, sets, and reps (e.g. 62.5 kg, 8 下). Output ONLY the transcribed text with zero commentary or quotes. If silent/inaudible, return an empty string.',
    ]
      .filter(Boolean)
      .join(' ');

    const text = (
      await callGeminiGenerate({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              { inlineData: { mimeType, data: audioBase64 } },
            ],
          },
        ],
        temperature: 0.0,
      })
    ).trim();

    return res.status(200).json({
      success: true,
      text,
      rawText: text,
      empty: !text,
    });
  } catch (err) {
    return res.status(502).json({ success: false, error: `語音解析失敗：${err?.message || err}` });
  }
}

function handleSttRefine(req, res) {
  return readJsonBody(req).then((data) => {
    const rawTxt = String(data.text || '').trim();
    const cleaned = rawTxt
      .replace(/\s+/g, ' ')
      .replace(/(\d+(?:\.\d+)?)\s*(公斤|kg)/gi, '$1 kg')
      .trim();
    return res.status(200).json({
      success: true,
      text: cleaned,
      rawText: rawTxt,
    });
  });
}

async function handleVisionAnalyzeMeal(req, res) {
  if (!getGeminiKey()) {
    return res.status(503).json({
      success: false,
      error: '尚未設定 GEMINI_API_KEY，請先於 Vercel 環境變數新增',
    });
  }

  const data = await readJsonBody(req);
  let rawImage = String(data.image || '').trim();
  let mimeType = String(data.mimeType || 'image/jpeg').trim();
  const goal = String(data.goal || 'muscle').trim();
  const langKey = normalizeLang(data.outputLang || 'zh');

  if (!rawImage) {
    return res.status(400).json({ success: false, error: '未收到餐點圖片資料' });
  }

  if (rawImage.startsWith('data:') && rawImage.includes(',')) {
    const [header, b64] = rawImage.split(',', 2);
    const mimeMatch = header.match(/^data:([^;]+)/i);
    if (mimeMatch) mimeType = mimeMatch[1];
    rawImage = b64;
  }

  const langDesc =
    langKey === 'en'
      ? 'American English'
      : langKey === 'yue'
      ? 'Hong Kong Cantonese (地道廣東話口語，繁體中文)'
      : 'Traditional Chinese (Taiwan Mandarin)';

  const prompt = [
    'You are a grounded sports nutrition coach. Identify the visible foods and drinks in this photo accurately,',
    `estimate realistic calories (kcal), protein (g), carbs (g), fat (g) for a user whose goal is "${goal}",`,
    `and write one natural human coach tip (no AI filler phrases). Output language: ${langDesc}.`,
    'Return strictly JSON: {"foodName":"...","calories":0,"protein":0,"carbs":0,"fat":0,"healthTip":"..."}',
  ].join(' ');

  try {
    const raw = await callGeminiGenerate({
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType, data: rawImage } },
          ],
        },
      ],
      temperature: 0.2,
      responseMimeType: 'application/json',
    });

    const parsed = extractJsonObject(raw);
    return res.status(200).json({
      success: true,
      result: {
        foodName: String(parsed.foodName || '').trim() || '辨識餐點',
        calories: Math.max(0, Math.round(Number(parsed.calories) || 0)),
        protein: Math.max(0, Math.round(Number(parsed.protein) || 0)),
        carbs: Math.max(0, Math.round(Number(parsed.carbs) || 0)),
        fat: Math.max(0, Math.round(Number(parsed.fat) || 0)),
        healthTip: String(parsed.healthTip || '').trim(),
      },
    });
  } catch (err) {
    return res.status(502).json({ success: false, error: `餐點辨識失敗：${err?.message || err}` });
  }
}

async function handleNutritionEstimate(req, res) {
  const data = await readJsonBody(req);
  const mealName = String(data.mealName || '').trim();
  if (!mealName) {
    return res.status(400).json({ success: false, error: '請先輸入餐點名稱' });
  }
  if (!getGeminiKey()) {
    return res.status(503).json({ success: false, error: '尚未設定 GEMINI_API_KEY，請先於 Vercel 環境變數新增' });
  }

  try {
    const raw = await callGeminiGenerate({
      systemInstruction:
        'You are a sports nutritionist. Estimate realistic calories (kcal) and macronutrients (protein, carbs, fat in grams) for 1 standard serving of the meal. Calculate calories consistently (~4*protein + 4*carbs + 9*fat). Return ONLY valid JSON with integer keys: calories, protein, carbs, fat.',
      contents: [{ role: 'user', parts: [{ text: `餐點：${mealName}` }] }],
      temperature: 0.2,
      responseMimeType: 'application/json',
    });
    const parsed = extractJsonObject(raw);
    return res.status(200).json({
      success: true,
      calories: Math.max(0, Math.round(Number(parsed.calories) || 0)),
      protein: Math.max(0, Math.round(Number(parsed.protein) || 0)),
      carbs: Math.max(0, Math.round(Number(parsed.carbs) || 0)),
      fat: Math.max(0, Math.round(Number(parsed.fat) || 0)),
    });
  } catch {
    return res.status(503).json({ success: false, error: '暫時無法估算，請直接手動填寫數字。' });
  }
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const pathname = getPathname(req);

  if (pathname === '/api/health') {
    const apiKey = getGeminiKey();
    const urlObj = new URL(req.url, 'http://localhost');
    const payload = {
      ok: true,
      tts: 'edge-tts',
      geminiConfigured: Boolean(apiKey),
      model: getActiveModel(),
    };
    if (urlObj.searchParams.get('models') === '1' && apiKey) {
      payload.discoveredModels = await discoverFlashModels(apiKey);
    }
    return res.status(200).json(payload);
  }

  if (pathname === '/api/coach/route') {
    return handleCoachRoute(req, res);
  }
  if (pathname === '/api/coach/chat') {
    return handleCoachChat(req, res);
  }
  if (pathname === '/api/stt/refine') {
    return handleSttRefine(req, res);
  }
  if (pathname.startsWith('/api/stt')) {
    return handleStt(req, res);
  }
  if (pathname.startsWith('/api/vision/analyze-meal')) {
    return handleVisionAnalyzeMeal(req, res);
  }
  if (pathname.startsWith('/api/nutrition/estimate')) {
    return handleNutritionEstimate(req, res);
  }

  // Client-first local sync & telemetry routes (ack cleanly so app.html never stalls on 404)
  if (
    pathname.startsWith('/api/user/') ||
    pathname.startsWith('/api/snapshot/') ||
    pathname.startsWith('/api/workouts/') ||
    pathname.startsWith('/api/meals/') ||
    pathname.startsWith('/api/recovery/') ||
    pathname.startsWith('/api/memory/') ||
    pathname.startsWith('/api/mcp/') ||
    pathname.startsWith('/api/telemetry/')
  ) {
    return res.status(200).json({ success: true, synced: true, memory: {} });
  }

  return res.status(404).json({ success: false, error: `Unknown API route: ${pathname}` });
}

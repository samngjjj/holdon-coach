export const NEURAL_VOICES = {
  zh: {
    female: 'zh-TW-HsiaoChenNeural',
    male: 'zh-CN-YunjianNeural',
  },
  yue: {
    female: 'zh-HK-HiuGaaiNeural',
    male: 'zh-HK-WanLungNeural',
  },
  en: {
    female: 'en-US-AvaMultilingualNeural',
    male: 'en-US-AndrewMultilingualNeural',
  },
};

export const COACH_NAMES = {
  zh: { female: '小喬', male: '阿威' },
  yue: { female: '琪琪', male: '阿強' },
  en: { female: 'Jennifer', male: 'Aiden' },
};

export const VALID_SEMANTIC_INTENTS = new Set([
  'CREATE_WORKOUT',
  'MODIFY_ACTIVE_WORKOUT',
  'LOG_MEAL',
  'SKIP_OR_REST',
  'GENERAL_CHAT',
]);

const STATIC_FALLBACK_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
];

const EXCLUDE_MODEL_TOKENS = [
  'embedding',
  'imagen',
  'veo',
  'aqa',
  'tts',
  'audio',
  'image',
  'robotics',
  'computer-use',
  'deep-research',
  'learnlm',
  'pro',
];

let _lastWorkingModel = '';
let _lastWorkingFullFlashModel = '';
let _discoveredModels = [];
let _discoveredAt = 0;

export function getGeminiKey() {
  return (process.env.GEMINI_API_KEY || '').trim();
}

export function getGeminiModel() {
  return (process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim();
}

export function getActiveModel() {
  return _lastWorkingModel || getGeminiModel();
}

export async function discoverFlashModels(apiKey) {
  if (!apiKey) return [];
  if (_discoveredModels.length > 0 && Date.now() - _discoveredAt < 600000) {
    return _discoveredModels;
  }
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 2500);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) return _discoveredModels;
    const data = await resp.json().catch(() => ({}));
    const rawList = Array.isArray(data?.models) ? data.models : [];

    const filtered = rawList
      .filter((m) => Array.isArray(m?.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((id) => id && !EXCLUDE_MODEL_TOKENS.some((tok) => id.toLowerCase().includes(tok)));

    const scoreModel = (id) => {
      const s = id.toLowerCase();
      if (s.includes('flash-lite') && !s.includes('preview') && !s.includes('exp')) return 0;
      if (s.includes('flash-lite')) return 1;
      if (s === 'gemini-flash-latest' || s === 'gemini-flash-lite-latest') return 2;
      if (s.includes('flash') && !s.includes('preview') && !s.includes('exp')) return 3;
      if (s.includes('flash')) return 4;
      return 5;
    };

    filtered.sort((a, b) => scoreModel(a) - scoreModel(b) || b.localeCompare(a));
    _discoveredModels = filtered;
    _discoveredAt = Date.now();
    return filtered;
  } catch {
    return _discoveredModels;
  } finally {
    clearTimeout(tid);
  }
}

function isFlashLiteModel(id) {
  return String(id || '').toLowerCase().includes('flash-lite');
}

function scoreFullFlashFirst(id) {
  const s = String(id || '').toLowerCase();
  if (s === 'gemini-2.5-flash') return 0;
  if (s === 'gemini-flash-latest') return 1;
  if (s.includes('flash') && !isFlashLiteModel(s) && !s.includes('preview') && !s.includes('exp')) return 2;
  if (s.includes('flash') && !isFlashLiteModel(s)) return 3;
  if (isFlashLiteModel(s) && !s.includes('preview') && !s.includes('exp')) return 4;
  return 5;
}

async function getCandidateModels(apiKey, { preferFullFlash = false } = {}) {
  const discovered = await discoverFlashModels(apiKey);
  const envExplicit = (process.env.GEMINI_MODEL || '').trim();

  let ordered;
  if (preferFullFlash) {
    const pool = [...discovered, ...STATIC_FALLBACK_MODELS].filter(Boolean);
    const fullPool = pool.filter((m) => !isFlashLiteModel(m));
    fullPool.sort((a, b) => scoreFullFlashFirst(a) - scoreFullFlashFirst(b) || b.localeCompare(a));
    const litePool = pool.filter((m) => isFlashLiteModel(m));
    ordered = [
      _lastWorkingFullFlashModel,
      ...fullPool,
      envExplicit,
      ...litePool,
    ].filter(Boolean);
  } else {
    ordered = [
      _lastWorkingModel,
      envExplicit,
      ...discovered,
      ...STATIC_FALLBACK_MODELS,
    ].filter(Boolean);
  }

  const unique = [];
  for (const m of ordered) {
    if (!unique.includes(m)) unique.push(m);
    if (unique.length >= 6) break;
  }
  return unique;
}

export function setCors(res, req = null) {
  const origin = req?.headers?.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-User-Id, X-Admin-Token, X-Agent-Role, Authorization');
}

export function normalizeLang(rawLang) {
  const val = String(rawLang || 'zh').trim().toLowerCase();
  if (['yue', 'hk', 'cantonese', '粵', '粤', '廣東話', '广东话'].some((k) => val.includes(k))) {
    return 'yue';
  }
  if (['en', 'eng', 'us', 'gb'].some((k) => val.includes(k))) {
    return 'en';
  }
  return 'zh';
}

export function resolvePersona(rawLang, rawGender, coachPersona = '') {
  const personaStr = String(coachPersona || '').trim();
  let langKey;
  let genderKey;

  if (['阿強', '阿强', 'Rocky', 'rocky'].includes(personaStr)) {
    langKey = 'yue';
    genderKey = 'male';
  } else if (['琪琪', 'Kiki', 'kiki'].includes(personaStr)) {
    langKey = 'yue';
    genderKey = 'female';
  } else if (['小喬', '小乔', 'Qiao', 'qiao'].includes(personaStr)) {
    langKey = 'zh';
    genderKey = 'female';
  } else if (['阿威', 'Wil', 'wil'].includes(personaStr)) {
    langKey = 'zh';
    genderKey = 'male';
  } else if (personaStr.toLowerCase() === 'jennifer') {
    langKey = 'en';
    genderKey = 'female';
  } else if (personaStr.toLowerCase() === 'aiden') {
    langKey = 'en';
    genderKey = 'male';
  } else {
    langKey = normalizeLang(rawLang);
    genderKey = String(rawGender || '').trim().toLowerCase() === 'female' ? 'female' : 'male';
  }

  return {
    langKey,
    genderKey,
    coachName: COACH_NAMES[langKey][genderKey],
    voiceId: NEURAL_VOICES[langKey][genderKey],
  };
}

export function cleanSpeechText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/https?:\/\/\S+/g, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_~#>|[\]]+/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return {};
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return {};
      }
    }
    return {};
  }
}

export async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = (await readRawBody(req)).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function intentToAgentRouting(semantic) {
  let intent = String(semantic?.intent || 'GENERAL_CHAT').toUpperCase();
  if (!VALID_SEMANTIC_INTENTS.has(intent)) {
    intent = 'GENERAL_CHAT';
  }
  const requiresPrescription = intent === 'CREATE_WORKOUT' || intent === 'MODIFY_ACTIVE_WORKOUT';
  let confidence = Number(semantic?.confidence ?? 0.75);
  if (Number.isNaN(confidence)) confidence = 0.75;
  confidence = Math.max(0, Math.min(1, Math.round(confidence * 100) / 100));

  let route = 'SUPERVISOR_AGENT';
  let involvedAgents = [];
  if (intent === 'CREATE_WORKOUT' || intent === 'MODIFY_ACTIVE_WORKOUT') {
    route = 'SUPERVISOR_AGENT';
    involvedAgents = ['recovery', 'training'];
  } else if (intent === 'LOG_MEAL') {
    route = 'NUTRITION_AGENT';
    involvedAgents = ['nutrition'];
  } else if (intent === 'SKIP_OR_REST') {
    route = 'RECOVERY_AGENT';
    involvedAgents = ['recovery'];
  }

  return {
    intent,
    confidence,
    requires_prescription: requiresPrescription,
    route,
    involvedAgents,
    flags: intent === 'SKIP_OR_REST' ? ['REST_DAY_SKIP'] : [],
  };
}

export function buildCoachSystemPrompt(langKey, coachName, context = {}, agentRole = 'SUPERVISOR_AGENT', mcpPrescription = null) {
  const langInstruction =
    langKey === 'en'
      ? 'Respond in concise, natural, encouraging American English like a real strength coach beside the rack.'
      : langKey === 'yue'
      ? '請以地道自然嘅香港廣東話口語（繁體中文，絕不使用簡體字）回覆，語氣像身邊真人私人健身教練一樣直接有幹勁。'
      : '請以自然親切的台灣繁體中文口語回覆（絕不使用簡體字），語氣像身旁的真人私人健身教練一樣簡潔有力。';

  const workout = context?.workout && typeof context.workout === 'object' ? context.workout : null;
  let workoutLine = 'User is currently outside an active set or browsing.';
  if (workout?.inWorkout) {
    const last = workout.lastCompletedSet && typeof workout.lastCompletedSet === 'object' ? workout.lastCompletedSet : null;
    const lastTxt = last ? `, last set: ${last.tag === 'W' ? 'warm-up' : 'working'} ${last.weight ?? '?'} kg x ${last.reps ?? '?'}` : '';
    const up = workout.upcomingSet && typeof workout.upcomingSet === 'object' ? workout.upcomingSet : null;
    const upTxt = up ? `, next set: ${up.tag === 'W' ? 'warm-up' : 'working'} ${up.weight ?? '?'} kg x ${up.reps ?? '?'}` : '';
    const remTxt = workout.remainingSets !== undefined ? `, remaining sets: ${workout.remainingSets}` : '';
    const restTxt = workout.exerciseRestSetting ? `, rest: ${workout.exerciseRestSetting}s` : '';
    workoutLine = `Active workout: ${workout.exerciseName || 'strength session'} (sets done: ${workout.completedSets ?? 0}${lastTxt}${upTxt}${remTxt}${restTxt}).`;
  }

  const rxLine = mcpPrescription
    ? `Safety/prescription guidance to respect verbatim: ${JSON.stringify(mcpPrescription)}`
    : '';

  return [
    `You are ${coachName}, a real human personal strength and nutrition coach inside Reply (role: ${agentRole}).`,
    langInstruction,
    'Rules: Keep answers tight (2 to 4 short sentences), actionable, and natural for voice playback. Never mention AI, models, algorithms, coefficients, prompts, APIs, or MCP, and never use generic customer-service filler phrases.',
    workoutLine,
    rxLine,
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatGeminiHistory(history) {
  if (!Array.isArray(history)) return [];
  const filtered = history.filter((m) => {
    if (!m || typeof m !== 'object') return false;
    if (m.isWelcome || m.meta?.isWelcome) return false;
    const txt = String(m.content || m.text || '').trim();
    if (!txt) return false;
    if (txt.includes('準備開練了嗎')) return false;
    return true;
  });

  return filtered.slice(-8).map((m) => ({
    role: m.role === 'assistant' || m.role === 'model' ? 'model' : 'user',
    parts: [{ text: String(m.content || m.text || '').trim() }],
  }));
}

function isRetryableStatus(status) {
  return status === 404 || status === 429 || status === 500 || status === 503;
}

export async function callGeminiGenerate({
  contents,
  systemInstruction,
  temperature = 0.4,
  responseMimeType,
  preferFullFlash = false,
  disableThinking = false,
  maxOutputTokens = null,
  timeoutMs = 12000,
  maxTotalMs = 22000,
}) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.code = 'NO_KEY';
    throw err;
  }

  const deadline = Date.now() + maxTotalMs;
  const candidates = await getCandidateModels(apiKey, { preferFullFlash });
  const basePayload = {
    contents,
    generationConfig: {
      temperature,
      ...(responseMimeType ? { responseMimeType } : {}),
    },
  };
  if (systemInstruction) {
    basePayload.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  let lastError = new Error('No Gemini model available');
  for (const model of candidates) {
    const remaining = deadline - Date.now();
    if (remaining < 1500) break;

    const payload = {
      ...basePayload,
      generationConfig: { ...basePayload.generationConfig },
    };
    if (maxOutputTokens) {
      payload.generationConfig.maxOutputTokens = maxOutputTokens;
    }
    if (disableThinking && /2\.5/i.test(model)) {
      payload.generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, remaining));
    let resp;
    let data = {};
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      data = await resp.json().catch(() => ({}));
    } catch (err) {
      const msg = err?.name === 'AbortError' ? 'timeout' : (err?.message || String(err));
      lastError = new Error(`${model}: ${msg}`);
      if (_lastWorkingFullFlashModel === model) _lastWorkingFullFlashModel = '';
      if (_lastWorkingModel === model) _lastWorkingModel = '';
      continue;
    } finally {
      clearTimeout(tid);
    }

    if (resp.ok) {
      if (preferFullFlash && !isFlashLiteModel(model)) {
        _lastWorkingFullFlashModel = model;
      } else {
        _lastWorkingModel = model;
      }
      const parts = data?.candidates?.[0]?.content?.parts || [];
      return parts.map((p) => p.text || '').join('').trim();
    }

    const msg = data?.error?.message || `Gemini HTTP ${resp.status}`;
    lastError = new Error(`${model}: ${msg}`);
    if (isRetryableStatus(resp.status)) {
      if (_lastWorkingFullFlashModel === model) _lastWorkingFullFlashModel = '';
      if (_lastWorkingModel === model) _lastWorkingModel = '';
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

export async function openGeminiStream({ contents, systemInstruction, temperature = 0.45 }) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.code = 'NO_KEY';
    throw err;
  }

  const candidates = await getCandidateModels(apiKey);
  const payload = {
    contents,
    generationConfig: { temperature },
  };
  if (systemInstruction) {
    payload.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  let lastError = new Error('No Gemini stream model available');
  for (const model of candidates) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (upstream.ok && upstream.body) {
      _lastWorkingModel = model;
      return { upstream, model };
    }

    const errText = await upstream.text().catch(() => '');
    lastError = new Error(`Gemini stream HTTP ${upstream.status} (${model}): ${errText.slice(0, 180)}`);
    if (isRetryableStatus(upstream.status)) {
      if (_lastWorkingModel === model) _lastWorkingModel = '';
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

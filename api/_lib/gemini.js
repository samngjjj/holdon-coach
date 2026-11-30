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

export function getGeminiKey() {
  return (process.env.GEMINI_API_KEY || '').trim();
}

export function getGeminiModel() {
  return (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
}

export function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-User-Id, Authorization');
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
  const workoutLine = workout?.inWorkout
    ? `Active workout: ${workout.exerciseName || 'strength session'} (sets done: ${workout.completedSets ?? 0}).`
    : 'User is currently outside an active set or browsing.';

  const rxLine = mcpPrescription
    ? `Safety/prescription guidance to respect verbatim: ${JSON.stringify(mcpPrescription)}`
    : '';

  return [
    `You are ${coachName}, a real human personal strength and nutrition coach inside Hold On Coach (role: ${agentRole}).`,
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

export async function callGeminiGenerate({ contents, systemInstruction, temperature = 0.4, responseMimeType }) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.code = 'NO_KEY';
    throw err;
  }
  const model = getGeminiModel();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    contents,
    generationConfig: {
      temperature,
      ...(responseMimeType ? { responseMimeType } : {}),
    },
  };
  if (systemInstruction) {
    payload.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = data?.error?.message || `Gemini HTTP ${resp.status}`;
    throw new Error(msg);
  }
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('').trim();
}

import {
  buildCoachSystemPrompt,
  formatGeminiHistory,
  getGeminiKey,
  getGeminiModel,
  readJsonBody,
  resolvePersona,
  setCors,
} from '../../_lib/gemini.js';

function writeSse(res, eventName, payload) {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const data = await readJsonBody(req);
  const traceId = String(data.traceId || `tr_${Date.now().toString(36)}`);
  const msg = String(data.message || '').trim();
  if (!msg) {
    return res.status(400).json({ success: false, error: 'Empty message' });
  }

  const outputLang = data.outputLang || 'zh';
  const gender = String(data.gender || 'female').toLowerCase() === 'female' ? 'female' : 'male';
  const coachPersonaReq = String(data.coachPersona || data.coachName || '').trim();
  const { langKey, coachName } = resolvePersona(outputLang, gender, coachPersonaReq);

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('X-Accel-Buffering', 'no');

  writeSse(res, 'status', {
    traceId,
    state: 'SINGLE_THINKING',
    text: langKey === 'en' ? 'Understanding command...' : '理解指令中...',
  });

  writeSse(res, 'meta', {
    traceId,
    coachName,
    lang: langKey,
    mcpTelemetry: {
      triggeredAgents: [],
      system2Intervened: false,
      mcpToolsCalled: [],
    },
  });

  const apiKey = getGeminiKey();
  if (!apiKey) {
    const reply =
      langKey === 'en'
        ? 'Cloud coach voice needs GEMINI_API_KEY in Vercel Environment Variables before chatting. Please add it in Vercel Settings and redeploy.'
        : langKey === 'yue'
        ? '雲端教練對話仲未設定 GEMINI_API_KEY。請先去 Vercel 專案 Settings → Environment Variables 貼上你嘅 Google AI Studio API Key 再重新部署。'
        : '雲端教練對話尚未設定 GEMINI_API_KEY。請先到 Vercel 專案 Settings → Environment Variables 貼上 Google AI Studio API Key 並重新部署。';
    writeSse(res, 'delta', { token: reply });
    writeSse(res, 'done', {
      success: true,
      reply,
      fullText: reply,
      traceId,
      coachName,
      lang: langKey,
    });
    return res.end();
  }

  try {
    const model = getGeminiModel();
    const systemInstruction = buildCoachSystemPrompt(
      langKey,
      coachName,
      data.context || {},
      data.agentRole || 'SUPERVISOR_AGENT',
      data.mcpPrescription || null
    );
    const contents = [
      ...formatGeminiHistory(data.history),
      { role: 'user', parts: [{ text: msg }] },
    ];

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: { temperature: 0.45 },
      }),
    });

    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text().catch(() => '');
      writeSse(res, 'error', { error: `Gemini stream HTTP ${upstream.status}: ${errText.slice(0, 160)}` });
      return res.end();
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let fullReply = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(jsonStr);
          const parts = parsed?.candidates?.[0]?.content?.parts || [];
          const token = parts.map((p) => p.text || '').join('');
          if (token) {
            fullReply += token;
            writeSse(res, 'delta', { token });
          }
        } catch {
          // ignore partial SSE JSON
        }
      }
    }

    const finalReply = fullReply.trim() || (langKey === 'en' ? 'Got it, ready for your next set.' : '收到，準備好就可以開始下一組。');
    if (!fullReply.trim()) {
      writeSse(res, 'delta', { token: finalReply });
    }
    writeSse(res, 'done', {
      success: true,
      reply: finalReply,
      fullText: finalReply,
      traceId,
      coachName,
      lang: langKey,
    });
    return res.end();
  } catch (err) {
    writeSse(res, 'error', { error: err?.message || 'Stream failed' });
    return res.end();
  }
}

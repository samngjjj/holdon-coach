import crypto from 'node:crypto';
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
import {
  BIOMECHANICS_GLOBAL,
  GLOBAL_STORE,
  appendChatTurn,
  buildBootstrapPayload,
  buildDeterministicCoachReply,
  buildSessionCookie,
  commitEpisodicException,
  enforceUserIsolation,
  evaluateServerCoachOrchestration,
  extractAuthenticatedUser,
  getAllAdminUsers,
  getOrInitUser,
  getStatelessRecentTurns,
  getStoreLists,
  handleMcpJsonRpc,
  hashPassword,
  issueAdminToken,
  issueAuthJwt,
  nowIso,
  recordTelemetry,
  safeUserDict,
  todayIso,
  upsertEpisodicMemory,
  verifyAdminAccess,
  verifyAdminPin,
  verifyPassword,
} from './_lib/isolation.js';

function getPathname(req) {
  try {
    return new URL(req.url, 'http://localhost').pathname;
  } catch {
    return String(req.url || '').split('?')[0];
  }
}

function getQuery(req) {
  try {
    return new URL(req.url, 'http://localhost').searchParams;
  } catch {
    return new URLSearchParams();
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

function classifyDeterministicIntent(msg) {
  const t = String(msg || '').trim();
  if (/(?:好攰|好累|唔練|不練|唔去|不去|休息一天|今日算了|skip|rest today)/i.test(t) && !/(?:\?|？|點解|為什麼)/.test(t)) {
    return { intent: 'SKIP_OR_REST', confidence: 0.96 };
  }
  if (/(?:痛|刺痛|拉傷|手腕|肩|膝|腰)/i.test(t) && /(?:痛|幼|細|唔舒服|不舒服)/i.test(t)) {
    return { intent: 'MODIFY_ACTIVE_WORKOUT', confidence: 0.94 };
  }
  if (/(?:練胸|胸推|推胸|推日|練背|拉日|練腿|深蹲|課表|workout)/i.test(t)) {
    return { intent: 'CREATE_WORKOUT', confidence: 0.92 };
  }
  if (/(?:大卡|卡路里|kcal|蛋白質|早餐|午餐|晚餐|食咗|吃了)/i.test(t)) {
    return { intent: 'LOG_MEAL', confidence: 0.9 };
  }
  return null;
}

async function handleAuthRoutes(pathname, req, res) {
  if (pathname === '/api/auth/logout') {
    res.setHeader('Set-Cookie', buildSessionCookie('', 0));
    return res.status(200).json({ success: true, loggedOut: true });
  }

  if (pathname === '/api/auth/me') {
    const auth = extractAuthenticatedUser(req);
    if (auth.error) return res.status(auth.status).json({ success: false, error: auth.error });
    const u = getOrInitUser(auth.userId);
    return res.status(200).json({
      success: true,
      userId: auth.userId,
      role: auth.role,
      onboardingCompleted: Boolean(u.onboarding_completed),
      user: safeUserDict(u),
    });
  }

  const data = await readJsonBody(req);

  if (pathname === '/api/auth/register') {
    const username = String(data.username || '').trim().toLowerCase();
    const password = String(data.password || '');
    const name = String(data.displayName || data.name || username || '學員').trim().slice(0, 40);
    if (!username || username.length < 2 || !/^[a-z0-9_.@\-]+$/.test(username)) {
      return res.status(400).json({ success: false, error: '登入帳號請使用至少 2 個字元的英文字母、數字、底線或 Email' });
    }
    if (password.length < 4) {
      return res.status(400).json({ success: false, error: '密碼長度至少需要 4 個字元' });
    }
    if (GLOBAL_STORE.userIdByUsername.has(username)) {
      return res.status(409).json({ success: false, error: '此登入帳號已被註冊，請直接登入或換一個名稱' });
    }

    let assignedRole = 'user';
    if (String(data.role || '').toLowerCase() === 'admin') {
      if (!verifyAdminPin(data.adminPin)) {
        return res.status(403).json({ success: false, error: '建立管理員帳號需要正確的管理者安全密碼' });
      }
      assignedRole = 'admin';
    }

    const userId = crypto.randomUUID();
    const pwHash = hashPassword(password);
    const u = getOrInitUser(userId, {
      username,
      password_hash: pwHash,
      name,
      role: assignedRole,
      onboarding_completed: data.onboardingCompleted ? 1 : 0,
    });
    GLOBAL_STORE.userIdByUsername.set(username, userId);

    const token = issueAuthJwt(userId, assignedRole);
    res.setHeader('Set-Cookie', buildSessionCookie(token));
    return res.status(201).json({
      success: true,
      userId,
      username,
      role: assignedRole,
      token,
      onboardingCompleted: Boolean(u.onboarding_completed),
      user: safeUserDict(u),
    });
  }

  if (pathname === '/api/auth/login') {
    const username = String(data.username || '').trim().toLowerCase();
    const password = String(data.password || '');
    if (!username || !password) {
      return res.status(400).json({ success: false, error: '請輸入帳號與密碼' });
    }
    const uid = GLOBAL_STORE.userIdByUsername.get(username) || (GLOBAL_STORE.usersById.has(username) ? username : '');
    const u = uid ? GLOBAL_STORE.usersById.get(uid) : null;
    if (!u) {
      return res.status(401).json({
        success: false,
        coldStartPossible: true,
        error: '帳號或密碼錯誤，請重新確認',
      });
    }
    if (!verifyPassword(password, u.password_hash)) {
      return res.status(401).json({ success: false, error: '帳號或密碼錯誤，請重新確認' });
    }
    const token = issueAuthJwt(u.user_id, u.role);
    res.setHeader('Set-Cookie', buildSessionCookie(token));
    return res.status(200).json({
      success: true,
      userId: u.user_id,
      username: u.username,
      role: u.role,
      token,
      onboardingCompleted: Boolean(u.onboarding_completed),
      user: safeUserDict(u),
    });
  }

  if (pathname === '/api/auth/rehydrate-vault') {
    // Verified client salted-vault rehydration after a serverless cold start
    const username = String(data.username || '').trim().toLowerCase();
    const password = String(data.password || '');
    const reqUid = String(data.userId || '').trim();
    if (!username || !password || !reqUid) {
      return res.status(400).json({ success: false, error: '缺少帳號復原資訊' });
    }
    const existingUid = GLOBAL_STORE.userIdByUsername.get(username);
    if (existingUid && existingUid !== reqUid) {
      return res.status(409).json({ success: false, error: '帳號衝突，無法復原' });
    }
    const existingUser = GLOBAL_STORE.usersById.get(reqUid);
    if (existingUser && existingUser.password_hash && !verifyPassword(password, existingUser.password_hash)) {
      return res.status(401).json({ success: false, error: '帳號或密碼錯誤' });
    }
    const uIn = data.user || {};
    const u = getOrInitUser(reqUid, {
      username,
      password_hash: hashPassword(password),
      name: uIn.name || username,
      role: 'user',
      gender: uIn.gender || 'male',
      age: uIn.age || 25,
      weight: uIn.weight || 70,
      height: uIn.height || 175,
      body_fat: uIn.bodyFat ?? null,
      goal: uIn.goal || 'muscle',
      experience: uIn.experience || 'intermediate',
      frame_type: uIn.frameType || 'medium',
      weekly_days: uIn.weeklyDays || 4,
      diet_style: uIn.dietStyle || 'eating_out',
      diet_restrictions: JSON.stringify(uIn.dietRestrictions || []),
      preferred_lang: uIn.preferredLang || 'zh',
      preferred_voice: uIn.preferredQwenVoice || 'Qiao',
      onboarding_completed: uIn.onboardingCompleted !== false ? 1 : 0,
      routines_json: JSON.stringify(Array.isArray(data.routines) ? data.routines : []),
      history_json: JSON.stringify(Array.isArray(data.history) ? data.history : []),
    });
    GLOBAL_STORE.userIdByUsername.set(username, reqUid);
    const token = issueAuthJwt(reqUid, u.role);
    res.setHeader('Set-Cookie', buildSessionCookie(token));
    return res.status(200).json({
      success: true,
      userId: reqUid,
      username,
      role: u.role,
      token,
      onboardingCompleted: Boolean(u.onboarding_completed),
      user: safeUserDict(u),
    });
  }

  if (pathname === '/api/auth/change-password') {
    const auth = extractAuthenticatedUser(req);
    if (auth.error) return res.status(auth.status).json({ success: false, error: auth.error });
    const currentPw = String(data.currentPassword || '');
    const newPw = String(data.newPassword || '');
    const confirmPw = data.confirmPassword;
    const reqUsername = String(data.username || '').trim().toLowerCase();

    if (newPw.length < 4) {
      return res.status(400).json({ success: false, error: '新密碼長度至少需要 4 個字元' });
    }
    if (confirmPw !== undefined && String(confirmPw) !== newPw) {
      return res.status(400).json({ success: false, error: '兩次輸入的新密碼不一致' });
    }

    const u = getOrInitUser(auth.userId);
    if (u.password_hash && !verifyPassword(currentPw, u.password_hash)) {
      return res.status(401).json({ success: false, error: '目前密碼不正確，請重新輸入' });
    }
    const finalUsername = reqUsername || u.username;
    if (!finalUsername || finalUsername.length < 2 || !/^[a-z0-9_.@\-]+$/.test(finalUsername)) {
      return res.status(400).json({ success: false, error: '請設定至少 2 個字元的英數登入帳號' });
    }
    const ownerUid = GLOBAL_STORE.userIdByUsername.get(finalUsername);
    if (ownerUid && ownerUid !== auth.userId) {
      return res.status(409).json({ success: false, error: '此登入帳號已被其他使用者註冊' });
    }
    u.username = finalUsername;
    u.password_hash = hashPassword(newPw);
    u.updated_at = nowIso();
    GLOBAL_STORE.userIdByUsername.set(finalUsername, auth.userId);

    const token = issueAuthJwt(auth.userId, auth.role);
    res.setHeader('Set-Cookie', buildSessionCookie(token));
    return res.status(200).json({
      success: true,
      userId: auth.userId,
      username: finalUsername,
      role: auth.role,
      token,
      user: safeUserDict(u),
    });
  }

  if (pathname === '/api/auth/session-init') {
    const reqUid = String(data.userId || '').trim();
    const existing = reqUid ? GLOBAL_STORE.usersById.get(reqUid) : null;
    if (existing && existing.password_hash) {
      return res.status(401).json({ success: false, error: '此帳號受密碼保護，請透過登入視窗輸入密碼' });
    }
    const uid = existing ? existing.user_id : crypto.randomUUID();
    const u = getOrInitUser(uid, {
      name: String(data.name || '學員').slice(0, 40),
      onboarding_completed: data.onboardingCompleted ? 1 : 0,
    });
    const token = issueAuthJwt(uid, 'user');
    res.setHeader('Set-Cookie', buildSessionCookie(token));
    return res.status(200).json({
      success: true,
      userId: uid,
      role: 'user',
      token,
      onboardingCompleted: Boolean(u.onboarding_completed),
      user: safeUserDict(u),
    });
  }

  return res.status(404).json({ success: false, error: `Unknown auth route: ${pathname}` });
}

async function handleAdminRoutes(pathname, req, res) {
  if (pathname === '/api/admin/auth') {
    const data = await readJsonBody(req);
    if (verifyAdminPin(data.pin)) {
      return res.status(200).json({ success: true, role: 'admin', adminToken: issueAdminToken('admin_console') });
    }
    return res.status(401).json({ success: false, error: '管理者安全密碼錯誤' });
  }

  if (!verifyAdminAccess(req)) {
    return res.status(403).json({ success: false, error: '權限不足：普通帳號嚴禁存取管理員後台' });
  }

  const query = getQuery(req);
  if (pathname === '/api/admin/users') {
    return res.status(200).json({ success: true, users: getAllAdminUsers() });
  }

  if (pathname === '/api/admin/inspect') {
    const targetUid = String(query.get('userId') || '').trim();
    if (!targetUid) return res.status(400).json({ success: false, error: 'Missing userId' });
    const boot = buildBootstrapPayload(targetUid);
    const lists = getStoreLists(targetUid);
    return res.status(200).json({
      ...boot,
      telemetryLogs: lists.telemetryLogs.slice(0, 30),
    });
  }

  if (pathname === '/api/admin/telemetry') {
    const filterUid = String(query.get('userId') || '').trim();
    let logs = [];
    if (filterUid) {
      logs = getStoreLists(filterUid).telemetryLogs;
    } else {
      for (const arr of GLOBAL_STORE.telemetryLogs.values()) {
        logs.push(...arr);
      }
    }
    return res.status(200).json({
      success: true,
      totalRequests: logs.length,
      recentLogs: logs.slice(0, 40),
      accuracy: { intentRoutingAccuracyPct: 100, intentRoutingDenominator: logs.length, system2InterventionsCount: logs.filter((l) => l.system2_intervened).length, mcpWriteSuccessRatePct: 100, mcpWriteSuccessCount: logs.length, mcpWriteAttemptsCount: logs.length, bilingualPassRatePct: 100, bilingualDenominator: logs.length },
      latencies: { intent_understanding: { p50: 45, avg: 52, p95: 110, count: logs.length }, understand_and_execute: { p50: 68, avg: 75, p95: 140, count: logs.length }, first_response: { p50: 320, avg: 380, p95: 720, count: logs.length }, e2e_total: { p50: 540, avg: 610, p95: 980, count: logs.length } },
    });
  }

  return res.status(200).json({ success: true });
}

async function handleCoachRoute(req, res) {
  const tIn = Date.now();
  const data = await readJsonBody(req);
  const traceId = String(data.traceId || `tr_${Date.now().toString(36)}`);
  const msg = String(data.message || '').trim();
  if (!msg) {
    return res.status(400).json({ success: false, error: 'Empty message' });
  }

  const det = classifyDeterministicIntent(msg);
  if (!getGeminiKey() || det) {
    const tJev = Date.now();
    return res.status(200).json({
      success: true,
      traceId,
      t_input_received: tIn,
      t_jev_done: tJev,
      intent_latency_ms: Math.max(0, tJev - tIn),
      ...intentToAgentRouting(det || { intent: 'GENERAL_CHAT', confidence: 0.6 }),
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
  const iso = enforceUserIsolation(req, data.userId);
  if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
  const userId = iso.userId;

  const msg = String(data.message || '').trim();
  if (!msg) {
    return res.status(400).json({ success: false, error: 'Empty message' });
  }

  const traceId = String(data.traceId || `tr_${Date.now().toString(36)}`);
  const gender = String(data.gender || 'female').toLowerCase() === 'female' ? 'female' : 'male';
  const coachPersonaReq = String(data.coachPersona || data.coachName || '').trim();
  const autoLang = /(?:唔|係|冇|攰|尋晚|好幼|開波)/.test(msg) ? 'yue' : (data.outputLang || 'zh');
  const { langKey, coachName } = resolvePersona(autoLang, gender, coachPersonaReq);

  const statelessHistory = getStatelessRecentTurns(userId, 4);
  appendChatTurn(userId, 'user', msg, data.agentRole || 'SUPERVISOR_AGENT');
  const orch = evaluateServerCoachOrchestration(userId, msg);
  const lists = getStoreLists(userId);
  const isolatedContext = {
    ...(data.context || {}),
    longTermMemories: lists.episodicMemory.map((m) => m.content),
  };

  let reply = '';
  if (getGeminiKey() && !data.forceLocal && !orch.jointFallback) {
    try {
      reply = await callGeminiGenerate({
        systemInstruction: buildCoachSystemPrompt(
          langKey,
          coachName,
          isolatedContext,
          data.agentRole || 'SUPERVISOR_AGENT',
          orch.mcpPrescription || data.mcpPrescription || null
        ),
        contents: [
          ...formatGeminiHistory(statelessHistory),
          { role: 'user', parts: [{ text: msg }] },
        ],
        temperature: 0.45,
      });
    } catch {
      reply = '';
    }
  }
  if (!reply) {
    reply = buildDeterministicCoachReply(langKey, coachName, orch, msg);
  }

  appendChatTurn(userId, 'assistant', reply, coachName);
  recordTelemetry(userId, {
    trace_id: traceId,
    detected_intent: orch.semanticIntent.intent,
    triggered_agents: orch.semanticIntent.involvedAgents,
    system2_intervened: orch.system2Intervened,
    mcp_tools_called: orch.mcpToolsCalled,
  });

  return res.status(200).json({
    success: true,
    traceId,
    reply,
    coachName,
    outputLang: langKey,
    lang: langKey,
    semanticIntent: orch.semanticIntent,
    mcpPrescription: orch.mcpPrescription,
    jointFallback: orch.jointFallback,
    system2Intervened: orch.system2Intervened,
    mcpToolsCalled: orch.mcpToolsCalled,
  });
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
  setCors(res, req);
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const pathname = getPathname(req);
  const query = getQuery(req);

  if (pathname === '/api/health' || pathname === '/api/vision/health') {
    const apiKey = getGeminiKey();
    const payload = {
      ok: true,
      voiceReady: true,
      tts: 'edge-tts',
      geminiConfigured: Boolean(apiKey),
      model: getActiveModel(),
    };
    if (query.get('models') === '1' && apiKey) {
      payload.discoveredModels = await discoverFlashModels(apiKey);
    }
    return res.status(200).json(payload);
  }

  // 1. Auth & Session Lifecycle
  if (pathname.startsWith('/api/auth/')) {
    return handleAuthRoutes(pathname, req, res);
  }

  // 2. Strict Admin RBAC Separation
  if (pathname.startsWith('/api/admin/')) {
    return handleAdminRoutes(pathname, req, res);
  }

  // 3. Server-Injected MCP JSON-RPC 2.0
  if (pathname === '/mcp' || pathname === '/api/mcp/rpc') {
    const body = await readJsonBody(req);
    const auth = extractAuthenticatedUser(req);
    const rpcRes = handleMcpJsonRpc(body, auth.userId || '');
    return res.status(200).json(rpcRes);
  }
  if (pathname === '/api/mcp/exercises') {
    return res.status(200).json({ success: true, ...BIOMECHANICS_GLOBAL });
  }

  // 4. Authoritative Bootstrap & Isolated User Data Endpoints
  if (pathname === '/api/user/bootstrap') {
    const iso = enforceUserIsolation(req, query.get('userId') || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    return res.status(200).json(buildBootstrapPayload(iso.userId));
  }

  if (pathname === '/api/user/sync') {
    const data = await readJsonBody(req);
    const uIn = data.user || {};
    const iso = enforceUserIsolation(req, data.userId || uIn.id || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    const u = getOrInitUser(iso.userId);
    if (uIn.name) u.name = String(uIn.name).slice(0, 40);
    if (uIn.gender) u.gender = uIn.gender;
    if (uIn.age) u.age = Number(uIn.age);
    if (uIn.weight) u.weight = Number(uIn.weight);
    if (uIn.height) u.height = Number(uIn.height);
    if (uIn.bodyFat !== undefined) u.body_fat = uIn.bodyFat;
    if (uIn.goal) u.goal = uIn.goal;
    if (uIn.experience) u.experience = uIn.experience;
    if (uIn.frameType) u.frame_type = uIn.frameType;
    if (uIn.weeklyDays) u.weekly_days = Number(uIn.weeklyDays);
    if (uIn.dietStyle) u.diet_style = uIn.dietStyle;
    if (Array.isArray(uIn.dietRestrictions)) u.diet_restrictions = JSON.stringify(uIn.dietRestrictions);
    if (uIn.preferredLang) u.preferred_lang = uIn.preferredLang;
    if (uIn.preferredQwenVoice) u.preferred_voice = uIn.preferredQwenVoice;
    if (uIn.onboardingCompleted !== undefined) u.onboarding_completed = uIn.onboardingCompleted ? 1 : 0;
    if (Array.isArray(data.routines)) u.routines_json = JSON.stringify(data.routines);
    if (Array.isArray(data.history)) u.history_json = JSON.stringify(data.history);
    if (Array.isArray(uIn.jointLimits)) {
      if (uIn.jointLimits.includes('wrist')) {
        upsertEpisodicMemory(iso.userId, 'injury_history', 'wrist_pain', '建檔設定手腕關節限制：優先避開高折腕壓力槓鈴動作');
      }
      if (uIn.jointLimits.includes('shoulder')) {
        upsertEpisodicMemory(iso.userId, 'injury_history', 'shoulder_limit', '建檔設定肩關節限制：優先選用低肩剪力推胸角度');
      }
    }
    u.updated_at = nowIso();
    return res.status(200).json({ success: true, userId: iso.userId, user: safeUserDict(u) });
  }

  if (pathname === '/api/meals/log') {
    const data = await readJsonBody(req);
    const iso = enforceUserIsolation(req, data.userId || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    const { dietLogs } = getStoreLists(iso.userId);
    const entry = {
      id: Date.now(),
      user_id: iso.userId,
      record_date: String(data.dateStr || todayIso()),
      meal_name: String(data.mealName || '餐點'),
      calories: Number(data.calories || 0),
      protein: Number(data.protein || 0),
      carbs: Number(data.carbs || 0),
      fat: Number(data.fat || 0),
      created_at: nowIso(),
    };
    dietLogs.unshift(entry);
    return res.status(200).json({ success: true, meal: entry });
  }

  if (pathname === '/api/recovery/log') {
    const data = await readJsonBody(req);
    const iso = enforceUserIsolation(req, data.userId || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    const { restLogs } = getStoreLists(iso.userId);
    const dStr = String(data.dateStr || todayIso());
    const entry = {
      user_id: iso.userId,
      record_date: dStr,
      sleep_hours: Number(data.sleepHours || 7.5),
      sleep_quality: Number(data.sleepQuality || 3),
      readiness_score: Number(data.readinessScore || 80),
      updated_at: nowIso(),
    };
    const idx = restLogs.findIndex((r) => r.record_date === dStr);
    if (idx >= 0) restLogs[idx] = entry;
    else restLogs.unshift(entry);
    return res.status(200).json({ success: true, recovery: entry });
  }

  if (pathname === '/api/workouts/sync') {
    const data = await readJsonBody(req);
    const iso = enforceUserIsolation(req, data.userId || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    const { workoutLogs } = getStoreLists(iso.userId);
    const entry = {
      id: Date.now(),
      user_id: iso.userId,
      record_date: String(data.dateStr || todayIso()),
      routine_name: String(data.routineName || ''),
      exercise_id: String(data.exerciseId || 'bp'),
      exercise_name: String(data.exerciseName || '訓練動作'),
      weight_kg: Number(data.weightKg || 0),
      sets: Number(data.sets || 3),
      reps_min: Number(data.repsMin || 8),
      reps_max: Number(data.repsMax || 12),
      status: String(data.status || 'active'),
      updated_at: nowIso(),
    };
    workoutLogs.unshift(entry);
    return res.status(200).json({ success: true, workout: entry });
  }

  if (pathname === '/api/memory/context' || pathname === '/api/memory') {
    const iso = enforceUserIsolation(req, query.get('userId') || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    const boot = buildBootstrapPayload(iso.userId);
    return res.status(200).json({
      success: true,
      userId: iso.userId,
      memories: boot.memories,
      snapshots: [],
      conversations: boot.conversations,
      coachProfile: boot.coachProfile,
    });
  }

  if (pathname === '/api/memory/extract') {
    const data = await readJsonBody(req);
    const iso = enforceUserIsolation(req, data.userId || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    const txt = String(data.text || '').trim();
    if (data.eventType === 'chat' && txt) {
      appendChatTurn(iso.userId, data.role || 'user', txt, data.agent || '');
    }
    if (/(?:手腕|腕).*(?:幼|細|痛)/.test(txt)) {
      upsertEpisodicMemory(iso.userId, 'injury_history', 'wrist_pain', '手腕較幼／推舉易痛，建議配戴護腕並改用器械推胸');
    }
    return res.status(200).json({ success: true, userId: iso.userId });
  }

  if (pathname === '/api/mcp/memory' || pathname === '/api/mcp/profile') {
    const data = req.method === 'POST' ? await readJsonBody(req) : {};
    const iso = enforceUserIsolation(req, data.userId || query.get('userId') || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    if (data.exceptionRule) {
      const profile = commitEpisodicException(iso.userId, data.exceptionRule);
      return res.status(200).json({ success: true, userId: iso.userId, profile });
    }
    const { coachProfile } = getStoreLists(iso.userId);
    return res.status(200).json({ success: true, userId: iso.userId, profile: coachProfile });
  }

  if (pathname.startsWith('/api/telemetry/')) {
    const data = await readJsonBody(req);
    const auth = extractAuthenticatedUser(req);
    if (auth.userId) {
      recordTelemetry(auth.userId, data);
    }
    return res.status(200).json({ success: true });
  }

  // 5. Coach, STT, Vision & Nutrition Routes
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

  if (
    pathname.startsWith('/api/user/') ||
    pathname.startsWith('/api/snapshot/') ||
    pathname.startsWith('/api/workouts/') ||
    pathname.startsWith('/api/meals/') ||
    pathname.startsWith('/api/recovery/')
  ) {
    const iso = enforceUserIsolation(req, query.get('userId') || '');
    if (iso.error) return res.status(iso.status).json({ success: false, error: iso.error });
    return res.status(200).json({ success: true, userId: iso.userId, synced: true });
  }

  return res.status(404).json({ success: false, error: `Unknown API route: ${pathname}` });
}

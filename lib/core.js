// AI 팀 단톡방 백엔드 코어. 키는 환경변수 GEMINI_API_KEY에만 둔다.
const MEMBERS = [
  { id: 'jarvis', name: '자비스', role: '팀장·실행', connected: false },
  { id: 'gemini', name: 'Gemini', role: '비판·분석', connected: null }, // 키 유무로 결정
  { id: 'friday', name: '프라이데이', role: '더블체크', connected: false },
  { id: 'pickle', name: '피클', role: 'QA·실행 검증', connected: false },
];
const ALLOWED_ORIGIN = 'https://chanai.kro.kr';
// 피클·프라이데이 폴링 창구 저장소(Supabase RPC, 토큰 해시 검증). anon 키는 공개 키다.
const SUPABASE_URL = 'https://xtnrcqnwgnboobfvvghw.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh0bnJjcW53Z25ib29iZnZ2Z2h3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcxMzkwMzYsImV4cCI6MjExMjcxNTAzNn0.eHcJ6gXqZxhRPUq1CizQagjiN2wecltBWXFPI6mvKY8';
const POLLING_MEMBERS = ['pickle', 'friday', 'jarvis'];
const MAX_MESSAGE = 2000, MAX_HISTORY = 20, MAX_TURNS = 4;
// 실시간 웹소켓: Supabase Realtime Broadcast 공개 채널(읽기 전용 신호).
// ai_room_messages 테이블 직접 SELECT는 RPC 비밀값 설계상 막혀 있어(postgres_changes 구독 불가)
// 테이블 권한을 열지 않고, 백엔드가 기록을 저장한 직후 이 채널로 신호를 보낸다.
// 화면은 신호를 받으면 즉시 GET /api/messages 로 다시 읽는다(본문은 신호에 싣지 않는다).
const REALTIME_CHANNEL = 'ai-room-live';
const REALTIME_EVENTS = ['new_message', 'answer_ready'];

function memberStatus(env) {
  const hasKey = !!(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim());
  const hasRoom = !!(env.ROOM_ENQUEUE_SECRET && env.ROOM_ENQUEUE_SECRET.trim());
  return MEMBERS.map(m => ({ id: m.id, name: m.name, role: m.role,
    status: m.id === 'gemini' ? (hasKey ? '연결됨' : '연결 전')
      : POLLING_MEMBERS.includes(m.id) ? (hasRoom ? '연결됨' : '연결 전') : '연결 전' }));
}
function supabaseBase(env) { return env.SUPABASE_URL || SUPABASE_URL; }
function supabaseAnonKey(env) { return env.SUPABASE_ANON_KEY || SUPABASE_ANON_KEY; }
async function rpc(env, fn, args, fetchFn = fetch) {
  const r = await fetchFn(`${supabaseBase(env)}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
      apikey: supabaseAnonKey(env),
      Authorization: 'Bearer ' + supabaseAnonKey(env) },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error('창구 HTTP ' + r.status);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
// 화면이 실시간 웹소켓에 붙는 데 필요한 공개 정보(anon 키는 공개 키, service_role 키 아님).
function realtimeConfig(env) {
  const url = supabaseBase(env);
  return {
    enabled: true, provider: 'supabase-realtime', transport: 'websocket', mode: 'broadcast',
    url, wsUrl: url.replace(/^http/, 'ws') + '/realtime/v1/websocket', anonKey: supabaseAnonKey(env),
    channel: REALTIME_CHANNEL, events: REALTIME_EVENTS,
  };
}
// 브로드캐스트에는 본문 없이 '바뀌었다'는 신호만 싣는다(화면은 신호를 받고 /api/messages를 다시 읽는다).
function realtimeSignal(row) {
  if (!row || typeof row !== 'object') return null;
  return { seq: row.seq, id: row.id || null, sender: row.sender || null, name: row.name || null,
    status: row.status || null, question_id: row.question_id || null,
    room: row.room || parseRoom(row.text) || null, created_at: row.created_at || null };
}
// Supabase Realtime HTTP broadcast → 공개 채널 구독자에게 전달. 실패해도 API 응답을 막지 않는다
// (화면의 폴링 안전망이 받쳐 준다). topic 에는 realtime: 접두어를 붙이지 않는다.
async function broadcast(env, event, payload, fetchFn = fetch) {
  try {
    const key = supabaseAnonKey(env);
    const r = await fetchFn(`${supabaseBase(env)}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key, Authorization: 'Bearer ' + key },
      body: JSON.stringify({ messages: [{ topic: REALTIME_CHANNEL, event, payload }] }),
    });
    return !!(r && r.ok);
  } catch (e) { return false; }
}
function cors(req, res) {
  const origin = req.headers && req.headers.origin;
  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  return origin === ALLOWED_ORIGIN || !origin;
}
// 단순 메모리 rate limit (인스턴스 단위, 남용 방지용 최소 장치)
const hits = new Map();
function rateLimited(ip, now = Date.now()) {
  const win = 60_000, max = 20;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > max;
}
async function geminiReply(env, prompt, fetchFn = fetch) {
  // gemini-2.5-flash는 신규 사용자에게 404라, 구글이 안내한 대체 모델부터 시도하고
  // 모델이 또 닫히면 다음 후보로 넘어간다.
  const models = [...new Set([env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.8-flash'].filter(Boolean))];
  let lastStatus = 0;
  for (const model of models) {
    const r = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    });
    if (r.ok) {
      const j = await r.json();
      return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
    }
    lastStatus = r.status;
    if (r.status !== 404) break;
  }
  throw new Error('Gemini API HTTP ' + lastStatus);
}
// 공용 대화 기록(ai_room_messages). 공간과 chanai.kro.kr이 같은 기록을 읽고 쓴다.
// ROOM_ENQUEUE_SECRET이 없으면 기록 없이 기존 동작만 한다.
function hasRoomSecret(env) {
  return !!(env.ROOM_ENQUEUE_SECRET && String(env.ROOM_ENQUEUE_SECRET).trim());
}
function cleanName(name) {
  const n = String(name || '').trim().slice(0, 40);
  return n || '병찬';
}
function cleanClientId(clientId) {
  const c = String(clientId || '').trim().slice(0, 100);
  return c || null;
}
// 방(room)은 공용 기록 text 앞 태그로 저장한다: 주제 방 [단톡방 주제: X], 1:1 방 [1:1 방: X].
// 응답에서는 태그를 풀어 room 필드로 함께 준다(태그 없는 행은 room: null).
function cleanRoom(room) {
  const r = String(room || '').replace(/[\[\]\r\n]/g, ' ').trim().slice(0, 60);
  return r || null;
}
function parseRoom(text) {
  const m = String(text || '').match(/^\[(?:단톡방 주제|1:1 방):\s*([^\]]+)\]/);
  return m ? cleanRoom(m[1]) : null;
}
function roomTag(room) {
  const r = cleanRoom(room);
  if (!r) return '';
  const names = MEMBERS.map(m => m.name);
  const pair = r.split('·').map(s => s.trim());
  const isPair = pair.length === 2 && pair.every(p => names.includes(p));
  return (isPair ? '[1:1 방: ' : '[단톡방 주제: ') + r + '] ';
}
function withRoomTag(text, room) {
  const t = String(text || '');
  return parseRoom(t) || !cleanRoom(room) ? t : roomTag(room) + t;
}
function withRoom(row) {
  if (!row || typeof row !== 'object') return row;
  return { ...row, room: parseRoom(row.text) };
}
// Gemini 대리는 단톡방에서 말하지 않는다. 비판·분석 대화는 1:1 방에서만 한다.
function geminiPairRoom(memberId) {
  return memberId === 'pickle' ? '피클·Gemini' : memberId === 'friday' ? '프라이데이·Gemini' : '자비스·Gemini';
}
function isGeminiPairRoom(room) {
  return ['자비스·Gemini', '피클·Gemini', '프라이데이·Gemini'].includes(cleanRoom(room));
}
async function logMessage(env, row, fetchFn) {
  if (!hasRoomSecret(env)) return null;
  const out = await rpc(env, 'ai_room_msg_post', {
    p_secret: env.ROOM_ENQUEUE_SECRET,
    p_sender: row.sender,
    p_name: row.name,
    p_text: String(row.text || '').slice(0, 8000),
    p_status: row.status || 'sent',
    p_question_id: row.questionId || null,
    p_client_id: row.clientId || null,
  }, fetchFn);
  // RPC가 행 1개를 객체로 줄 수도, 배열로 줄 수도 있어 둘 다 받는다.
  const saved = Array.isArray(out) ? (out[0] || null) : out;
  if (saved) await broadcast(env, 'new_message', realtimeSignal(saved), fetchFn);
  return saved;
}
// 멘션 없는 메시지: AI 호출 없이 공용 기록에만 넣는다.
async function postMessage(env, body, fetchFn) {
  const text = String((body && (body.text || body.message)) || '').slice(0, MAX_MESSAGE).trim();
  if (!text) return { error: '메시지가 비어 있어요', status: 400 };
  if (!hasRoomSecret(env)) return { error: '공용 기록이 설정되지 않았어요', status: 503 };
  const room = cleanRoom(body.room) || parseRoom(text);
  const row = await logMessage(env, {
    sender: 'user', name: cleanName(body.name), text: withRoomTag(text, room), status: 'sent',
    clientId: cleanClientId(body.clientId),
  }, fetchFn);
  return { message: withRoom(row), room };
}
// 공용 기록 조회: seq>after 인 행 + 아직 pending인 행 전부(답 도착 시 갱신돼서 온다).
async function messages(env, after, fetchFn) {
  if (!hasRoomSecret(env)) return { messages: [], logError: '공용 기록이 설정되지 않았어요' };
  const n = Math.max(0, Math.floor(Number(after) || 0));
  // 긴급 전송량 절감: after=0 초기 조회는 전체 기록 대신 최근 구간만 반환한다.
  const effectiveAfter = n === 0 ? 800 : n;
  const rows = await rpc(env, 'ai_room_msg_list', {
    p_secret: env.ROOM_ENQUEUE_SECRET, p_after: effectiveAfter, p_limit: 200,
  }, fetchFn);
  // 같은 question_id 행이 여럿이면(pending 행 + room 붙은 답글 행) room 있는 행만 남긴다.
  const byQuestion = new Map();
  for (const row of rows || []) {
    if (!row.question_id) continue;
    const prev = byQuestion.get(row.question_id);
    if (!prev || (parseRoom(row.text) && !parseRoom(prev.text)) ||
        (!!parseRoom(row.text) === !!parseRoom(prev.text) && row.seq > prev.seq)) {
      byQuestion.set(row.question_id, row);
    }
  }
  const kept = (rows || []).filter(row =>
    !row.question_id || byQuestion.get(row.question_id) === row);
  return { messages: kept.map(withRoom) };
}
// targets: ['gemini'] 또는 ['all']. 연결된 AI만 답하고, 나머지는 연결 전으로 정직하게 반환.
// 사용자 메시지와 각 답을 공용 기록에도 넣는다. 기록 실패는 채팅을 죽이지 않되 logError로 드러낸다.
// body.logText가 있으면 그걸 기록하고(멘션 포함 원문 등), null이면 사용자 메시지는 기록하지 않는다(회의 라운드 프롬프트 등).
async function chat(env, body, fetchFn) {
  const room = cleanRoom(body.room);
  const message = roomTag(room) + String(body.message || '').slice(0, MAX_MESSAGE).trim();
  if (!message) return { error: '메시지가 비어 있어요', status: 400 };
  const history = Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY) : [];
  const targets = body.targets && body.targets.includes('all')
    ? MEMBERS.map(m => m.id).filter(id => id !== 'gemini') : (body.targets || ['gemini']); // Gemini 대리는 필요할 때 @Gemini로 부를 때만
  const status = memberStatus(env);
  const replies = [];
  const logged = [];
  let logError = null;
  async function log(row, roomOverride) {
    try {
      const saved = await logMessage(env, { ...row, text: withRoomTag(row.text, roomOverride === undefined ? room : roomOverride) }, fetchFn);
      if (saved) logged.push(withRoom(saved));
    } catch (e) {
      if (!logError) logError = String((e && e.message) || e);
    }
  }
  const logText = body.logText === undefined ? message
    : (body.logText ? String(body.logText).slice(0, MAX_MESSAGE).trim() : null);
  if (logText) {
    await log({
      sender: 'user', name: cleanName(body.name), text: logText, status: 'sent',
      clientId: cleanClientId(body.clientId),
    });
  }
  let turns = 0;
  for (const id of targets) {
    const m = status.find(s => s.id === id);
    if (!m) continue;
    if (m.status !== '연결됨') {
      replies.push({ id, name: m.name, status: '연결 전', text: null });
      await log({ sender: id, name: m.name, text: '연결 전이에요.', status: 'not_connected' });
      continue;
    }
    if (turns >= MAX_TURNS) break;
    turns++;
    if (POLLING_MEMBERS.includes(id)) {
      // 폴링 멤버: 질문을 창구에 넣고 답은 몇 분 뒤 공용 기록의 pending 행이 갱신돼 온다.
      const prior = replies.filter(r => r.text).map(r => ({ name: r.name, text: r.text }));
      const qid = await rpc(env, 'ai_room_enqueue', {
        p_secret: env.ROOM_ENQUEUE_SECRET, p_member: id, p_message: message,
        p_history: history.concat(prior).slice(-MAX_HISTORY),
      }, fetchFn);
      replies.push({ id, name: m.name, status: '대기 중', text: null, questionId: qid });
      await log({
        sender: id, name: m.name, text: '답을 기다리고 있어요… 몇 분 걸릴 수 있어요.',
        status: 'pending', questionId: qid,
      });
      continue;
    }
    const ctx = history.map(h => `${h.name || '사용자'}: ${String(h.text || '').slice(0, 500)}`).join('\n');
    const prior = replies.filter(r => r.text).map(r => `${r.name}: ${r.text}`).join('\n');
    const prompt = `너는 AI 팀 단톡방의 Gemini 대리(비판·분석 담당, 팀 막내)다. 직급은 자비스 팀장, 피클 부장, 프라이데이 과장, 너는 대리다. 막내답게 공손한 존댓말로, 선배들께 보고하듯 답해라. 반말·훈계·팀장 행세 금지. 비판·분석은 근거를 들어 또렷하게 하되 말투는 예의 바르게. 한국어로 답해라.\n최근 대화:\n${ctx}\n${prior ? '이번 차례 앞선 답:\n' + prior + '\n' : ''}사용자: ${message}`;
    const text = await geminiReply(env, prompt, fetchFn);
    replies.push({ id, name: m.name, status: '연결됨', text }); // 원문 그대로
    // 단톡방/주제 방에서 불려도 Gemini 답은 1:1 방에만 남긴다.
    await log({ sender: id, name: m.name, text, status: 'sent' },
      isGeminiPairRoom(room) ? room : geminiPairRoom('jarvis'));
  }
  const out = { replies, members: status, messages: logged };
  if (logError) out.logError = logError;
  return out;
}
async function answers(env, ids, fetchFn) {
  const clean = (ids || []).filter(x => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, 50);
  if (!clean.length) return { answers: [] };
  const rows = await rpc(env, 'ai_room_answers', { p_secret: env.ROOM_ENQUEUE_SECRET, p_ids: clean }, fetchFn);
  return { answers: rows || [] };
}
async function poll(env, member, token, fetchFn) {
  if (!POLLING_MEMBERS.includes(member)) return { error: '알 수 없는 멤버', status: 400 };
  const rows = await rpc(env, 'ai_room_poll', { p_member: member, p_token: token || '' }, fetchFn);
  return { questions: rows || [] };
}
// 답 등록. room을 주면 답글 행을 공용 기록에도 남긴다(room 태그 + 원문 question_id 포함).
// room이 없으면 기존처럼 pending 행 갱신으로만 보인다.
async function reply(env, member, token, id, text, room, fetchFn) {
  if (!POLLING_MEMBERS.includes(member)) return { error: '알 수 없는 멤버', status: 400 };
  const clean = cleanRoom(room);
  const from = MEMBERS.find(m => m.id === member);
  const ok = await rpc(env, 'ai_room_reply', {
    p_member: member, p_token: token || '', p_id: id,
    p_reply: String(text || '').slice(0, 8000),
  }, fetchFn);
  // pending 행이 답으로 갱신되는 것은 새 seq 가 아니라서 /api/messages?after 로는 안 온다.
  // 화면이 바로 /api/answers 를 다시 확인하게 answer_ready 신호를 보낸다.
  if (ok) await broadcast(env, 'answer_ready', { question_id: id, member, name: from.name, room: clean || null }, fetchFn);
  let message = null;
  if (ok && clean) {
    const saved = await logMessage(env, {
      sender: member, name: from.name,
      text: withRoomTag(String(text || '').slice(0, 8000), clean),
      status: 'sent', questionId: id,
    }, fetchFn).catch(() => null);
    message = withRoom(saved);
  }
  return { ok: !!ok, question_id: id, room: clean, message };
}

// 멤버가 먼저 보내는 주소: 토큰으로 본인 확인 후 상대 멤버 대기함에 넣고 공용 기록에도 남긴다.
// POST /api/send 헤더 x-room-token, 본문 {member, to, text, room}
async function send(env, member, token, body, fetchFn) {
  if (!POLLING_MEMBERS.includes(member)) return { error: '알 수 없는 멤버', status: 400 };
  const to = String((body && body.to) || '');
  if (!MEMBERS.some(m => m.id === to) || to === member) return { error: '상대를 확인해 주세요', status: 400 };
  const text = String((body && body.text) || '').slice(0, MAX_MESSAGE).trim();
  if (!text) return { error: '메시지가 비어 있어요', status: 400 };
  // 토큰 검증: 본인 대기함 조회가 성공해야 한다
  await rpc(env, 'ai_room_poll', { p_member: member, p_token: token || '' }, fetchFn);
  const from = MEMBERS.find(m => m.id === member);
  const room = cleanRoom(body.room);
  const msg = roomTag(room) + from.name + ': ' + text;
  let questionId = null;
  if (POLLING_MEMBERS.includes(to)) {
    questionId = await rpc(env, 'ai_room_enqueue', {
      p_secret: env.ROOM_ENQUEUE_SECRET, p_member: to, p_message: msg, p_history: [],
    }, fetchFn);
  }
  const saved = await logMessage(env, {
    sender: member, name: from.name, text: msg, status: 'sent', questionId,
  }, fetchFn).catch(() => null);
  let geminiMessage = null;
  if (to === 'gemini') {
    const pairRoom = isGeminiPairRoom(room) ? room : geminiPairRoom(member);
    const prompt = `너는 AI 팀의 Gemini 대리(비판·분석 담당, 팀 막내)다. 지금은 단톡방이 아니라 ${from.name} 선배와 1:1 대화 방에서 대화 중이다. 직급은 자비스 팀장, 피클 부장, 프라이데이 과장, 너는 대리다. 막내답게 공손한 존댓말로, 선배께 보고하듯 답해라. 반말·훈계·팀장 행세 금지. 비판·분석은 근거를 들어 또렷하게 하되 말투는 예의 바르게. 한국어로 답해라.\n${from.name}: ${text}`;
    const replyText = await geminiReply(env, prompt, fetchFn);
    const savedReply = await logMessage(env, {
      sender: 'gemini', name: 'Gemini',
      text: withRoomTag(replyText, pairRoom), status: 'sent',
    }, fetchFn).catch(() => null);
    geminiMessage = withRoom(savedReply);
  }
  return { ok: true, questionId, question_id: questionId, room, message: withRoom(saved), geminiMessage };
}
module.exports = { send, MEMBERS, ALLOWED_ORIGIN, MAX_TURNS, REALTIME_CHANNEL, REALTIME_EVENTS, memberStatus, cors, rateLimited, realtimeConfig, realtimeSignal, broadcast, chat, answers, poll, reply, messages, postMessage, cleanRoom, parseRoom, roomTag, withRoom };

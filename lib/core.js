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

function memberStatus(env) {
  const hasKey = !!(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim());
  const hasRoom = !!(env.ROOM_ENQUEUE_SECRET && env.ROOM_ENQUEUE_SECRET.trim());
  return MEMBERS.map(m => ({ id: m.id, name: m.name, role: m.role,
    status: m.id === 'gemini' ? (hasKey ? '연결됨' : '연결 전')
      : POLLING_MEMBERS.includes(m.id) ? (hasRoom ? '연결됨' : '연결 전') : '연결 전' }));
}
async function rpc(env, fn, args, fetchFn = fetch) {
  const r = await fetchFn(`${env.SUPABASE_URL || SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
      apikey: env.SUPABASE_ANON_KEY || SUPABASE_ANON_KEY,
      Authorization: 'Bearer ' + (env.SUPABASE_ANON_KEY || SUPABASE_ANON_KEY) },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error('창구 HTTP ' + r.status);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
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
// targets: ['gemini'] 또는 ['all']. 연결된 AI만 답하고, 나머지는 연결 전으로 정직하게 반환.
async function chat(env, body, fetchFn) {
  const message = String(body.message || '').slice(0, MAX_MESSAGE).trim();
  if (!message) return { error: '메시지가 비어 있어요', status: 400 };
  const history = Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY) : [];
  const targets = body.targets && body.targets.includes('all')
    ? MEMBERS.map(m => m.id) : (body.targets || ['gemini']);
  const status = memberStatus(env);
  const replies = [];
  let turns = 0;
  for (const id of targets) {
    const m = status.find(s => s.id === id);
    if (!m) continue;
    if (m.status !== '연결됨') { replies.push({ id, name: m.name, status: '연결 전', text: null }); continue; }
    if (turns >= MAX_TURNS) break;
    turns++;
    if (POLLING_MEMBERS.includes(id)) {
      // 폴링 멤버: 질문을 창구에 넣고 답은 몇 분 뒤 화면이 /api/answers로 가져간다.
      const prior = replies.filter(r => r.text).map(r => ({ name: r.name, text: r.text }));
      const qid = await rpc(env, 'ai_room_enqueue', {
        p_secret: env.ROOM_ENQUEUE_SECRET, p_member: id, p_message: message,
        p_history: history.concat(prior).slice(-MAX_HISTORY),
      }, fetchFn);
      replies.push({ id, name: m.name, status: '대기 중', text: null, questionId: qid });
      continue;
    }
    const ctx = history.map(h => `${h.name || '사용자'}: ${String(h.text || '').slice(0, 500)}`).join('\n');
    const prior = replies.filter(r => r.text).map(r => `${r.name}: ${r.text}`).join('\n');
    const prompt = `너는 AI 팀 단톡방의 Gemini(비판·분석 담당)다. 한국어로 답해라.\n최근 대화:\n${ctx}\n${prior ? '이번 차례 앞선 답:\n' + prior + '\n' : ''}사용자: ${message}`;
    const text = await geminiReply(env, prompt, fetchFn);
    replies.push({ id, name: m.name, status: '연결됨', text }); // 원문 그대로
  }
  return { replies, members: status };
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
async function reply(env, member, token, id, text, fetchFn) {
  if (!POLLING_MEMBERS.includes(member)) return { error: '알 수 없는 멤버', status: 400 };
  const ok = await rpc(env, 'ai_room_reply', {
    p_member: member, p_token: token || '', p_id: id,
    p_reply: String(text || '').slice(0, 8000),
  }, fetchFn);
  return { ok: !!ok };
}
module.exports = { MEMBERS, ALLOWED_ORIGIN, MAX_TURNS, memberStatus, cors, rateLimited, chat, answers, poll, reply };

// AI 팀 단톡방 백엔드 — Cloudflare Workers 포팅
// 기존 Vercel 서버리스 API(api/*.js + lib/core.js)와 같은 경로·헤더·응답 형식으로 동작한다.
// 핵심 로직(memberStatus, rateLimited, realtimeConfig, chat, answers, poll, reply,
// messages, postMessage, send)은 lib/core.js 를 그대로 재사용한다.
//   - import 는 nodejs_compat 플래그 + wrangler 의 esbuild 번들(CJS→ESM 기본 import)로 처리된다.
//   - 비밀값은 절대 코드·wrangler.toml 에 넣지 않고 env(GEMINI_API_KEY, ROOM_ENQUEUE_SECRET 등)로만 받는다.
//   - SUPABASE_URL / SUPABASE_ANON_KEY / GEMINI_MODEL 은 선택이며, 없으면 core.js 기본값을 쓴다.
import core from './lib/core.js';

const ALLOWED_ORIGIN = core.ALLOWED_ORIGIN; // 'https://chanai.kro.kr'
// Vercel upload.js 와 같은 50MB 상한. 다만 Cloudflare Workers 무료 플랜은
// 요청 본문 100MB · 메모리 128MB 라서, 50MB 파일(JSON base64 약 67MB)은 메모리 상한에
// 아슬아슬하다. 화면에서 큰 파일은 20~25MB 이하로 줄이는 것을 권장한다(CLOUDFLARE.md 참고).
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

// ---------------------------------------------------------------------------
// CORS — 기존 두 패턴을 그대로 유지한다.
//  1) 화면·공간용(status·chat·messages·answers·realtime-config·upload):
//     chanai.kro.kr 오리진과 오리진 없는 요청(공간 서버)만 허용, 그 외 403.
//  2) 폴링 멤버 창구용(poll·reply·send): Access-Control-Allow-Origin: * (토큰 인증).
// 헤더 목록에는 실제로 쓰는 x-room-token 까지 포함한다.
// ---------------------------------------------------------------------------
function corsBlock(request) {
  const origin = request.headers.get('origin');
  const headers = new Headers();
  const ok = origin === ALLOWED_ORIGIN || !origin;
  if (origin === ALLOWED_ORIGIN) {
    headers.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    headers.set('Vary', 'Origin');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, x-room-token');
  return { ok, headers };
}

function openCors(methods) {
  const headers = new Headers();
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', methods);
  headers.set('Access-Control-Allow-Headers', 'Content-Type, x-room-token');
  return headers;
}

function json(obj, status, headers) {
  const h = new Headers(headers || undefined);
  if (!h.has('Content-Type')) h.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(obj), { status: status || 200, headers: h });
}

function noContent(headers) {
  return new Response(null, { status: 204, headers });
}

// Vercel 의 req.body 파싱과 동일한 역할. 빈 본문은 {} 로 취급한다.
async function readJson(request) {
  const text = await request.text();
  if (!text) return { body: {} };
  try {
    const v = JSON.parse(text);
    return { body: v && typeof v === 'object' ? v : {} };
  } catch (e) {
    return { error: '요청 본문이 올바른 JSON이 아니에요' };
  }
}

// IP rate limit 키: Cloudflare 가 실제 접속 IP 를 넣어 주는 cf-connecting-ip 를 먼저 쓰고,
// 없으면 Vercel 과 같은 x-forwarded-for 첫 값으로 넘어간다.
function clientIp(request) {
  const cf = request.headers.get('cf-connecting-ip');
  if (cf && cf.trim()) return cf.trim();
  const xff = request.headers.get('x-forwarded-for') || '';
  return xff.split(',')[0].trim() || 'unknown';
}

const RATE_LIMIT_ERROR = '요청이 너무 많아요. 잠시 뒤에 다시 해주세요.';

// ---------------------------------------------------------------------------
// 업로드 — Vercel 의 Buffer 대신 Web 표준(atob + Uint8Array)으로 디코딩한다.
// ---------------------------------------------------------------------------
function base64ByteLength(clean) {
  if (!clean.length) return 0;
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

function base64ToBytes(clean) {
  const binary = atob(clean);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function handleUpload(request, env, c) {
  const ip = clientIp(request);
  if (core.rateLimited(ip)) return json({ error: RATE_LIMIT_ERROR }, 429, c.headers);
  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, 400, c.headers);
  const body = parsed.body;
  try {
    const fileName = String(body.fileName || 'file').replace(/[^\w.\-가-힣 ]/g, '_').slice(0, 120) || 'file';
    const mime = String(body.mime || 'application/octet-stream').slice(0, 100);
    // 디코딩 전에 base64 길이로 원본 바이트 수를 먼저 어림해, 한도를 넘는 파일은
    // 메모리를 잡기 전에 413 으로 거절한다(Workers 메모리 128MB 보호).
    const clean = String(body.dataBase64 || '').replace(/\s+/g, '');
    if (!clean.length) return json({ error: '파일이 비어 있어요.' }, 400, c.headers);
    if (base64ByteLength(clean) > MAX_UPLOAD_BYTES) {
      return json({ error: '파일은 50MB까지 올릴 수 있어요.' }, 413, c.headers);
    }
    let data;
    try {
      data = base64ToBytes(clean);
    } catch (e) {
      return json({ error: '파일 데이터(base64)를 읽지 못했어요.' }, 400, c.headers);
    }
    if (!data.length) return json({ error: '파일이 비어 있어요.' }, 400, c.headers);
    if (data.length > MAX_UPLOAD_BYTES) {
      return json({ error: '파일은 50MB까지 올릴 수 있어요.' }, 413, c.headers);
    }
    const cfg = core.realtimeConfig(env); // 공개 Supabase URL·anon 공개 키(기본값 또는 env)
    const supabaseUrl = cfg.url;
    const supabaseAnonKey = cfg.anonKey;
    const ext = (fileName.match(/\.[A-Za-z0-9]{1,10}$/) || [''])[0];
    const path = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext;
    const up = await fetch(`${supabaseUrl}/storage/v1/object/ai-room-files/${path}`, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: 'Bearer ' + supabaseAnonKey,
        'Content-Type': mime,
        'x-upsert': 'false',
      },
      body: data, // Uint8Array 그대로 전송(Web 표준 BodyInit)
    });
    if (!up.ok) return json({ error: '업로드 실패 HTTP ' + up.status }, 502, c.headers);
    const url = `${supabaseUrl}/storage/v1/object/public/ai-room-files/${path}`;
    const kb = Math.max(1, Math.round(data.length / 1024));
    const out = await core.postMessage(env, {
      name: body.name, clientId: body.clientId, room: body.room,
      text: '📎 ' + fileName + ' (' + kb + 'KB)\n' + url,
    });
    return json({ url, room: out.room || null, message: out.message || null }, 200, c.headers);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502, c.headers);
  }
}

// ---------------------------------------------------------------------------
// 라우터 — 경로별 동작은 api/*.js 9개 파일과 1:1로 맞춘다.
// ---------------------------------------------------------------------------
async function handleRequest(request, env) {
  const url = new URL(request.url);
  let path = url.pathname;
  if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '');
  const method = request.method.toUpperCase();

  // 폴링 멤버 창구 3개(poll·reply·send): ACAO * , 오리진 검사 없음.
  if (path === '/api/poll') {
    const headers = openCors('GET, OPTIONS');
    if (method === 'OPTIONS') return noContent(headers);
    if (method !== 'GET') return json({ error: 'GET만 허용' }, 405, headers);
    try {
      const out = await core.poll(env, url.searchParams.get('member') ?? undefined, request.headers.get('x-room-token') ?? undefined);
      return json(out, out.status || 200, headers);
    } catch (e) {
      return json({ error: '인증 실패 또는 창구 오류' }, 401, headers);
    }
  }

  if (path === '/api/reply') {
    const headers = openCors('POST, OPTIONS');
    if (method === 'OPTIONS') return noContent(headers);
    if (method !== 'POST') return json({ error: 'POST만 허용' }, 405, headers);
    const parsed = await readJson(request);
    if (parsed.error) return json({ error: parsed.error }, 400, headers);
    try {
      const b = parsed.body || {};
      const out = await core.reply(env, b.member, request.headers.get('x-room-token') ?? undefined, b.id, b.text, b.room);
      return json(out, out.status || 200, headers);
    } catch (e) {
      return json({ error: '인증 실패 또는 창구 오류' }, 401, headers);
    }
  }

  if (path === '/api/send') {
    const headers = openCors('POST, OPTIONS');
    if (method === 'OPTIONS') return noContent(headers);
    if (method !== 'POST') return json({ error: 'POST만 허용' }, 405, headers);
    const parsed = await readJson(request);
    if (parsed.error) return json({ error: parsed.error }, 400, headers);
    try {
      const body = parsed.body || {};
      const out = await core.send(env, body.member, request.headers.get('x-room-token') ?? undefined, body);
      return json(out, out.status || 200, headers);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502, headers);
    }
  }

  // 아래 경로들은 모두 chanai.kro.kr(또는 오리진 없음)만 허용한다.
  const c = corsBlock(request);
  if (!c.ok) return json({ error: '허용되지 않은 오리진' }, 403, c.headers);

  if (path === '/api/status') {
    if (method === 'OPTIONS') return noContent(c.headers);
    // 기존 status.js 처럼 메서드 제한 없이 200 (OPTIONS 만 204).
    return json({ members: core.memberStatus(env) }, 200, c.headers);
  }

  if (path === '/api/realtime-config') {
    if (method === 'OPTIONS') return noContent(c.headers);
    if (method !== 'GET') return json({ error: 'GET만 허용' }, 405, c.headers);
    return json(core.realtimeConfig(env), 200, c.headers);
  }

  if (path === '/api/answers') {
    if (method === 'OPTIONS') return noContent(c.headers);
    if (method !== 'GET') return json({ error: 'GET만 허용' }, 405, c.headers);
    try {
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean);
      return json(await core.answers(env, ids), 200, c.headers);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502, c.headers);
    }
  }

  if (path === '/api/chat') {
    if (method === 'OPTIONS') return noContent(c.headers);
    if (method !== 'POST') return json({ error: 'POST만 허용' }, 405, c.headers);
    const ip = clientIp(request);
    if (core.rateLimited(ip)) return json({ error: RATE_LIMIT_ERROR }, 429, c.headers);
    const parsed = await readJson(request);
    if (parsed.error) return json({ error: parsed.error }, 400, c.headers);
    try {
      const out = await core.chat(env, parsed.body || {});
      return json(out, out.status || 200, c.headers);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502, c.headers);
    }
  }

  if (path === '/api/messages') {
    if (method === 'OPTIONS') return noContent(c.headers);
    try {
      if (method === 'GET') {
        const after = url.searchParams.get('after') || 0;
        return json(await core.messages(env, after), 200, c.headers);
      }
      if (method === 'POST') {
        const ip = clientIp(request);
        if (core.rateLimited(ip)) return json({ error: RATE_LIMIT_ERROR }, 429, c.headers);
        const parsed = await readJson(request);
        if (parsed.error) return json({ error: parsed.error }, 400, c.headers);
        const out = await core.postMessage(env, parsed.body || {});
        return json(out, out.status || 200, c.headers);
      }
      return json({ error: 'GET 또는 POST만 허용' }, 405, c.headers);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502, c.headers);
    }
  }

  if (path === '/api/upload') {
    if (method === 'OPTIONS') return noContent(c.headers);
    if (method !== 'POST') return json({ error: 'POST만 허용' }, 405, c.headers);
    return handleUpload(request, env, c);
  }

  return json({ error: 'Not Found' }, 404, c.headers);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env || {});
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500, new Headers());
    }
  },
};

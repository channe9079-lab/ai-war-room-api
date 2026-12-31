// worker.js 단위 테스트 — `node --test test/worker.test.mjs` 로 실행.
// package.json 에 "type": "module" 을 넣으면 기존 Vercel api/*.js(CommonJS)가 깨지므로,
// 임시 폴더에 worker.js 를 worker.mjs 로 복사하고 lib/core.js 를 함께 두어 불러온다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(path.join(tmpdir(), 'ai-war-room-worker-'));
mkdirSync(path.join(work, 'lib'), { recursive: true });
copyFileSync(path.join(root, 'worker.js'), path.join(work, 'worker.mjs'));
copyFileSync(path.join(root, 'lib', 'core.js'), path.join(work, 'lib', 'core.js'));
const worker = (await import(pathToFileURL(path.join(work, 'worker.mjs')).href)).default;

const ORIGIN = 'https://chanai.kro.kr';
const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function req(pathname, { method = 'GET', origin, headers = {}, body, ip } = {}) {
  const h = new Headers(headers);
  if (origin) h.set('Origin', origin);
  if (ip) h.set('cf-connecting-ip', ip);
  let payload;
  if (body !== undefined) {
    h.set('Content-Type', 'application/json');
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request('https://ai-war-room-api.example.workers.dev' + pathname, { method, headers: h, body: payload });
}
async function call(request, env = {}) {
  const res = await worker.fetch(request, env, {});
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  return { res, data, text };
}
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

test('OPTIONS preflight (허용 오리진) → 204 + CORS 헤더', async () => {
  const { res } = await call(req('/api/status', { method: 'OPTIONS', origin: ORIGIN }));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(res.headers.get('Vary'), 'Origin');
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
  assert.match(res.headers.get('Access-Control-Allow-Headers'), /x-room-token/i);
});

test('GET /api/status — env 없음 → 4명 모두 연결 전', async () => {
  const { res, data } = await call(req('/api/status'));
  assert.equal(res.status, 200);
  assert.equal(data.members.length, 4);
  assert.deepEqual(data.members.map(m => m.id), ['jarvis', 'gemini', 'friday', 'pickle']);
  assert.ok(data.members.every(m => m.status === '연결 전'));
});

test('GET /api/status — 키 설정 시 연결됨', async () => {
  const { data } = await call(req('/api/status', { origin: ORIGIN }), { GEMINI_API_KEY: 'k', ROOM_ENQUEUE_SECRET: 's' });
  assert.ok(data.members.every(m => m.status === '연결됨'));
});

test('GET /api/realtime-config — 공개 설정만, 비밀값 없음', async () => {
  const { res, data, text } = await call(req('/api/realtime-config'), { ROOM_ENQUEUE_SECRET: 'super-secret-value' });
  assert.equal(res.status, 200);
  assert.equal(data.enabled, true);
  assert.equal(data.provider, 'supabase-realtime');
  assert.equal(data.mode, 'broadcast');
  assert.equal(data.channel, 'ai-room-live');
  assert.ok(Array.isArray(data.events) && data.events.includes('new_message'));
  assert.match(data.wsUrl, /^wss:\/\//);
  assert.ok(data.anonKey);
  assert.ok(!text.includes('super-secret-value'));
  assert.ok(!('secret' in data) && !('service_role' in data));
});

test('404 없는 경로', async () => {
  const { res, data } = await call(req('/api/unknown', { origin: ORIGIN }));
  assert.equal(res.status, 404);
  assert.ok(data.error);
});

test('403 허용되지 않은 오리진', async () => {
  const { res, data } = await call(req('/api/status', { origin: 'https://evil.example' }));
  assert.equal(res.status, 403);
  assert.equal(data.error, '허용되지 않은 오리진');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
});

test('405 메서드 제한', async () => {
  const a = await call(req('/api/chat', { method: 'PUT', origin: ORIGIN }));
  assert.equal(a.res.status, 405);
  assert.equal(a.data.error, 'POST만 허용');
  const b = await call(req('/api/realtime-config', { method: 'POST', origin: ORIGIN }));
  assert.equal(b.res.status, 405);
  assert.equal(b.data.error, 'GET만 허용');
  const c = await call(req('/api/messages', { method: 'DELETE', origin: ORIGIN }));
  assert.equal(c.res.status, 405);
  assert.equal(c.data.error, 'GET 또는 POST만 허용');
});

test('poll·reply·send 는 ACAO * (토큰 인증 창구)', async () => {
  const opt = await call(req('/api/send', { method: 'OPTIONS', origin: 'https://anywhere.example' }));
  assert.equal(opt.res.status, 204);
  assert.equal(opt.res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(opt.res.headers.get('Access-Control-Allow-Headers'), /x-room-token/i);
  assert.equal(opt.res.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');

  const poll = await call(req('/api/poll', { method: 'GET', origin: 'https://anywhere.example' }));
  assert.equal(poll.res.status, 400);
  assert.equal(poll.data.error, '알 수 없는 멤버');
  assert.equal(poll.res.headers.get('Access-Control-Allow-Origin'), '*');

  const getSend = await call(req('/api/send', { method: 'GET' }));
  assert.equal(getSend.res.status, 405);
});

test('GET /api/messages — mock fetch 로 RPC 호출·room 파싱·중복 question_id 정리 확인', async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes('/rest/v1/rpc/ai_room_msg_list')) {
      return jsonResponse([
        { seq: 10, id: 'a', sender: 'user', name: '병찬', text: '안녕', status: 'sent', question_id: null, created_at: 't10' },
        { seq: 11, id: 'b', sender: 'pickle', name: '피클', text: '답을 기다리고 있어요…', status: 'pending', question_id: '11111111-1111-1111-1111-111111111111' },
        { seq: 12, id: 'c', sender: 'pickle', name: '피클', text: '[단톡방 주제: 개발] 답', status: 'sent', question_id: '11111111-1111-1111-1111-111111111111' },
        { seq: 13, id: 'd', sender: 'user', name: '병찬', text: '[1:1 방: 피클·Gemini] 비밀', status: 'sent', question_id: null, created_at: 't13' },
      ]);
    }
    throw new Error('unexpected fetch ' + url);
  };
  const env = { ROOM_ENQUEUE_SECRET: 'test-secret' };
  const { res, data } = await call(req('/api/messages?after=5', { origin: ORIGIN }), env);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/ai_room_msg_list$/);
  assert.deepEqual(calls[0].body, { p_secret: 'test-secret', p_after: 5, p_limit: 200 });
  assert.equal(calls[0].init.headers.apikey, calls[0].init.headers.Authorization.replace('Bearer ', ''));
  assert.equal(data.messages.length, 3); // pending 행(11)은 room 붙은 답글(12)로 교체
  assert.deepEqual(data.messages.map(m => m.room), [null, '개발', '피클·Gemini']);

  // after=0 초기 조회는 긴급 절감(effectiveAfter=800)
  calls.length = 0;
  const r0 = await call(req('/api/messages?after=0', { origin: ORIGIN }), env);
  assert.equal(r0.res.status, 200);
  assert.equal(calls[0].body.p_after, 800);
});

test('GET /api/messages — ROOM_ENQUEUE_SECRET 없으면 빈 기록 + logError', async () => {
  const { res, data } = await call(req('/api/messages', { origin: ORIGIN }));
  assert.equal(res.status, 200);
  assert.deepEqual(data.messages, []);
  assert.ok(data.logError);
});

test('POST /api/messages — rate limit 21번째 429', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('/rest/v1/rpc/ai_room_msg_post')) {
      return jsonResponse({ seq: 99, id: 'm', sender: 'user', name: '병찬', text: 'hi', status: 'sent', question_id: null, created_at: 't' });
    }
    if (String(url).includes('/realtime/v1/api/broadcast')) {
      return new Response('{}', { status: 202 });
    }
    throw new Error('unexpected fetch ' + url);
  };
  const env = { ROOM_ENQUEUE_SECRET: 's' };
  let last;
  for (let i = 0; i < 21; i++) {
    last = await call(req('/api/messages', { method: 'POST', origin: ORIGIN, ip: '10.0.0.99', body: { name: '병찬', text: 'hi' } }), env);
    if (i < 20) assert.equal(last.res.status, 200, `요청 ${i + 1} 은 통과해야 함`);
  }
  assert.equal(last.res.status, 429);
  assert.equal(last.data.error, '요청이 너무 많아요. 잠시 뒤에 다시 해주세요.');
});

test('POST /api/upload — Uint8Array 디코딩·Storage 업로드·기록 메시지', async () => {
  const seen = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/storage/v1/object/ai-room-files/')) {
      seen.upload = init;
      return new Response('{}', { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/ai_room_msg_post')) {
      const b = JSON.parse(init.body);
      seen.post = b;
      return jsonResponse({ seq: 7, id: 'f', sender: 'user', name: b.p_name, text: b.p_text, status: 'sent', question_id: null, created_at: 't' });
    }
    if (u.includes('/realtime/v1/api/broadcast')) return new Response('{}', { status: 202 });
    throw new Error('unexpected fetch ' + u);
  };
  const payload = Buffer.from('hello world').toString('base64');
  const { res, data } = await call(req('/api/upload', {
    method: 'POST', origin: ORIGIN, ip: '10.0.0.55',
    body: { name: '병찬', fileName: '메모.txt', mime: 'text/plain', dataBase64: payload, room: '개발' },
  }), { ROOM_ENQUEUE_SECRET: 's' });
  assert.equal(res.status, 200);
  assert.match(data.url, /\/storage\/v1\/object\/public\/ai-room-files\/\d+-[a-z0-9]+\.txt$/);
  assert.ok(seen.upload.body instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(seen.upload.body), 'hello world');
  assert.equal(seen.upload.headers['Content-Type'], 'text/plain');
  assert.equal(data.room, '개발');
  assert.match(seen.post.p_text, /^\[단톡방 주제: 개발\] 📎 메모\.txt \(1KB\)\n/);

  // 빈 파일 → 400, 너무 큰 파일(base64 길이 사전 검사) → 413
  const empty = await call(req('/api/upload', { method: 'POST', origin: ORIGIN, ip: '10.0.0.56', body: { fileName: 'a.txt', dataBase64: '' } }), { ROOM_ENQUEUE_SECRET: 's' });
  assert.equal(empty.res.status, 400);
  assert.equal(empty.data.error, '파일이 비어 있어요.');
  globalThis.fetch = async () => { throw new Error('호출되면 안 됨'); };
  const huge = await call(req('/api/upload', { method: 'POST', origin: ORIGIN, ip: '10.0.0.57', body: { fileName: 'big.bin', dataBase64: 'A'.repeat(70 * 1024 * 1024) } }), { ROOM_ENQUEUE_SECRET: 's' });
  assert.equal(huge.res.status, 413);
  assert.equal(huge.data.error, '파일은 50MB까지 올릴 수 있어요.');
});

test('잘못된 JSON 본문 → 400', async () => {
  const { res } = await call(req('/api/chat', { method: 'POST', origin: ORIGIN, ip: '10.0.0.77', body: '{bad json' }));
  assert.equal(res.status, 400);
});

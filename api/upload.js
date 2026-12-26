// 파일 업로드: POST {name,fileName,mime,dataBase64,clientId,room} -> Supabase Storage(ai-room-files)에 올리고
// 공용 기록에 파일 링크 메시지를 남긴다(room을 주면 그 방 태그와 함께 저장). 최대 50MB.
const { cors, rateLimited, postMessage } = require('../lib/core');
const SUPABASE_URL = 'https://xtnrcqnwgnboobfvvghw.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh0bnJjcW53Z25ib29iZnZ2Z2h3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcxMzkwMzYsImV4cCI6MjExMjcxNTAzNn0.eHcJ6gXqZxhRPUq1CizQagjiN2wecltBWXFPI6mvKY8';
module.exports = async (req, res) => {
  if (!cors(req, res)) return res.status(403).json({ error: '허용되지 않은 오리진' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 허용' });
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown';
  if (rateLimited(ip)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 뒤에 다시 해주세요.' });
  try {
    const body = req.body || {};
    const fileName = String(body.fileName || 'file').replace(/[^\w.\-가-힣 ]/g, '_').slice(0, 120) || 'file';
    const mime = String(body.mime || 'application/octet-stream').slice(0, 100);
    const data = Buffer.from(String(body.dataBase64 || ''), 'base64');
    if (!data.length) return res.status(400).json({ error: '파일이 비어 있어요.' });
    if (data.length > 50 * 1024 * 1024) return res.status(413).json({ error: '파일은 50MB까지 올릴 수 있어요.' });
    const ext = (fileName.match(/\.[A-Za-z0-9]{1,10}$/) || [''])[0];
    const path = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext;
    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/ai-room-files/${path}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': mime, 'x-upsert': 'false' },
      body: data,
    });
    if (!up.ok) return res.status(502).json({ error: '업로드 실패 HTTP ' + up.status });
    const url = `${SUPABASE_URL}/storage/v1/object/public/ai-room-files/${path}`;
    const kb = Math.max(1, Math.round(data.length / 1024));
    const out = await postMessage(process.env, {
      name: body.name, clientId: body.clientId, room: body.room,
      text: '📎 ' + fileName + ' (' + kb + 'KB)\n' + url,
    });
    return res.status(200).json({ url, room: out.room || null, message: out.message || null });
  } catch (e) { return res.status(502).json({ error: String(e.message || e) }); }
};
module.exports.config = { api: { bodyParser: { sizeLimit: '70mb' } } };

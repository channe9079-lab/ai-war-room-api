// 공용 대화 기록: GET ?after=seq 조회(각 행에 room 필드 포함),
// POST {name,text,clientId,room} 멘션 없는 메시지 기록(room은 태그로 저장).
// CORS는 chanai 오리진과 오리진 없는 요청(공간 서버)만 허용한다(cors 공통 패턴).
const { cors, rateLimited, messages, postMessage } = require('../lib/core');
module.exports = async (req, res) => {
  if (!cors(req, res)) return res.status(403).json({ error: '허용되지 않은 오리진' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  try {
    if (req.method === 'GET') {
      const after = (req.query && req.query.after) || 0;
      return res.status(200).json(await messages(process.env, after));
    }
    if (req.method === 'POST') {
      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown';
      if (rateLimited(ip)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 뒤에 다시 해주세요.' });
      const out = await postMessage(process.env, req.body || {});
      return res.status(out.status || 200).json(out);
    }
    return res.status(405).json({ error: 'GET 또는 POST만 허용' });
  } catch (e) { return res.status(502).json({ error: String(e.message || e) }); }
};

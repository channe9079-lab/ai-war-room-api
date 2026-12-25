// 화면 전용: 폴링 멤버 답 도착 확인. ?ids=uuid,uuid
const { cors, answers } = require('../lib/core');
module.exports = async (req, res) => {
  if (!cors(req, res)) return res.status(403).json({ error: '허용되지 않은 오리진' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET만 허용' });
  try {
    const ids = String(req.query.ids || '').split(',').filter(Boolean);
    return res.status(200).json(await answers(process.env, ids));
  } catch (e) { return res.status(502).json({ error: String(e.message || e) }); }
};

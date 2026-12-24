const { cors, rateLimited, chat } = require('../lib/core');
module.exports = async (req, res) => {
  if (!cors(req, res)) return res.status(403).json({ error: '허용되지 않은 오리진' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 허용' });
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown';
  if (rateLimited(ip)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 뒤에 다시 해주세요.' });
  try {
    const out = await chat(process.env, req.body || {});
    return res.status(out.status || 200).json(out);
  } catch (e) { return res.status(502).json({ error: String(e.message || e) }); }
};

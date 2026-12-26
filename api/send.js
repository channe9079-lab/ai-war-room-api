const { send } = require('../lib/core');
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-room-token');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 허용' });
  try {
    const body = req.body || {};
    const out = await send(process.env, body.member, req.headers['x-room-token'], body);
    return res.status(out.status || 200).json(out);
  } catch (e) { return res.status(502).json({ error: String(e.message || e) }); }
};

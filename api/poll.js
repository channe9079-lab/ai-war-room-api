// 피클·프라이데이 전용: 대기 질문 조회. 헤더 x-room-token 인증.
const { poll } = require('../lib/core');
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-room-token');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET만 허용' });
  try {
    const out = await poll(process.env, req.query.member, req.headers['x-room-token']);
    return res.status(out.status || 200).json(out);
  } catch (e) { return res.status(401).json({ error: '인증 실패 또는 창구 오류' }); }
};

// 피클·프라이데이 전용: 답 등록. 헤더 x-room-token 인증, 본문 {member,id,text,room}.
// room을 주면 답글 행이 공용 기록에 room 태그 + 원문 question_id와 함께 저장된다.
const { reply } = require('../lib/core');
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-room-token');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 허용' });
  try {
    const b = req.body || {};
    const out = await reply(process.env, b.member, req.headers['x-room-token'], b.id, b.text, b.room);
    return res.status(out.status || 200).json(out);
  } catch (e) { return res.status(401).json({ error: '인증 실패 또는 창구 오류' }); }
};

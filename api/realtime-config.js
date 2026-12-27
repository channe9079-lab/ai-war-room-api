// 화면 전용: 실시간 웹소켓(Supabase Realtime Broadcast) 공개 설정.
// 공개 URL·anon 키(공개 키)·채널 이름만 내려준다. service_role 키·ROOM_ENQUEUE_SECRET 는 절대 넣지 않는다.
const { cors, realtimeConfig } = require('../lib/core');
module.exports = (req, res) => {
  if (!cors(req, res)) return res.status(403).json({ error: '허용되지 않은 오리진' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET만 허용' });
  return res.status(200).json(realtimeConfig(process.env));
};

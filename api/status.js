const { cors, memberStatus } = require('../lib/core');
module.exports = (req, res) => {
  if (!cors(req, res)) return res.status(403).json({ error: '허용되지 않은 오리진' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  return res.status(200).json({ members: memberStatus(process.env) });
};

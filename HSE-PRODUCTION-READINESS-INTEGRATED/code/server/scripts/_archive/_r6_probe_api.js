const jwt = require('jsonwebtoken');
const crypto = require('crypto');
process.env.JWT_SECRET; if (!JWT_SECRET) { throw new Error('JWT_SECRET 未设置，拒绝运行'); }
const token = jwt.sign({ id: 1, username: 'admin', role: 'admin', realName: '管理员', type: 'access' }, JWT_SECRET, { expiresIn: '2h', jwtid: crypto.randomUUID() });

(async () => {
  const targets = [
    'http://localhost:5888/api/hse/assessment-monthly/cycles?page=1&page_size=100&sort_by=created_at&sort_order=desc',
    'http://localhost:5888/api/hse/assessment-monthly/deductions?cycleId=24&status=approved',
  ];
  for (const url of targets) {
    try {
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
      const txt = await res.text();
      console.log('STATUS', res.status, 'URL', url.replace(/^.*\/api/, '/api'));
      console.log('  body-head:', txt.slice(0, 400));
      console.log('---');
    } catch (e) {
      console.log('FETCH-ERR', url.replace(/^.*\/api/, '/api'), e.message);
      console.log('---');
    }
  }
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });

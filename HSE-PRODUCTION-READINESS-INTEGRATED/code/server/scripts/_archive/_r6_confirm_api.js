const jwt = require('jsonwebtoken');
const crypto = require('crypto');
process.env.JWT_SECRET; if (!JWT_SECRET) { throw new Error('JWT_SECRET 未设置，拒绝运行'); }
const token = jwt.sign({ id: 1, username: 'admin', role: 'admin', realName: '管理员', type: 'access' }, JWT_SECRET, { expiresIn: '2h', jwtid: crypto.randomUUID() });

(async () => {
  const res = await fetch('http://localhost:5888/api/import/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ fileRecordId: 385 }),
  });
  const txt = await res.text();
  console.log('CONFIRM status=', res.status);
  console.log('CONFIRM body=', txt.slice(0, 2000));
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });

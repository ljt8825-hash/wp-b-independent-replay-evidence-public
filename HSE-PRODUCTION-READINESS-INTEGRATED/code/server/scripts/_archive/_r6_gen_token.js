const jwt = require('jsonwebtoken');
const crypto = require('crypto');
process.env.JWT_SECRET; if (!JWT_SECRET) { throw new Error('JWT_SECRET 未设置，拒绝运行'); }
const payload = { id: 1, username: 'admin', role: 'admin', realName: '管理员', type: 'access' };
const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '12h', jwtid: crypto.randomUUID() });
console.log(token);

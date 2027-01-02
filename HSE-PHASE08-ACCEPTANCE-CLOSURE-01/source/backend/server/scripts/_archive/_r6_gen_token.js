const jwt = require('jsonwebtoken');
const crypto = require('crypto');
function requireJwtSecret() {
  const raw = process.env.JWT_SECRET;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('JWT_SECRET 未设置或为空，拒绝运行（fail-closed）');
  }
  if (/__REQUIRED_|please_change_this|change[-_]?me|placeholder|^<.*>$/i.test(raw.trim())) {
    throw new Error('JWT_SECRET 为占位符，拒绝运行（fail-closed）');
  }
  return raw;
}
const JWT_SECRET = requireJwtSecret();
const payload = { id: 1, username: 'admin', role: 'admin', realName: '管理员', type: 'access' };
const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '12h', jwtid: crypto.randomUUID() });
console.log(token);

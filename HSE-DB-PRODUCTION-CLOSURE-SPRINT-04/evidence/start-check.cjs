const http = require('http');
const path = require('path');
const base = process.env.S04_WT;
const app = require(path.join(base, 'server', 'app'));
const { pool } = require(path.join(base, 'server', 'config', 'db'));
const server = app.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  function get(p) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => resolve({ status: res.statusCode, body: b.slice(0, 200) }));
      });
      req.on('error', reject);
      req.end();
    });
  }
  try {
    const health = await get('/api/health');
    const unauth = await get('/api/mobile/v1/roster');
    const unauth2 = await get('/api/mobile/v1/patrol/meta');
    console.log(JSON.stringify({ started: true, port, healthStatus: health.status, unauthRoster: unauth.status, unauthPatrolMeta: unauth2.status }));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.close();
    await pool.end();
  }
});
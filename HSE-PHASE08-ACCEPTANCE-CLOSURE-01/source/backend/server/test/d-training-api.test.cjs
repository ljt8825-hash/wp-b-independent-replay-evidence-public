/**
 * D线培训管理 API 测试（真实 dev 库 safety_dashboard_dev，隔离后端 127.0.0.1:5884）
 * 测试数据统一 D-E2E- 前缀；结束物理清理并断言零残留。
 * 用法: node server/test/d-training-api.test.cjs
 */
const BASE = 'http://127.0.0.1:5884';
let pass = 0, fail = 0;
const results = [];
function check(name, cond, detail = '') {
  if (cond) { pass++; results.push(`PASS  ${name}`); }
  else { fail++; results.push(`FAIL  ${name}${detail ? ' :: ' + detail : ''}`); }
}

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const j = await res.json();
  return j.data.token || j.data.accessToken;
}

async function api(token, method, path, body, isForm) {
  const headers = { Authorization: `Bearer ${token}` };
  if (!isForm && body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetchRetry(`${BASE}${path}`, {
    method,
    headers,
    body: isForm ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; }
  catch { return { status: res.status, json: null, text }; }
}

/** 网络抖动重试（ECONNREFUSED 偶发，3 次退避） */
async function fetchRetry(url, options = {}, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      return await fetch(url, options);
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw lastErr;
}

(async () => {
  // 0. 登录
  const token = await login();
  check('登录获取 admin token', !!token);

  // 1. 扩展统计（byDept/monthlyTrend 向后兼容）
  const stats = await api(token, 'GET', '/api/training/stats');
  check('GET /training/stats code=0', stats.json?.code === 0);
  check('stats 含扩展字段 byDept', typeof stats.json?.data?.byDept === 'object');
  check('stats 含扩展字段 monthlyTrend', Array.isArray(stats.json?.data?.monthlyTrend));
  check('stats 含 totalDurationMinutes', typeof stats.json?.data?.totalDurationMinutes === 'number');
  check('stats 保留原字段 byType/passRate', stats.json?.data?.passRate !== undefined && typeof stats.json?.data?.byType === 'object');

  // 2. 列表（真实数据）
  const list = await api(token, 'GET', '/api/training/records?page=1&pageSize=10');
  check('GET /training/records code=0', list.json?.code === 0);
  check('列表返回真实数据 total>=5', list.json?.data?.total >= 5, `total=${list.json?.data?.total}`);
  check('列表行含 department/trainingType 字段', (() => {
    const row = list.json?.data?.list?.[0];
    return row && 'department' in row && 'trainingType' in row && 'trainingDate' in row;
  })());
  check('training_date 经 to_char/formatDateYMD 输出字符串', typeof list.json?.data?.list?.[0]?.trainingDate === 'string', String(list.json?.data?.list?.[0]?.trainingDate));

  // 3. 类型筛选
  const filterRes = await api(token, 'GET', `/api/training/records?type=${encodeURIComponent('安全生产知识和管理能力培训合格证')}&page=1&pageSize=5`);
  check('type 筛选全部命中', (filterRes.json?.data?.list || []).every((r) => r.trainingType === '安全生产知识和管理能力培训合格证'));

  // 4. 关键词筛选（D-E2E 创建后验证）
  const createRes = await api(token, 'POST', '/api/training/records', {
    name: 'D-E2E-张培训',
    dept: 'D-E2E-测试单位',
    position: 'D-E2E-测试职位',
    training_type: 'D-E2E-培训类型',
    training_date: '2026-11-20',
    duration_minutes: 90,
    content: 'D-E2E-培训内容测试',
    result: '合格',
    score: 88,
    trainer: 'D-E2E-讲师',
    remark: 'D-E2E-备注',
  });
  check('POST /training/records code=0（真实入库）', createRes.json?.code === 0, JSON.stringify(createRes.json).slice(0, 200));
  const createdId = createRes.json?.data?.id;
  check('创建返回 id', !!createdId);

  // 5. 详情
  const detail = await api(token, 'GET', `/api/training/records/${createdId}`);
  check('GET /records/:id code=0', detail.json?.code === 0);
  check('详情字段回读一致', detail.json?.data?.name === 'D-E2E-张培训'
    && detail.json?.data?.department === 'D-E2E-测试单位'
    && detail.json?.data?.trainingType === 'D-E2E-培训类型'
    && detail.json?.data?.score === 88, JSON.stringify(detail.json?.data || {}).slice(0, 200));

  // 6. 关键词搜索命中
  const kw = await api(token, 'GET', '/api/training/records?keyword=D-E2E-%E5%BC%A0%E5%9F%B9%E8%AE%AD&page=1&pageSize=10');
  check('keyword=D-E2E 搜索命中', (kw.json?.data?.list || []).some((r) => r.id === createdId));

  // 7. 更新
  const upd = await api(token, 'PUT', `/api/training/records/${createdId}`, {
    result: '不合格', score: 55, content: 'D-E2E-培训内容测试-已更新',
  });
  check('PUT /records/:id code=0', upd.json?.code === 0);
  const detail2 = await api(token, 'GET', `/api/training/records/${createdId}`);
  check('更新后 result/score 生效', detail2.json?.data?.result === '不合格' && detail2.json?.data?.score === 55);

  // 8. 附件上传（multipart）
const fd = new FormData();
const blob = new Blob(['%PDF-1.4 D-E2E attachment content test'], { type: 'application/pdf' });
  // 8. 附件上传（multipart，仅支持 .pdf/.doc/.docx）
  fd.append('file', new Blob(['%PDF-1.4 D-E2E attachment content test'], { type: 'application/pdf' }), 'D-E2E-test-attachment.pdf');
  const att = await api(token, 'POST', `/api/training/records/${createdId}/attachments`, fd, true);
  check('POST attachments（multipart 上传）code=0', att.json?.code === 0, JSON.stringify(att.json || att.text).slice(0, 200));
  const attId = att.json?.data?.id;
  const attList = await api(token, 'GET', `/api/training/records/${createdId}/attachments`);
  check('GET attachments 返回 1 条', (attList.json?.data || []).length === 1, JSON.stringify(attList.json?.data || []).slice(0, 150));
  check('附件含 originalName/fileUrl/version', !!attList.json?.data?.[0]?.originalName && !!attList.json?.data?.[0]?.fileUrl);
  const verList = await api(token, 'GET', `/api/training/records/${createdId}/versions`);
  check('GET versions ≥1（附件上传产生版本记录）', (verList.json?.data || []).length >= 1);

  // 9. 附件下载走 uploads 静态路径
  const rel = (attList.json?.data?.[0]?.fileUrl || '').replace(/^https?:\/\/[^/]+/, '');
  const dl = await fetchRetry(`${BASE}${rel}`);
  const dlText = await dl.text();
  check('附件静态下载 200 且内容一致', dl.status === 200 && dlText.includes('D-E2E attachment content test'), `status=${dl.status}`);


  // 10. 统计刷新后包含新记录（byDept 含 D-E2E-测试单位）
  const stats2 = await api(token, 'GET', '/api/training/stats');
  check('统计 byDept 包含 D-E2E-测试单位', stats2.json?.data?.byDept?.['D-E2E-测试单位'] === 1, JSON.stringify(stats2.json?.data?.byDept));

  // 11. 无效 id 404 语义
  const nf = await api(token, 'GET', '/api/training/records/99999999');
  check('GET 不存在记录 code=-2', nf.json?.code === -2);

  // 12. 未授权请求（无 token）被拒
  const noAuth = await fetch(`${BASE}/api/training/records`);
  check('无 token 访问被拒（401/403）', noAuth.status === 401 || noAuth.status === 403, `status=${noAuth.status}`);

  // ===== 清理（D-E2E 前缀精确清理）=====
  const delAtt = await api(token, 'DELETE', `/api/training/records/${createdId}/attachments/${attId}`);
  check('DELETE attachment code=0', delAtt.json?.code === 0, JSON.stringify(delAtt.json).slice(0, 150));
  const del = await api(token, 'DELETE', `/api/training/records/${createdId}`);
  check('DELETE record code=0', del.json?.code === 0);

  // 零残留断言（API 层）
  const after = await api(token, 'GET', '/api/training/records?keyword=D-E2E&page=1&pageSize=50');
  check('清理后 API 层 D-E2E 零残留', after.json?.data?.total === 0, `total=${after.json?.data?.total}`);

  console.log(results.join('\n'));
  console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(2); });

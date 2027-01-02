/**
 * LINE D 风险地图路由单元测试：验证登录态操作人注入与角色门槛。
 * 完全 mock service / auth，不连库、不启动服务。
 */
jest.mock('../middleware/auth', () => ({
  requireRole: jest.fn(() => (req, res, next) => next()),
}));

jest.mock('../services/riskMapService', () => ({
  getPoints: jest.fn(),
  getPointDetail: jest.fn(),
  saveCoordinates: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { requireRole } = require('../middleware/auth');
const service = require('../services/riskMapService');
const router = require('../routes/risk-control/risk-map');
// requireRole 在模块加载时即被调用；clearAllMocks 会抹掉该记录，这里先快照
const ROLE_GUARD_CALLS = requireRole.mock.calls.slice();

function buildApp(user) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = user;
    next();
  });
  app.use('/', router);
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  requireRole.mockImplementation(() => (req, res, next) => next());
  service.getPoints.mockResolvedValue({ __t: 'json', payload: { list: [], total: 0 } });
  service.getPointDetail.mockResolvedValue({ __t: 'json', payload: { id: 11 } });
  service.saveCoordinates.mockResolvedValue({ __t: 'json', payload: { id: 11 } });
});

describe('风险地图路由', () => {
  test('GET /points 原样转发查询参数', async () => {
    const app = buildApp({ username: 'viewer', role: 'grid_inspector' });
    const res = await request(app).get('/points?level=一级&locationStatus=unlocated');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(service.getPoints).toHaveBeenCalledWith(
      expect.objectContaining({ level: '一级', locationStatus: 'unlocated' }),
    );
  });

  test('GET /points/:id 转发真实 ID', async () => {
    const app = buildApp({ username: 'viewer' });
    const res = await request(app).get('/points/11');
    expect(res.status).toBe(200);
    expect(service.getPointDetail).toHaveBeenCalledWith('11');
  });

  test('坐标补录写入端要求 admin/hse_manager 角色', async () => {
    await request(buildApp({ username: 'manager' }))
      .post('/points/11/coordinates')
      .send({ lat: 37, lng: 116, changeSummary: '现场核查' });
    expect(ROLE_GUARD_CALLS).toContainEqual(['admin', 'hse_manager']);
  });

  test('操作人只取登录态 req.user，不接受请求体伪造的 changedBy/operator', async () => {
    const app = buildApp({ username: 'dev_operator', realName: '开发人员' });
    const res = await request(app)
      .post('/points/11/coordinates')
      .send({
        lat: 37.5,
        lng: 116.5,
        changeSummary: '现场核查补录',
        changedBy: '伪造者',
        operator: '伪造者',
      });
    expect(res.status).toBe(200);
    expect(service.saveCoordinates).toHaveBeenCalledWith(
      '11',
      expect.objectContaining({
        lat: 37.5,
        lng: 116.5,
        changeSummary: '现场核查补录',
        operator: 'dev_operator',
      }),
    );
    expect(JSON.stringify(service.saveCoordinates.mock.calls[0][1])).not.toContain('伪造者');
  });

  test('缺少登录用户时操作人为空，由 service 校验拦截', async () => {
    const app = buildApp(undefined);
    await request(app)
      .post('/points/11/coordinates')
      .send({ lat: 37, lng: 116, changeSummary: '现场核查' });
    expect(service.saveCoordinates).toHaveBeenCalledWith(
      '11',
      expect.objectContaining({ operator: '' }),
    );
  });
});

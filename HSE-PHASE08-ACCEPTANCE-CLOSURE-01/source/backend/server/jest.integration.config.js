/**
 * 普通 integration 测试 Jest 配置（显式开启：npm run test:integration 或 ALLOW_INTEGRATION_TESTS=true）。
 *
 * 设计约束：
 * - 只收集真实非 unit 集成测试：排除 .unit.test.js、r03-pg 目录（13 个专属库文件）与 standalone 自定义脚本。
 *   当前应恰好收集与 jest.config.js 交集为 0 的非 unit 集成集合（动态集合相等校验见 scripts/check-jest-collection.cjs）。
 * - globalSetup 二次 fail-closed 门控不被绕过：仅连本地回环 test_* 专用隔离测试库（拒绝 safety_dashboard），
 *   必须显式设置 ALLOW_INTEGRATION_TESTS=true、NODE_ENV=test 且 DB_NAME 等一致。
 *
 * 非覆写环境缺省值：仅在干净 shell 未提供时补齐加载 server 所需的最小值，
 * 绝不覆盖 DB_NAME/DB_DATABASE/R03_TEST_PG_DBNAME/DB_USER/DB_HOST/DB_PORT，
 * 也绝不设置 ALLOW_INTEGRATION_TESTS 或放宽 integration-gate 门控。
 */
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
}
if (!process.env.JWT_REFRESH_SECRET) {
  process.env.JWT_REFRESH_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
}
if (!process.env.DB_PASSWORD) {
  process.env.DB_PASSWORD = 'local-trust-nonempty-placeholder';
}
module.exports = {
  testEnvironment: 'node',
  rootDir: '.',
  testMatch: [
    '**/__tests__/*.test.js',
    '**/__tests__/e2e/*.test.js',
    '**/tests/**/*.test.js',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '\\.unit\\.test\\.js$',
    '/__tests__/r03-pg/',
    '\\.standalone\\.test\\.js$',
  ],
  globalSetup: '<rootDir>/scripts/jest-integration-gate-setup.cjs',
  testTimeout: 60000,
  maxWorkers: 1,
};

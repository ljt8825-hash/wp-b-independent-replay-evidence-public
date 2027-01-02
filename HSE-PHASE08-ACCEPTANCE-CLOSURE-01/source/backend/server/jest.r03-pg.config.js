/**
 * r03-pg 专属隔离库集成测试专用 Jest 配置（恰好收集 __tests__/r03-pg/ 下 13 个目标文件，合计 98 用例）。
 *
 * 安全说明：
 * - globalSetup 在任何 worker 启动前执行 fail-closed 门控（仅允许回环 test_* 隔离库，拒绝 safety_dashboard）。
 * - 本配置仅用于专属库测试：绝不用普通集成配置收集 r03-pg 目录。
 * - 多组并行请使用 scripts/run-r03-pg-suite.cjs（G1–G9 固定分组 + 每子进程 --runInBand + 组内串行 + 组级门控）。
 */
module.exports = {
  testEnvironment: 'node',
  rootDir: '.',
  testMatch: [
    '**/__tests__/r03-pg/*.test.js',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
  ],
  setupFiles: ['<rootDir>/test/r03PgSetup.js'],
  globalSetup: '<rootDir>/scripts/jest-integration-gate-setup.cjs',
  testTimeout: 60000,
  maxWorkers: 1,
  verbose: true,
};

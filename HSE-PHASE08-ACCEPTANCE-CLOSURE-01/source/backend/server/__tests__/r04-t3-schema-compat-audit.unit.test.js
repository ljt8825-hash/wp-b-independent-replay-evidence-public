'use strict';

/**
 * T3 数据结构兼容性 — 静态审计与 status 工具纯单元测试（绝不连接任何数据库）
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  buildAudit,
  generateAudit,
  extractJsTokens,
  analyzeLiteralOrSqlText,
  buildLineIndex,
  isTestOnlyFile,
  CORE_TABLES,
} = require('../scripts/audit-t3-schema-compat.cjs');
const {
  runStatus,
  main: statusMain,
} = require('../scripts/check-t3-schema-status.cjs');

const SERVER_DIR = path.resolve(__dirname, '..');
const WORKTREE_ROOT = path.resolve(SERVER_DIR, '..');
const AUDIT_JSON_PATH = path.join(SERVER_DIR, 'db', 'audit', 't3-schema-compat-audit.json');
const AUDIT_SCRIPT_PATH = path.join(SERVER_DIR, 'scripts', 'audit-t3-schema-compat.cjs');
const STATUS_SCRIPT_PATH = path.join(SERVER_DIR, 'scripts', 'check-t3-schema-status.cjs');
const SQL_DRAFT_PATH = path.join(SERVER_DIR, 'db', 'audit', 't3-prod-readonly-check-draft.sql');

function readRepoFile(rel) {
  return fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
}

function sortedUnique(nums) {
  return [...new Set(nums)].sort((a, b) => a - b);
}

function cleanChildEnv(extra = {}) {
  return {
    ...process.env,
    TEMP: 'D:/hse-temp-cache/temp',
    TMP: 'D:/hse-temp-cache/temp',
    ...extra,
  };
}

describe('T3 静态审计 JSON 确定性再生成与结构', () => {
  test('committed JSON 与 buildAudit()/generateAudit() 实时生成结果 deepStrictEqual，且无时间戳', () => {
    const committed = JSON.parse(fs.readFileSync(AUDIT_JSON_PATH, 'utf8'));
    const regenerated = buildAudit({ rootDir: WORKTREE_ROOT });
    const viaAlias = generateAudit({ rootDir: WORKTREE_ROOT });

    expect(regenerated).toEqual(committed);
    expect(viaAlias).toEqual(committed);
    expect(JSON.stringify(viaAlias)).toBe(JSON.stringify(committed));
    expect(committed.determinism.containsTimestamps).toBe(false);
    expect(committed).not.toHaveProperty('generatedAt');
    expect(committed).not.toHaveProperty('timestamp');
  }, 60000);

  test('CLI 默认 stdout 精确输出 JSON.stringify(result, null, 2)，--out 文件字节一致', () => {
    const expectedText = fs.readFileSync(AUDIT_JSON_PATH, 'utf8');
    const res = spawnSync(process.execPath, [AUDIT_SCRIPT_PATH], {
      cwd: WORKTREE_ROOT,
      env: cleanChildEnv(),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 32 * 1024 * 1024,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(expectedText);
    expect(JSON.parse(res.stdout)).toEqual(JSON.parse(expectedText));
  }, 60000);

  test('occurrences 结构、refType/codeCategory 枚举与排序规则正确，含 runtime-static 与 test-only', () => {
    const audit = JSON.parse(fs.readFileSync(AUDIT_JSON_PATH, 'utf8'));
    expect(Array.isArray(audit.occurrences)).toBe(true);
    expect(audit.occurrences.length).toBeGreaterThan(0);

    const categories = new Set(audit.occurrences.map((o) => o.codeCategory));
    expect(categories.has('runtime-static')).toBe(true);
    expect(categories.has('test-only')).toBe(true);

    for (const o of audit.occurrences) {
      expect(CORE_TABLES.concat([
        'training_activity_records', 'employee_import_pending', 'hse_import_pending',
        'over_age_personnel', 'personnel',
      ])).toContain(o.table);
      expect(['column', 'table', 'join']).toContain(o.refType);
      expect(['runtime-static', 'runtime-dynamic', 'test-only']).toContain(o.codeCategory);
      expect(typeof o.file).toBe('string');
      expect(path.isAbsolute(o.file)).toBe(false);
      expect(o.file).not.toContain('\\');
      expect(Number.isInteger(o.line)).toBe(true);
      expect(o.line).toBeGreaterThanOrEqual(1);
      expect(typeof o.sqlSnippet).toBe('string');
      expect(o.sqlSnippet).not.toMatch(/[\r\n]/);
      if (o.refType === 'column') {
        expect(o.attribution).toBeDefined();
      }
    }

    const cmpPrimary = (a, b) => {
      for (const k of ['table', 'column', 'file', 'line']) {
        const va = a[k] == null ? '' : a[k];
        const vb = b[k] == null ? '' : b[k];
        if (va < vb) return -1;
        if (va > vb) return 1;
      }
      return 0;
    };
    for (let i = 1; i < audit.occurrences.length; i++) {
      expect(cmpPrimary(audit.occurrences[i - 1], audit.occurrences[i])).toBeLessThanOrEqual(0);
    }
  });
});

describe('attachmentService.js / activityService.js 的 employee/users SQL 引用与精确行号', () => {
  const audit = JSON.parse(fs.readFileSync(AUDIT_JSON_PATH, 'utf8'));

  test.each([
    {
      file: 'server/services/attachmentService.js',
      expectedEmpLine: 62,
      expectedUserLine: 61,
    },
    {
      file: 'server/services/activityService.js',
      expectedEmpLine: 521,
      expectedUserLine: 477,
    },
  ])('$file 捕获 employee.department 与 users.department 且行号落在正确 SQL 语句上', ({ file, expectedEmpLine, expectedUserLine }) => {
    const src = readRepoFile(file);
    const lines = src.split('\n');

    const empOccs = audit.occurrences.filter((o) =>
      o.table === 'employee' && o.column === 'department' && o.file === file &&
      o.refType === 'column' && o.codeCategory === 'runtime-static'
    );
    const userOccs = audit.occurrences.filter((o) =>
      o.table === 'users' && o.column === 'department' && o.file === file &&
      o.refType === 'column' && o.codeCategory === 'runtime-static'
    );

    expect(empOccs.length).toBeGreaterThan(0);
    expect(userOccs.length).toBeGreaterThan(0);

    const empLines = sortedUnique(empOccs.map((o) => o.line));
    const userLines = sortedUnique(userOccs.map((o) => o.line));
    expect(empLines).toContain(expectedEmpLine);
    expect(userLines).toContain(expectedUserLine);

    // 读源码对应行验证行号确实落在引用 department 的目标表 SQL 语句上
    for (const o of empOccs) {
      expect(lines[o.line - 1]).toMatch(/\bSELECT\b.*\bdepartment\b.*\bFROM\s+public\.employee\b/i);
    }
    for (const o of userOccs) {
      expect(lines[o.line - 1]).toMatch(/\bSELECT\b.*\bdepartment\b.*\bFROM\s+public\.users\b/i);
    }

    // 源文件静态扫描期望行集合与捕获集合完全一致（无漏报、无误报）
    const sourceEmpSqlLines = sortedUnique(lines
      .map((l, i) => ({ l, n: i + 1 }))
      .filter((x) => /\bSELECT\b.*\bdepartment\b.*\bFROM\s+public\.employee\b/i.test(x.l))
      .map((x) => x.n));
    expect(empLines).toEqual(sourceEmpSqlLines);

    // employee.department 同时具有 test-only 引用
    const testOnlyEmpDept = audit.occurrences.filter((o) =>
      o.table === 'employee' && o.column === 'department' && o.codeCategory === 'test-only'
    );
    expect(testOnlyEmpDept.length).toBeGreaterThan(0);
  });

  test('两个重点服务中所有涉及 employee/users 的直接 SQL 查询及其列均被完整列出', () => {
    const q = audit.serviceSqlQueries;
    const attEmp = q.find((x) => x.file === 'server/services/attachmentService.js' && x.line === 62);
    const attUser = q.find((x) => x.file === 'server/services/attachmentService.js' && x.line === 61);
    const actEmp = q.find((x) => x.file === 'server/services/activityService.js' && x.line === 521);
    const actUser = q.find((x) => x.file === 'server/services/activityService.js' && x.line === 477);

    for (const entry of [attEmp, attUser, actEmp, actUser]) expect(entry).toBeTruthy();

    const colsOf = (entry, table) =>
      entry.columns.filter((c) => c.table === table).map((c) => c.column).sort();

    expect(colsOf(attEmp, 'employee')).toEqual(['department', 'id', 'is_deleted']);
    expect(colsOf(attUser, 'users')).toEqual(['department', 'id']);
    expect(colsOf(actEmp, 'employee')).toEqual(['department', 'employee_code', 'id', 'is_deleted', 'name']);
    expect(colsOf(actUser, 'users')).toEqual(['department', 'id']);

    // 常量 SQL 调用点追踪
    expect(attEmp.constantName).toBe('EMPLOYEE_INDUCTION_SELECT_SQL');
    expect(attEmp.usedAtLines).toEqual([458]);
    expect(attUser.constantName).toBe('USER_DEPARTMENT_SELECT_SQL');
    expect(attUser.usedAtLines).toEqual([108, 485]);
    expect(actEmp.queryCallLine || actEmp.usedAtLines[0]).toBe(520);
  });
});

describe('migrationGuarantees 与入职日期候选列结论', () => {
  const audit = JSON.parse(fs.readFileSync(AUDIT_JSON_PATH, 'utf8'));
  const mg = audit.migrationGuarantees;

  test('migrationGuarantees 字段结构完整，productionVerified/inferredFromLocalTestDb 恒 false', () => {
    expect(mg).toBeTruthy();
    expect(mg.productionVerified).toBe(false);
    expect(mg.inferredFromLocalTestDb).toBe(false);
    expect(Array.isArray(mg.scannedSqlFiles)).toBe(true);

    for (const t of ['employee', 'users', 'employee_assignment', 'hse_org_unit']) {
      expect(mg.tables[t]).toBeTruthy();
      const cols = mg.tables[t].columns;
      expect(cols).toBeTruthy();
      expect(Object.keys(cols).length).toBeGreaterThan(0);
      for (const info of Object.values(cols)) {
        expect(typeof info.guaranteedByVersionedSql).toBe('boolean');
        expect(Array.isArray(info.creatingOrAlteringFiles)).toBe(true);
        expect(Array.isArray(info.creatingOrAlteringOccurrences)).toBe(true);
        expect(info.productionVerified).toBe(false);
        expect(info.inferredFromLocalTestDb).toBe(false);
        expect(info.guaranteedByVersionedSql).toBe(info.creatingOrAlteringOccurrences.length > 0);
        const filesFromOccs = [...new Set(info.creatingOrAlteringOccurrences.map((x) => x.file))].sort();
        expect(info.creatingOrAlteringFiles).toEqual(filesFromOccs);
      }
    }
  });

  test('R03 001 与 005 迁移文件不创建/不修改四张目标表（四表标记全 false）', () => {
    const files = mg.r03MigrationsFiles;
    for (const rel of [
      'server/db/migrations/001_r03_core_tables.sql',
      'server/db/migrations/005_r04_t0b_pkg4_attachment_gc.sql',
    ]) {
      expect(files[rel]).toBeTruthy();
      expect(files[rel].employee).toBe(false);
      expect(files[rel].users).toBe(false);
      expect(files[rel].employee_assignment).toBe(false);
      expect(files[rel].hse_org_unit).toBe(false);
      expect(files[rel].anyTargetTableCreatedOrAltered).toBe(false);
    }
    expect(mg.r03MigrationsTouchTargetTables).toEqual({
      employee: false,
      employee_assignment: false,
      hse_org_unit: false,
      users: false,
    });
  });

  test('employee.department 迁移保证结论与真实扫描结果一致（当前扫描为无 CREATE/ADD 保证）', () => {
    const dep = mg.tables.employee.columns.department;
    expect(dep.guaranteedByVersionedSql).toBe(false);
    expect(dep.creatingOrAlteringFiles).toEqual([]);
    expect(dep.creatingOrAlteringOccurrences).toEqual([]);
    expect(dep.productionVerified).toBe(false);
    expect(dep.inferredFromLocalTestDb).toBe(false);
    expect(audit.keyFindings.employeeDepartment.guaranteedByVersionedSql).toBe(false);
    expect(audit.keyFindings.employeeDepartment.productionVerified).toBe(false);

    // users.department 与 employee.department 区分
    expect(mg.tables.users.columns.department.productionVerified).toBe(false);
  });

  test('入职日期候选列区分 employee 物理列与 training_activity_records 快照列', () => {
    const h = audit.hireDateColumnAudit;
    expect(h.byTableColumn['employee.hire_date']).toBeTruthy();
    expect(h.byTableColumn['employee.hire_date'].definedInScannedDdl).toBe(false);
    expect(h.byTableColumn['training_activity_records.hire_date_snapshot'].definedInScannedDdl).toBe(true);
    expect(h.byTableColumn['training_activity_records.recruitment_date'].definedInScannedDdl).toBe(false);
    expect(h.byTableColumn['training_activity_records.recruitment_date'].totalOccurrences).toBe(0);
    expect(audit.keyFindings.hireDateCandidates.recruitmentDateTotalOccurrences).toBe(0);
    expect(audit.keyFindings.hireDateCandidates.employeeColumnsWithRuntimeDirectSqlReference).toEqual([]);
  });
});

describe('静态扫描器合成用例：别名归属、动态 SQL、test-only 与注释排除', () => {
  function scanSynthetic(relFile, source) {
    const lineAt = buildLineIndex(source);
    const lex = extractJsTokens(source);
    const all = [];
    for (const lit of lex.literals) {
      if (!/\bSELECT\b/i.test(lit.raw)) continue;
      const res = analyzeLiteralOrSqlText({
        raw: lit.raw,
        interpolations: lit.interpolations,
        relFile,
        sourceKind: 'js-string-literal',
        lineAt,
        fileBaseOffset: lit.contentStart,
        codeCategory: isTestOnlyFile(relFile) ? 'test-only' : 'runtime-static',
      });
      all.push(...res.occurrences);
    }
    return all;
  }

  test('带别名多行模板 SQL：explicit-qualified 行号精确，单表动态列位为 runtime-dynamic', () => {
    const src = [
      "const q = `",
      "  SELECT e.department AS dept, u.department AS udept, COUNT(*) AS cnt",
      "  FROM public.employee e",
      "  JOIN public.users u ON u.id = $1",
      "  WHERE e.is_deleted = false AND ${extraWhere}",
      "`;",
    ].join('\n');
    const occs = scanSynthetic('server/services/synthetic-sample.js', src);

    const eDept = occs.find((o) => o.table === 'employee' && o.column === 'department');
    const uDept = occs.find((o) => o.table === 'users' && o.column === 'department');
    expect(eDept).toBeTruthy();
    expect(uDept).toBeTruthy();
    expect(eDept.attribution).toBe('explicit-qualified');
    expect(eDept.line).toBe(2);
    expect(src.split('\n')[eDept.line - 1]).toContain('e.department');
    expect(eDept.codeCategory).toBe('runtime-static');

    // SELECT 输出别名 dept / udept / cnt 不被误当物理列名
    expect(occs.some((o) => o.column === 'dept' || o.column === 'udept' || o.column === 'cnt')).toBe(false);

    // 多表语句的 ${extraWhere} 不乱猜归属到单表（保守策略）
    expect(occs.some((o) => o.codeCategory === 'runtime-dynamic')).toBe(false);

    // 单表语句的动态列位 / 列列表 ${...} 标为 runtime-dynamic 并记录变量表达式
    const singleTableSrc = [
      "const q = `SELECT ${cols} FROM public.employee WHERE department IS NOT NULL AND ${extraWhere}`;",
    ].join('\n');
    const singleOccs = scanSynthetic('server/services/synthetic-single-dynamic.js', singleTableSrc);
    const dyn = singleOccs.filter((o) => o.codeCategory === 'runtime-dynamic');
    expect(dyn.length).toBeGreaterThan(0);
    expect(dyn.every((o) => o.table === 'employee')).toBe(true);
    expect(dyn.some((o) => o.dynamicExpression === 'extraWhere')).toBe(true);
    expect(dyn.some((o) => o.dynamicExpression === 'cols')).toBe(true);
    expect(singleOccs.some((o) => o.column === 'department' && o.codeCategory === 'runtime-static')).toBe(true);
  });

  test('多表语句未限定裸列名不做归属，注释中的 SQL 不捕获，测试路径为 test-only', () => {
    const src = [
      "// const c = 'SELECT department FROM employee'",
      "const q = `SELECT e.department FROM employee e JOIN users u ON u.id = $1 WHERE department = $2`;",
    ].join('\n');
    const multiOccs = scanSynthetic('server/services/synthetic-multi.js', src);
    const deptOccs = multiOccs.filter((o) => o.table === 'employee' && o.column === 'department');
    expect(deptOccs.length).toBe(1);
    expect(deptOccs[0].attribution).toBe('explicit-qualified');

    const testOccs = scanSynthetic('server/__tests__/synthetic-sample.unit.test.js', "const q = 'SELECT department FROM employee';");
    expect(testOccs.length).toBeGreaterThan(0);
    expect(testOccs.every((o) => o.codeCategory === 'test-only')).toBe(true);
  });
});

describe('check-t3-schema-status --status 连接前拒绝与只读约束（spy clientFactory，零真实连接）', () => {
  test.each([
    ['safety_dashboard'],
    ['hse_prod'],
    ['prod_db'],
    ['test-bad-char'],
    ['test_bad-dash'],
  ])('非合规库名 %s 在连接前拒绝：exitCode=2 且 clientFactory 0 调用', async (db) => {
    const clientFactory = jest.fn(() => {
      throw new Error('clientFactory should never be called');
    });
    const res = await runStatus({ status: true, db }, { clientFactory });
    expect(res.exitCode).toBe(2);
    expect(res.result.ok).toBe(false);
    expect(clientFactory).toHaveBeenCalledTimes(0);
  });

  test('未传 --db 时即使设置 process.env.DB_NAME 也不兜底，clientFactory 0 调用', async () => {
    const prevDbName = process.env.DB_NAME;
    process.env.DB_NAME = 'test_hse_t0b_e_schema_01';
    try {
      const clientFactory = jest.fn();
      const res = await runStatus({ status: true }, { clientFactory });
      expect(res.exitCode).toBe(2);
      expect(res.result.error.code).toBe('MISSING_DB');
      expect(clientFactory).toHaveBeenCalledTimes(0);

      const outBuf = [];
      const code = await statusMain(['--status'], {
        clientFactory,
        stdout: (s) => outBuf.push(s),
        stderr: () => {},
      });
      expect(code).toBe(2);
      expect(clientFactory).toHaveBeenCalledTimes(0);
      expect(JSON.parse(outBuf.join('')).error.code).toBe('MISSING_DB');
    } finally {
      if (prevDbName === undefined) delete process.env.DB_NAME;
      else process.env.DB_NAME = prevDbName;
    }
  });

  test('--expect-db 与 --db 不一致在连接前拒绝（含 main 输出纯 JSON）', async () => {
    const clientFactory = jest.fn();
    const res = await runStatus(
      { status: true, db: 'test_alpha', expectDb: 'test_beta' },
      { clientFactory }
    );
    expect(res.exitCode).toBe(2);
    expect(res.result.error.code).toBe('EXPECT_DB_MISMATCH');
    expect(clientFactory).toHaveBeenCalledTimes(0);

    let stdout = '';
    let stderr = '';
    const code = await statusMain(['--status', '--db', 'safety_dashboard'], {
      clientFactory,
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    expect(code).toBe(2);
    expect(clientFactory).toHaveBeenCalledTimes(0);
    expect(JSON.parse(stdout).ok).toBe(false);
    expect(stderr).toContain('safety_dashboard');
  });

  test('子进程运行 --db safety_dashboard：exit 2 且 stdout JSON.parse 成功', () => {
    for (const args of [
      ['scripts/check-t3-schema-status.cjs', '--status', '--db', 'safety_dashboard'],
      ['scripts/check-t3-schema-status.cjs', '--db', 'non_test_db'],
      ['scripts/check-t3-schema-status.cjs', '--status', '--db', 'test_a', '--expect-db', 'test_b'],
    ]) {
      const res = spawnSync(process.execPath, args, {
        cwd: SERVER_DIR,
        env: cleanChildEnv({ DB_NAME: 'safety_dashboard' }),
        encoding: 'utf8',
        timeout: 15000,
      });
      expect(res.status).toBe(2);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.scope).toBe('local-isolated-test-database-only');
      expect(parsed.notEvidenceOfProductionSchema).toBe(true);
      expect(res.stderr.length).toBeGreaterThan(0);
    }
  });

  test('合法 test_ 库名使用 mock client 全流程：仅 SELECT（外加 BEGIN/ROLLBACK）、ROLLBACK 与 end，且不传 password', async () => {
    const queries = [];
    const mockClient = {
      connect: jest.fn(async () => {}),
      end: jest.fn(async () => {}),
      query: jest.fn(async (sql) => {
        queries.push(sql);
        if (sql.includes('current_database()')) return { rows: [{ db_name: 'test_unit_mock' }] };
        if (sql.includes('current_setting')) return { rows: [{ transaction_read_only: 'on' }] };
        if (sql.includes('pg_catalog.pg_class')) {
          return { rows: [{ table_name: 'employee' }, { table_name: 'users' }] };
        }
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              { table_name: 'employee', column_name: 'id', data_type: 'bigint', is_nullable: 'NO', ordinal_position: 1 },
              { table_name: 'employee', column_name: 'department', data_type: 'varchar', is_nullable: 'YES', ordinal_position: 2 },
              { table_name: 'employee', column_name: 'employee_code', data_type: 'varchar', is_nullable: 'YES', ordinal_position: 3 },
              { table_name: 'employee', column_name: 'is_deleted', data_type: 'boolean', is_nullable: 'YES', ordinal_position: 4 },
              { table_name: 'employee', column_name: 'name', data_type: 'varchar', is_nullable: 'YES', ordinal_position: 5 },
              { table_name: 'users', column_name: 'id', data_type: 'integer', is_nullable: 'NO', ordinal_position: 1 },
            ],
          };
        }
        if (sql.includes('to_regclass')) return { rows: [{ schema_migrations_regclass: null }] };
        return { rows: [] };
      }),
    };
    let seenConfig = null;
    const clientFactory = jest.fn((cfg) => {
      seenConfig = cfg;
      return mockClient;
    });

    const res = await runStatus(
      { status: true, db: 'test_unit_mock', expectDb: 'test_unit_mock', port: 55432 },
      { clientFactory }
    );
    expect(res.exitCode).toBe(0);
    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(seenConfig.database).toBe('test_unit_mock');
    expect(Object.prototype.hasOwnProperty.call(seenConfig, 'password')).toBe(false);
    expect(res.result.readOnly).toBe(true);
    expect(res.result.scope).toBe('local-isolated-test-database-only');
    expect(res.result.notEvidenceOfProductionSchema).toBe(true);

    for (const sql of queries) {
      expect(sql).toMatch(/^(SELECT|BEGIN TRANSACTION READ ONLY|ROLLBACK)\b/i);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)\b/i);
    }
    expect(queries[queries.length - 1]).toBe('ROLLBACK');
    expect(mockClient.end).toHaveBeenCalledTimes(1);

    expect(res.result.tables.employee.exists).toBe(true);
    expect(res.result.tables.employee.expectedReferencesMissing).toEqual([]);
    expect(res.result.tables.users.expectedReferencesMissing).toContain('department');
  });
});

describe('生产只读 SQL 草案纯 SELECT 安全校验', () => {
  test('文件头含醒目未授权禁执行声明，去注释后每条语句仅 BEGIN/ROLLBACK/SELECT 且无写操作关键字', () => {
    const sql = fs.readFileSync(SQL_DRAFT_PATH, 'utf8');
    expect(sql).toContain('【SQL 草案：仅供用户审阅，未经用户显式授权绝不执行；本轮未连接生产库】');

    const stripped = sql
      .split(/\r?\n/)
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n');
    const stmts = stripped.split(';').map((s) => s.trim()).filter(Boolean);

    expect(stmts.length).toBeGreaterThanOrEqual(3);
    expect(/^BEGIN\b/i.test(stmts[0])).toBe(true);
    expect(/READ\s+ONLY/i.test(stmts[0])).toBe(true);
    expect(/^ROLLBACK\b/i.test(stmts[stmts.length - 1])).toBe(true);

    const forbidden = /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|DO|COPY|CALL)\b/i;
    for (const st of stmts) {
      expect(st).toMatch(/^(BEGIN|ROLLBACK|SELECT)\b/i);
      expect(st).not.toMatch(forbidden);
      // 默认生效语句只访问系统目录，绝不直接访问业务表
      const fromMatches = st.match(/\b(?:FROM|JOIN)\s+([A-Za-z_][\w.]*)/gi) || [];
      for (const fm of fromMatches) {
        const target = fm.replace(/^(FROM|JOIN)\s+/i, '');
        if (target === '(') continue;
        expect(/^(information_schema|pg_catalog)\./i.test(target)).toBe(true);
      }
    }

    // ROLLBACK 之后的所有非空行都必须以 -- 注释开头（业务表行内容查询全部默认注释）
    const lines = sql.split(/\r?\n/);
    const rollbackIdx = lines.findIndex((l) => l.trim().toUpperCase() === 'ROLLBACK;');
    expect(rollbackIdx).toBeGreaterThan(0);
    for (let i = rollbackIdx + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      expect(t.startsWith('--')).toBe(true);
    }

    // 覆盖规范要求的存在性与目标列查询关键字
    expect(stripped).toContain('information_schema.columns');
    expect(stripped).toContain('pg_catalog.pg_class');
    expect(stripped).toContain('pg_catalog.pg_namespace');
    expect(stripped.toUpperCase()).toContain('CASE WHEN EXISTS');
    for (const t of ['employee', 'users', 'employee_assignment', 'hse_org_unit', 'schema_migrations', 'attachment_storage_gc_tasks', 'training_activity_records']) {
      expect(stripped).toContain(t);
    }
  });
});

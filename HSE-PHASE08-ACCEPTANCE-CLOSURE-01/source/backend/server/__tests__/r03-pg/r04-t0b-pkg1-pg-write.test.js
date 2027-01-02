'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_pkg1_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// PKG-1「PG 正式写入闭环」真实 PostgreSQL 集成测试。
// 默认隔离库：test_hse_t0b_pkg1_01（本地 127.0.0.1 trust 认证，test_* 白名单参数化；严禁连接 safety_dashboard）。
// 测试数据全部带随机 UUID/后缀标识，afterAll 按追踪 ID 清理并验证 0 残留。

const crypto = require('crypto');
const { Pool } = require('pg');
const {
  enqueueOutbox,
  assertTransactionClient,
} = require('../../services/syncOutboxService');
const {
  createActivityWithOutbox,
  createActivityInTx,
  reviewActivityWithOutbox,
  voidActivityWithOutbox,
} = require('../../services/activityService');
const inductionLedgerService = require('../../services/inductionLedgerService');
const outboxPublishers = require('../../services/outboxPublishers');
const attachmentService = require('../../services/attachmentService');
const { MOBILE_ROLE_DEFAULT_PERMISSIONS } = require('../../constants/r03Contracts');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME;
const RUN = crypto.randomBytes(4).toString('hex');

const pool = new Pool({
  host: '127.0.0.1',
  port: require('../../scripts/integration-gate').assertTestPort(process.env.DB_PORT, '测试端口'),
  user: 'postgres',
  database: EXPECTED_DB,
  max: 5,
  connectionTimeoutMillis: 10000,
});

const createdEmployeeIds = [];
const createdUserIds = [];
const createdActivityIds = [];
const allClientRequestIds = [];

async function makeEmployee({ dept = '青山镇片区', codePrefix = '0' } = {}) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = (codePrefix + String(Math.floor(100000 + Math.random() * 900000))).slice(0, 6);
    try {
      const r = await pool.query(
        'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id, employee_code',
        [code, `PKG1_${RUN}_${code}`, dept]
      );
      const id = Number(r.rows[0].id);
      createdEmployeeIds.push(id);
      return { id, employeeCode: r.rows[0].employee_code, name: `PKG1_${RUN}_${code}`, department: dept };
    } catch (e) {
      if (e && e.code === '23505') continue;
      throw e;
    }
  }
  throw new Error('无法生成唯一 employee_code');
}

async function makeUser({ role = 'township_manager', employeeId, dept = '青山镇片区' } = {}) {
  const username = `pkg1_${RUN}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 40);
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id',
    [username, 'pkg1-not-used-hash', `PKG1用户_${username.slice(-4)}`, role, dept, employeeId]
  );
  const id = Number(r.rows[0].id);
  createdUserIds.push(id);
  return { id, username, role, department: dept, employeeId: Number(employeeId) };
}

async function makeStagingAttachment({ user, slot = 'scene' }) {
  const sha = crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
  const objectKey = `test/pkg1/${RUN}/${crypto.randomUUID()}.jpg`;
  const r = await pool.query(
    `INSERT INTO public.biz_attachments
       (biz_type, biz_id, slot, storage_provider, bucket, object_key, original_name, mime_type, size_bytes, sha256, status, uploader_user_id, uploader_employee_id)
     VALUES (NULL, NULL, $1, 'mock', 'pkg1-test-bucket', $2, 'pkg1.jpg', 'image/jpeg', 128, $3, 'staging', $4, $5)
     RETURNING id`,
    [slot, objectKey, sha, user.id, user.employeeId]
  );
  return Number(r.rows[0].id);
}

function submitterActor(user) {
  return {
    userId: user.id,
    employeeId: user.employeeId,
    employeeName: user.realName || `员工_${user.employeeId}`,
    role: user.role,
    permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS[user.role] || [],
  };
}

function trackActivityResult(res) {
  if (res && res.id) createdActivityIds.push(Number(res.id));
  return res;
}

beforeAll(async () => {
  expect(EXPECTED_DB).not.toBe('safety_dashboard');
  expect(EXPECTED_DB).toMatch(/^test_[a-zA-Z0-9_]+$/);
  if (process.env.DB_NAME && process.env.DB_NAME !== EXPECTED_DB) {
    throw new Error(`DB_NAME 环境变量(${process.env.DB_NAME})与本包隔离库不一致，拒绝运行`);
  }
  if (process.env.R03_TEST_PG_DBNAME && process.env.R03_TEST_PG_DBNAME !== EXPECTED_DB) {
    throw new Error(`R03_TEST_PG_DBNAME(${process.env.R03_TEST_PG_DBNAME})与本包隔离库不一致，拒绝运行`);
  }
  const idRes = await pool.query('SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS ip');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);

  // 以真实 information_schema 核实表结构（induction_ledger 为枚举名而非表名）
  const tables = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE '%induction%' ORDER BY table_name`
  );
  expect(tables.rows.map((r) => r.table_name)).toEqual(['employee_induction_records']);
  const cols = await pool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='employee_induction_records'`
  );
  const colNames = new Set(cols.rows.map((r) => r.column_name));
  for (const required of ['employee_id', 'completed_date', 'completion_method', 'source_activity_id', 'record_status', 'sync_revision']) {
    expect(colNames.has(required)).toBe(true);
  }
});

afterAll(async () => {
  try {
    // 1. 清理 Outbox（按本包创建的 activity / employee id 精确清理）
    if (createdActivityIds.length || createdEmployeeIds.length) {
      await pool.query(
        `DELETE FROM public.pg_sync_outbox
          WHERE (aggregate_type = 'activity' AND aggregate_id = ANY($1::bigint[]))
             OR (aggregate_type = 'induction_ledger' AND aggregate_id = ANY($2::bigint[]))`,
        [createdActivityIds, createdEmployeeIds]
      );
    }
    // 兜底：清理可能残留的本包业务行对应的 activity 类 Outbox（若曾经泄漏活动行）
    const leakedActs = await pool.query(
      'SELECT id FROM public.training_activity_records WHERE client_request_id = ANY($1::text[])',
      [allClientRequestIds]
    );
    const leakedIds = leakedActs.rows.map((r) => Number(r.id));
    if (leakedIds.length) {
      await pool.query(
        "DELETE FROM public.pg_sync_outbox WHERE aggregate_type = 'activity' AND aggregate_id = ANY($1::bigint[])",
        [leakedIds]
      );
    }
    // 2. 台账 → 附件 → 活动 → 用户 → 员工（FK 安全顺序）
    if (createdEmployeeIds.length) {
      await pool.query('DELETE FROM public.employee_induction_records WHERE employee_id = ANY($1::bigint[])', [createdEmployeeIds]);
    }
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.biz_attachments WHERE uploader_user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.sys_operation_log WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
    await pool.query('DELETE FROM public.training_activity_records WHERE client_request_id = ANY($1::text[])', [allClientRequestIds]);
    if (createdActivityIds.length) {
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [createdActivityIds]);
    }
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [createdUserIds]);
    }
    if (createdEmployeeIds.length) {
      await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [createdEmployeeIds]);
    }

    // 验证本包数据 0 残留
    const leftAct = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id = ANY($1::text[])', [allClientRequestIds]);
    expect(leftAct.rows[0].n).toBe(0);
    if (createdEmployeeIds.length) {
      const leftEmp = await pool.query('SELECT count(*)::int n FROM public.employee WHERE id = ANY($1::bigint[])', [createdEmployeeIds]);
      expect(leftEmp.rows[0].n).toBe(0);
      const leftLedger = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = ANY($1::bigint[])', [createdEmployeeIds]);
      expect(leftLedger.rows[0].n).toBe(0);
    }
  } finally {
    await pool.end().catch(() => {});
  }
});

describe('PKG-1 PG 实证 1：enqueueOutbox 拒绝真实 Pool 且不产生任何 Outbox 写入', () => {
  test('真实 pg.Pool 传入 enqueueOutbox 抛 OUTBOX_TX_CLIENT_REQUIRED；即便处于外层事务中传 Pool 也同样拒绝且整体回滚', async () => {
    const before = await pool.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM public.pg_sync_outbox');
    const maxBefore = Number(before.rows[0].max_id);

    await expect(
      enqueueOutbox(pool, { aggregateType: 'activity', aggregateId: 888888888, syncRevision: 1 })
    ).rejects.toMatchObject({ code: 'OUTBOX_TX_CLIENT_REQUIRED', errorCode: 'OUTBOX_TX_CLIENT_REQUIRED' });

    // 外层开了事务、业务主表（三级台账）已写，但错误地把 Pool 传给 Outbox 入队 → 拒绝；外层回滚后业务行也不落库
    const emp = await makeEmployee({ dept: '青山镇片区' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const led = await inductionLedgerService.upsertInductionInTx(client, {
        employeeId: emp.id,
        completionMethod: 'review_approved',
        completedDate: '2026-12-24',
        existingActivePolicy: 'protectManual',
        employeeCodeSnapshot: emp.employeeCode,
        employeeNameSnapshot: emp.name,
        sourceActivityId: null,
        syncOutbox: false,
      });
      expect(led.updated).toBe(true);
      await expect(
        enqueueOutbox(pool, { aggregateType: 'induction_ledger', aggregateId: emp.id, syncRevision: 1 })
      ).rejects.toMatchObject({ code: 'OUTBOX_TX_CLIENT_REQUIRED' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    const after = await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox WHERE id > $1', [maxBefore]);
    expect(after.rows[0].n).toBe(0);
    const afterLedger = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = $1', [emp.id]);
    expect(afterLedger.rows[0].n).toBe(0);
    expect(assertTransactionClient).toBeInstanceOf(Function);
  });
});

describe('PKG-1 PG 实证 2：activityService 创建事务的附件绑定与 Outbox 同事务回滚', () => {
  let submitterUser;
  let actor;

  beforeAll(async () => {
    const emp = await makeEmployee();
    submitterUser = await makeUser({ role: 'township_manager', employeeId: emp.id, dept: emp.department });
    actor = {
      userId: submitterUser.id,
      employeeId: submitterUser.employeeId,
      employeeName: submitterUser.department,
      role: 'township_manager',
      permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS.township_manager,
    };
    // actor.employeeName 取 users 名称（快照由 actor 提供）
    const uRes = await pool.query('SELECT real_name FROM public.users WHERE id = $1', [submitterUser.id]);
    actor.employeeName = uRes.rows[0].real_name || '片区主管甲';
  });

  test('A. 传入他人附件导致真实 bindAttachments 抛错 → 主表回滚、他人附件未绑定、无孤儿 Outbox', async () => {
    const otherEmp = await makeEmployee();
    const otherUser = await makeUser({ role: 'township_manager', employeeId: otherEmp.id, dept: '青山镇片区' });
    const foreignAttId = await makeStagingAttachment({ user: otherUser });

    const reqId = `${RUN}-bind-fail-${crypto.randomUUID()}`;
    allClientRequestIds.push(reqId);
    const maxOutboxBefore = Number((await pool.query('SELECT COALESCE(MAX(id),0) AS m FROM public.pg_sync_outbox')).rows[0].m);

    await expect(
      createActivityWithOutbox({
        dbPool: pool,
        actor,
        input: {
          activityKind: 'daily_training',
          stateCode: 'uploaded',
          month: '2026-12',
          town: '青山镇',
          clientRequestId: reqId,
          attachments: { scene: [foreignAttId] },
        },
      })
    ).rejects.toMatchObject({ httpStatus: 403 });

    const actCnt = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id = $1', [reqId]);
    expect(actCnt.rows[0].n).toBe(0);
    const attRow = await pool.query('SELECT status, biz_id FROM public.biz_attachments WHERE id = $1', [foreignAttId]);
    expect(attRow.rows[0].status).toBe('staging');
    expect(attRow.rows[0].biz_id).toBeNull();
    const outboxNew = await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox WHERE id > $1', [maxOutboxBefore]);
    expect(outboxNew.rows[0].n).toBe(0);
  });

  test('B. 真实 bindAttachments 已在同一 client 执行绑定后再抛错 → 附件绑定与主表、Outbox 一并回滚（证明未绕开 client 另开连接）', async () => {
    const attId = await makeStagingAttachment({ user: submitterUser });
    const reqId = `${RUN}-after-bind-fail-${crypto.randomUUID()}`;
    allClientRequestIds.push(reqId);
    const maxOutboxBefore = Number((await pool.query('SELECT COALESCE(MAX(id),0) AS m FROM public.pg_sync_outbox')).rows[0].m);

    const realBind = attachmentService.bindAttachments;
    const spy = jest.spyOn(attachmentService, 'bindAttachments').mockImplementationOnce(async (txClient, params) => {
      // 在事务内真实执行绑定 SQL（若 bind 使用独立连接/pool，此处会因 FOR UPDATE 锁死或提交后无法回滚）
      const r = await realBind(txClient, params);
      expect(r.boundCount).toBe(1);
      // 校验此刻在当前事务 client 内确实已绑定到该业务行
      const check = await txClient.query('SELECT status, biz_id FROM public.biz_attachments WHERE id = $1', [attId]);
      expect(check.rows[0].status).toBe('bound');
      throw new Error('INJECTED_FAILURE_AFTER_BIND');
    });

    try {
      await expect(
        createActivityWithOutbox({
          dbPool: pool,
          actor,
          input: {
            activityKind: 'daily_training',
            stateCode: 'uploaded',
            month: '2026-12',
            town: '青山镇',
            clientRequestId: reqId,
            attachments: { scene: [attId] },
          },
        })
      ).rejects.toThrow('INJECTED_FAILURE_AFTER_BIND');
    } finally {
      spy.mockRestore();
    }

    const actCnt = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id = $1', [reqId]);
    expect(actCnt.rows[0].n).toBe(0);
    const attRow = await pool.query('SELECT status, biz_id, biz_type FROM public.biz_attachments WHERE id = $1', [attId]);
    expect(attRow.rows[0].status).toBe('staging');
    expect(attRow.rows[0].biz_id).toBeNull();
    expect(attRow.rows[0].biz_type).toBeNull();
    const outboxNew = await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox WHERE id > $1', [maxOutboxBefore]);
    expect(outboxNew.rows[0].n).toBe(0);
  });

  test('C. Outbox INSERT 失败 → 已执行的附件绑定与主表同样回滚', async () => {
    const attId = await makeStagingAttachment({ user: submitterUser });
    const reqId = `${RUN}-outbox-fail-${crypto.randomUUID()}`;
    allClientRequestIds.push(reqId);
    const maxOutboxBefore = Number((await pool.query('SELECT COALESCE(MAX(id),0) AS m FROM public.pg_sync_outbox')).rows[0].m);

    // 用代理连接转发到真实 PoolClient，仅在 pg_sync_outbox INSERT 时注入故障；BEGIN/COMMIT/ROLLBACK 全在真实连接执行
    const fakePool = {
      connect: async () => {
        const realClient = await pool.connect();
        return {
          query: async (text, params) => {
            const sql = String(text);
            if (sql.includes('INSERT INTO public.pg_sync_outbox')) {
              throw new Error('INJECTED_OUTBOX_INSERT_FAIL');
            }
            return realClient.query(text, params);
          },
          release: () => realClient.release(),
        };
      },
    };

    await expect(
      createActivityWithOutbox({
        dbPool: fakePool,
        actor,
        input: {
          activityKind: 'daily_training',
          stateCode: 'uploaded',
          month: '2026-12',
          town: '青山镇',
          clientRequestId: reqId,
          attachments: { scene: [attId] },
        },
      })
    ).rejects.toThrow('INJECTED_OUTBOX_INSERT_FAIL');

    const actCnt = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id = $1', [reqId]);
    expect(actCnt.rows[0].n).toBe(0);
    const attRow = await pool.query('SELECT status, biz_id FROM public.biz_attachments WHERE id = $1', [attId]);
    expect(attRow.rows[0].status).toBe('staging');
    expect(attRow.rows[0].biz_id).toBeNull();
    const outboxNew = await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox WHERE id > $1', [maxOutboxBefore]);
    expect(outboxNew.rows[0].n).toBe(0);
  });

  test('D. 正常提交时主表 + 附件绑定 + Outbox 同事务同时落库；createActivityInTx 外层回滚时三者同时消失', async () => {
    const attId = await makeStagingAttachment({ user: submitterUser });
    const reqId = `${RUN}-commit-ok-${crypto.randomUUID()}`;
    allClientRequestIds.push(reqId);

    const res = trackActivityResult(
      await createActivityWithOutbox({
        dbPool: pool,
        actor,
        input: {
          activityKind: 'daily_training',
          stateCode: 'uploaded',
          month: '2026-12',
          town: '青山镇',
          clientRequestId: reqId,
          attachments: { scene: [attId] },
        },
      })
    );
    expect(res.id).toBeTruthy();
    expect(res.idempotentReplay).toBe(false);
    const actId = Number(res.id);

    const actRow = (await pool.query('SELECT * FROM public.training_activity_records WHERE id = $1', [actId])).rows[0];
    expect(actRow.review_status).toBe('pending');
    expect(actRow.record_status).toBe('active');
    expect(Number(actRow.sync_revision)).toBe(1);

    const attRow = (await pool.query('SELECT status, biz_type, biz_id, slot FROM public.biz_attachments WHERE id = $1', [attId])).rows[0];
    expect(attRow).toMatchObject({ status: 'bound', biz_type: 'training_activity', slot: 'scene' });
    expect(Number(attRow.biz_id)).toBe(actId);

    const obRows = (await pool.query("SELECT * FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [actId])).rows;
    expect(obRows).toHaveLength(1);
    expect(Number(obRows[0].sync_revision)).toBe(1);

    // createActivityInTx 由外层掌控事务：内层 COMMIT 不存在，外层 ROLLBACK 撤销全部写入
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const inner = await createActivityInTx(c, {
        actor,
        input: { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇', clientRequestId: `${reqId}-inner` },
      });
      expect(inner.id).toBeTruthy();
      allClientRequestIds.push(`${reqId}-inner`);
      const innerId = Number(inner.id);
      createdActivityIds.push(innerId);
      const inTxOb = await c.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [innerId]);
      expect(inTxOb.rows[0].n).toBe(1);
      // 外层其他连接此刻看不到未提交行
      const outsideView = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE id = $1', [innerId]);
      expect(outsideView.rows[0].n).toBe(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    const goneAct = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id = $1', [`${reqId}-inner`]);
    expect(goneAct.rows[0].n).toBe(0);
  });
});

describe('PKG-1 PG 实证 3：审核/作废扩展 + inductionLedgerService 钩子同事务与 GBD fail-closed 回滚', () => {
  let reviewerUser;
  let reviewerActor;
  let subjectEmp;

  beforeAll(async () => {
    const revEmp = await makeEmployee({ dept: '安全环保部' });
    subjectEmp = await makeEmployee({ dept: '青山镇片区' });
    reviewerUser = await makeUser({ role: 'hse_manager', employeeId: revEmp.id, dept: '安全环保部' });
    reviewerActor = {
      userId: reviewerUser.id,
      employeeId: reviewerUser.employeeId,
      employeeName: '安环审核人',
      role: 'hse_manager',
      permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS.hse_manager,
    };
  });

  async function createPendingOnboarding(subjectId, town = '青山镇') {
    const submitterEmp = await makeEmployee({ dept: `${town}片区` });
    const submitter = await makeUser({ role: 'township_manager', employeeId: submitterEmp.id, dept: `${town}片区` });
    const aActor = {
      userId: submitter.id,
      employeeId: submitter.employeeId,
      employeeName: `提交人${submitter.id}`,
      role: 'township_manager',
      permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS.township_manager,
    };
    const reqId = `${RUN}-onboard-${crypto.randomUUID()}`;
    allClientRequestIds.push(reqId);
    const res = trackActivityResult(
      await createActivityWithOutbox({
        dbPool: pool,
        actor: aActor,
        input: {
          activityKind: 'onboarding',
          month: '2026-12',
          town,
          subjectEmployeeId: subjectId,
          hireDate: '2026-12-01',
          hireDateSnapshot: '2026-12-01',
          clientRequestId: reqId,
        },
      })
    );
    return Number(res.id);
  }

  test('注入 onApprovedInTx 时审核行 + activity Outbox + 台账行 + induction_ledger Outbox 一次原子提交', async () => {
    const subject = await makeEmployee({ dept: '青山镇片区', codePrefix: '0' });
    expect(String(subject.employeeCode).startsWith('0')).toBe(true);
    const actId = await createPendingOnboarding(subject.id);

    const res = await reviewActivityWithOutbox({
      dbPool: pool,
      actor: reviewerActor,
      activityId: actId,
      reviewStatus: 'approved',
      options: {
        onApprovedInTx: inductionLedgerService.onApprovedInTx,
        hookPolicy: {
          completedDate: '2026-12-24',
          existingActivePolicy: 'protectManual',
          town: '青山镇',
        },
      },
    });
    expect(res.ok).toBe(true);
    expect(res.reviewStatus).toBe('approved');

    const actRow = (await pool.query('SELECT review_status, sync_revision, reviewer_employee_id FROM public.training_activity_records WHERE id = $1', [actId])).rows[0];
    expect(actRow.review_status).toBe('approved');
    expect(Number(actRow.sync_revision)).toBe(2);
    expect(Number(actRow.reviewer_employee_id)).toBe(reviewerUser.employeeId);

    const ledger = (await pool.query('SELECT * FROM public.employee_induction_records WHERE employee_id = $1', [subject.id])).rows[0];
    expect(ledger).toBeTruthy();
    expect(ledger.completion_method).toBe('review_approved');
    expect(ledger.record_status).toBe('active');
    expect(ledger.employee_code_snapshot).toBe(String(subject.employeeCode));
    expect(Number(ledger.source_activity_id)).toBe(actId);
    expect(Number(ledger.sync_revision)).toBe(1);

    const aOb = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND sync_revision=2", [actId]);
    expect(aOb.rows[0].n).toBe(1);
    const lOb = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='induction_ledger' AND aggregate_id=$1 AND sync_revision=1", [subject.id]);
    expect(lOb.rows[0].n).toBe(1);

    // 作废同事务联动（显式注入 onVoidedInTx）
    const vRes = await voidActivityWithOutbox({
      dbPool: pool,
      actor: reviewerActor,
      activityId: actId,
      voidReason: '测试作废',
      options: {
        onVoidedInTx: async (txClient, activityRow) => {
          return inductionLedgerService.voidInductionInTx(txClient, {
            employeeId: Number(activityRow.subject_employee_id),
          });
        },
      },
    });
    expect(vRes.voided).toBe(true);
    const lAfter = (await pool.query('SELECT record_status, sync_revision FROM public.employee_induction_records WHERE employee_id = $1', [subject.id])).rows[0];
    expect(lAfter.record_status).toBe('voided');
    expect(Number(lAfter.sync_revision)).toBe(2);
    const vOb = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='induction_ledger' AND aggregate_id=$1 AND event_type='void' AND sync_revision=2", [subject.id]);
    expect(vOb.rows[0].n).toBe(1);
  });

  test('钩子缺少业务裁决口径抛 BUSINESS_DECISION_REQUIRED 时，审核状态与 activity Outbox 一并回滚；默认不注入钩子则不联动台账', async () => {
    const subject = await makeEmployee({ dept: '青山镇片区' });
    const actId = await createPendingOnboarding(subject.id);

    // 1) 注入 onApprovedInTx 但未给 completedDate → 事务整体回滚
    await expect(
      reviewActivityWithOutbox({
        dbPool: pool,
        actor: reviewerActor,
        activityId: actId,
        reviewStatus: 'approved',
        options: {
          onApprovedInTx: inductionLedgerService.onApprovedInTx,
          hookPolicy: { existingActivePolicy: 'protectManual' },
        },
      })
    ).rejects.toMatchObject({ code: 'BUSINESS_DECISION_REQUIRED' });

    const actRow = (await pool.query('SELECT review_status, sync_revision FROM public.training_activity_records WHERE id = $1', [actId])).rows[0];
    expect(actRow.review_status).toBe('pending');
    expect(Number(actRow.sync_revision)).toBe(1);
    const aObNew = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND sync_revision>1", [actId]);
    expect(aObNew.rows[0].n).toBe(0);
    const ledgerCnt = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = $1', [subject.id]);
    expect(ledgerCnt.rows[0].n).toBe(0);

    // 2) 未注入钩子 → 审核成功但绝不自行写台账
    await reviewActivityWithOutbox({
      dbPool: pool,
      actor: reviewerActor,
      activityId: actId,
      reviewStatus: 'approved',
    });
    const actRow2 = (await pool.query('SELECT review_status FROM public.training_activity_records WHERE id = $1', [actId])).rows[0];
    expect(actRow2.review_status).toBe('approved');
    const ledgerCnt2 = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = $1', [subject.id]);
    expect(ledgerCnt2.rows[0].n).toBe(0);
  });
});

describe('PKG-1 PG 实证 4：台账写接口严格使用外层 client、不自提交、异常由外层回滚 + outboxPublishers 透传', () => {
  test('同一 client 内多次写台账与 Outbox 在外层 ROLLBACK 后全部撤销；未提交期间外部连接不可见', async () => {
    const emp = await makeEmployee({ dept: '青山镇片区' });
    const client = await pool.connect();
    const empId = emp.id;
    let leakedRevision = 0;

    try {
      await client.query('BEGIN');

      const r1 = await inductionLedgerService.upsertInductionInTx(client, {
        employeeId: empId,
        completionMethod: 'manual',
        completedDate: '2026-12-20',
        existingActivePolicy: 'protectManual',
        employeeCodeSnapshot: emp.employeeCode,
        employeeNameSnapshot: emp.name,
        manualOperatorUserId: 1,
        manualOperatorName: '导入员',
      });
      expect(r1.syncRevision).toBe(1);
      leakedRevision = r1.syncRevision;

      // 外部连接此刻看不到
      const outside1 = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = $1', [empId]);
      expect(outside1.rows[0].n).toBe(0);

      // 同 client 内 upsert（protectManual 下 manual 不被审核覆盖 → 测 overwrite 显式策略覆盖为 review_approved）
      const r2 = await inductionLedgerService.upsertInductionInTx(client, {
        employeeId: empId,
        completionMethod: 'review_approved',
        completedDate: '2026-12-24',
        existingActivePolicy: 'overwrite',
        employeeCodeSnapshot: emp.employeeCode,
        employeeNameSnapshot: emp.name,
      });
      expect(r2.updated).toBe(true);
      expect(r2.syncRevision).toBe(2);

      const v = await inductionLedgerService.voidInductionInTx(client, { employeeId: empId });
      expect(v.voided).toBe(true);
      expect(v.syncRevision).toBe(3);

      // Outbox 事务内已产生 3 条（pending / pending / void），外部连接不可见
      const obInside = await client.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='induction_ledger' AND aggregate_id=$1", [empId]);
      expect(obInside.rows[0].n).toBe(3);
      const obOutside = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='induction_ledger' AND aggregate_id=$1", [empId]);
      expect(obOutside.rows[0].n).toBe(0);

      throw new Error('FORCE_OUTER_ROLLBACK');
    } catch (e) {
      expect(e.message).toBe('FORCE_OUTER_ROLLBACK');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    expect(leakedRevision).toBe(1);
    const afterLedger = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = $1', [empId]);
    expect(afterLedger.rows[0].n).toBe(0);
    const afterOutbox = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='induction_ledger' AND aggregate_id=$1", [empId]);
    expect(afterOutbox.rows[0].n).toBe(0);

    // 补一次正常 COMMIT 证明上面的写入本身有效（随后由 afterAll 清理），并与外层回滚对照
    const cCommit = await pool.connect();
    try {
      await cCommit.query('BEGIN');
      await inductionLedgerService.upsertInductionInTx(cCommit, {
        employeeId: empId,
        completionMethod: 'review_approved',
        completedDate: '2026-12-24',
        existingActivePolicy: 'skipIfActive',
        employeeCodeSnapshot: emp.employeeCode,
        employeeNameSnapshot: emp.name,
      });
      await cCommit.query('COMMIT');
    } catch (e) {
      await cCommit.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      cCommit.release();
    }
    const committedLedger = await pool.query('SELECT count(*)::int n FROM public.employee_induction_records WHERE employee_id = $1', [empId]);
    expect(committedLedger.rows[0].n).toBe(1);

    // outboxPublishers 在真实 client 事务内透传，随外层 ROLLBACK 撤销
    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await outboxPublishers.enqueueActivityOutbox(c2, { activityId: 987654321, syncRevision: 4, payload: { pkg1: RUN } });
      await outboxPublishers.enqueueInductionLedgerOutbox(c2, { employeeId: 987654322, syncRevision: 1 });
      await outboxPublishers.enqueuePatrolOutbox(c2, { patrolId: 987654323, syncRevision: 2 });
      await outboxPublishers.enqueueHazardOutbox(c2, { hazardId: 987654324, syncRevision: 3 });
      const inside = await c2.query('SELECT aggregate_type, aggregate_id, sync_revision FROM public.pg_sync_outbox WHERE aggregate_id BETWEEN 987654321 AND 987654324 ORDER BY aggregate_id');
      expect(inside.rows.map((r) => [r.aggregate_type, Number(r.aggregate_id), Number(r.sync_revision)])).toEqual([
        ['activity', 987654321, 4],
        ['induction_ledger', 987654322, 1],
        ['patrol', 987654323, 2],
        ['hazard', 987654324, 3],
      ]);
      await c2.query('ROLLBACK');
    } finally {
      c2.release();
    }
    const outsidePub = await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_id BETWEEN 987654321 AND 987654324');
    expect(outsidePub.rows[0].n).toBe(0);
  });
});

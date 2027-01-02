'use strict';

/**
 * W4：检查发现隐患 → 统一隐患管理（正式 hazards + hazardService 状态机）桥接服务
 *
 * 设计边界（无生产 DDL 条件下的真实闭环）：
 *  - 正式隐患记录仍由 hazardService.create 创建，状态一律 discovered，
 *    后续整改/复核/关闭全部走 hazardService 正式四态状态机；
 *  - 检查侧 `hazard_record` 保持“统一隐患主数据目标方向”的既有链路，
 *    本服务只负责建立稳定关联、去重与追溯，不改写其状态机；
 *  - 关联优先使用迁移后的 `hazards.hazard_record_id / inspection_record_id` 列；
 *    若列尚未迁移（当前 dev 环境），使用持久化的 `hazards.hazard_source`
 *    标记 `inspection_record:<id>` 建立可查询关联（落库，不是内存关联）。
 *    迁移 SQL 见 server/sql/pending-approval/20261204_hazard_inspection_link.sql
 *    （EXTERNAL_APPROVAL_REQUIRED，未执行）。
 */

const { pool, isConnected } = require('../config/db');
const hazardService = require('./hazardService');
const { resolveDataScope } = require('./hazardScope');
const { auditLog } = require('../routes/audit');

const MARKER_PREFIX = 'inspection_record:';
const sourceMarker = (recordId) => `${MARKER_PREFIX}${recordId}`;

let schemaCache = null;

/** 只读探测关联列是否已迁移（每进程缓存） */
async function hasLinkColumns() {
  if (schemaCache !== null) return schemaCache;
  try {
    const r = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'hazards'
          AND column_name IN ('hazard_record_id', 'inspection_record_id')`
    );
    schemaCache = r.rows.length === 2;
  } catch (_) {
    schemaCache = false;
  }
  return schemaCache;
}

function httpFail(status, code, message) {
  return { ok: false, httpStatus: status, code, message };
}

/**
 * C 线：关联查询的组织范围校验。
 * 受限角色必须能以唯一身份链解析出组织范围，且记录的归属单位在范围内；
 * 其余情况 fail-closed（403），避免通过检查隐患/正式隐患 ID 枚举跨组织记录。
 */
async function checkOrgAccess(user, deptId) {
  if (!user) return null;
  const scope = await resolveDataScope(user);
  if (scope.restricted !== true) return null;
  if (scope.allowed !== true || !Array.isArray(scope.orgUnitIds)) {
    return httpFail(403, -4, scope.reason || '当前账号组织归属无法确认，已拒绝访问（fail-closed）');
  }
  if (deptId === null || deptId === undefined || deptId === '') {
    return httpFail(403, -4, '记录缺少组织归属，受限角色不可访问（fail-closed）');
  }
  if (!scope.orgUnitIds.includes(Number(deptId))) {
    return httpFail(403, -4, '无权访问其他组织的检查/隐患记录');
  }
  return null;
}

/**
 * FINAL-FIX-01：跨进程并发互斥。
 * 使用 PostgreSQL 会话级 advisory lock（数据库集群全局，不依赖进程内状态）：
 *   1) pg_try_advisory_lock 非阻塞获取；拿不到立即释放连接并短暂重试；
 *   2) 拿到锁后在锁内重新查重，确保 findLinkedHazard 与 hazardService.create 之间无竞态；
 *   3) finally 中显式 pg_advisory_unlock 并释放连接；进程异常断开时锁随会话自动释放。
 * key 由检查隐患稳定 ID 派生（hashtextextended 确定性），同一条检查隐患全局串行。
 */
const LOCK_RETRY_TIMES = 150;
const LOCK_RETRY_DELAY_MS = 40;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * FINAL-FIX-02：销毁不可信连接。
 * pg-pool 契约：client.release(err) 会将该客户端从池中移除并关闭底层连接，
 * 而不是作为健康连接放回池中复用。用于“锁状态不确定”或“连接已损坏”的场景，
 * 确保会话级 advisory lock 随连接关闭被 PostgreSQL 自动释放。
 */
function destroyClient(client, reason) {
  if (!client || typeof client.release !== 'function') return;
  const err = reason instanceof Error ? reason : new Error(String(reason || 'advisory lock session aborted'));
  try {
    client.release(err);
  } catch (_) {
    // release(err) 自身失败（如重复释放）时，连接已不可复用，不再尝试回池
  }
}

async function withBridgeLock(hazardRecordId, fn) {
  const key = `inspection_hazard_bridge:${hazardRecordId}`;
  for (let i = 0; i < LOCK_RETRY_TIMES; i++) {
    let client;
    try {
      client = await pool.connect();
    } catch (_) {
      return httpFail(503, -1, '数据库连接不可用，检查隐患同步暂不可用');
    }
    if (!client || typeof client.query !== 'function') {
      destroyClient(client, 'pool returned invalid client');
      return httpFail(503, -1, '数据库连接不可用，检查隐患同步暂不可用');
    }

    let locked = false;
    try {
      const r = await client.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key]
      );
      locked = Boolean(r && r.rows && r.rows[0] && r.rows[0].locked === true);
    } catch (err) {
      // 获取锁的 SQL 失败：连接状态不可信，销毁而非回池
      destroyClient(client, err);
      return httpFail(503, -1, '并发锁获取失败，检查隐患同步暂不可用');
    }

    if (!locked) {
      // SQL 正常执行但未拿到锁：连接健康，可安全回池后重试
      try { client.release(); } catch (_) {}
      await sleep(LOCK_RETRY_DELAY_MS);
      continue;
    }

    // 已持有会话级锁：业务回调成功 / 返回失败 / 抛异常都要走到解锁与释放
    let result;
    let callbackError = null;
    try {
      result = await fn();
    } catch (err) {
      callbackError = err;
    }

    let unlockError = null;
    try {
      const ur = await client.query(
        'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
        [key]
      );
      if (!(ur && ur.rows && ur.rows[0] && ur.rows[0].unlocked === true)) {
        unlockError = new Error('pg_advisory_unlock 未确认释放（返回值非 true）');
      }
    } catch (err) {
      unlockError = err instanceof Error ? err : new Error(String(err));
    }

    if (unlockError) {
      // 解锁失败：连接可能残留会话级锁，销毁而非回池，避免锁被复用的连接永久占用
      destroyClient(client, unlockError);
    } else {
      try { client.release(); } catch (_) {}
    }

    if (callbackError) throw callbackError;
    return result;
  }
  return httpFail(503, -1, '并发同步繁忙，请稍后重试（未创建任何正式隐患）');
}

function daysUntil(dateStr) {
  if (!dateStr) return 30;
  const end = new Date(dateStr);
  if (Number.isNaN(end.getTime())) return 30;
  const diff = Math.ceil((end.getTime() - Date.now()) / 86400000);
  return diff > 0 ? diff : 1;
}

function textOfMeasure(actions) {
  if (!actions) return '';
  if (Array.isArray(actions)) {
    return actions
      .map((x) => (typeof x === 'string' ? x : x?.content || x?.action || JSON.stringify(x)))
      .join('；');
  }
  if (typeof actions === 'object') return actions.content || JSON.stringify(actions);
  return String(actions);
}

async function loadHazardRecord(hazardRecordId) {
  const r = await pool.query(
    `SELECT hr.*,
            e.name AS responsible_name,
            ir.item_name AS source_item_name,
            ir.inspection_location AS source_location
       FROM hazard_record hr
       LEFT JOIN employee e ON e.id = hr.responsible_id
       LEFT JOIN inspection_record ir ON ir.id = hr.record_id
      WHERE hr.id = $1 AND hr.is_deleted = false
      LIMIT 1`,
    [hazardRecordId]
  );
  return r.rows[0] || null;
}

async function findLinkedHazard(hazardRecordId, recordId) {
  if (await hasLinkColumns()) {
    const r = await pool.query(
      `SELECT id, no, status, review_result, hazard_source
         FROM hazards
        WHERE is_deleted = false
          AND (hazard_record_id = $1 OR inspection_record_id = $2)
        ORDER BY id ASC LIMIT 1`,
      [hazardRecordId, recordId]
    );
    return r.rows[0] || null;
  }
  const r = await pool.query(
    `SELECT id, no, status, review_result, hazard_source
       FROM hazards
      WHERE is_deleted = false AND hazard_source = $1
      ORDER BY id ASC LIMIT 1`,
    [sourceMarker(recordId)]
  );
  return r.rows[0] || null;
}

function toSummary(row) {
  if (!row) return null;
  return {
    id: row.id,
    no: row.no,
    status: row.status,
    reviewResult: row.review_result ?? null,
    isResolved: ['closed', '已完成', '已解决', '已整改', '已验收'].includes(row.status),
  };
}

/** 查询某个检查隐患是否已进入正式隐患管理 */
async function getFormalHazard(hazardRecordId, user) {
  const hr = await loadHazardRecord(hazardRecordId);
  if (!hr) return httpFail(404, -2, '检查隐患记录不存在');
  const denied = await checkOrgAccess(user, hr.department_id);
  if (denied) return denied;
  const linked = await findLinkedHazard(hr.id, hr.record_id);
  return {
    ok: true,
    data: {
      hazardRecordId: hr.id,
      hazardCode: hr.hazard_code,
      recordId: hr.record_id,
      linkMode: (await hasLinkColumns()) ? 'columns' : 'hazard_source_marker',
      linked: Boolean(linked),
      formalHazard: toSummary(linked),
    },
  };
}

/**
 * 将检查隐患同步为正式隐患（幂等：已关联则直接返回，不重复创建）。
 * @param {number} hazardRecordId
 * @param {object} req Express request（携带 req.user / req.ip）
 */
async function linkFormalHazard(hazardRecordId, req) {
  const hr = await loadHazardRecord(hazardRecordId);
  if (!hr) return httpFail(404, -2, '检查隐患记录不存在');
  // C 线：先做组织范围校验，避免跨组织用户经「已关联」分支读取到无权隐患
  const denied = await checkOrgAccess(req && req.user, hr.department_id);
  if (denied) return denied;
  if (!hr.record_id) return httpFail(409, -3, '该检查隐患未关联检查记录，不能建立正式隐患溯源');
  if (!hr.department_id) {
    return httpFail(409, -3, '检查隐患缺少归属单位（department_id），请先补齐后再同步，避免产生不可归属的正式隐患');
  }
  if (!isConnected()) {
    return httpFail(503, -1, '数据库未连接，检查隐患同步暂不可用');
  }

  // 快速路径：已关联直接返回（无需取锁）
  const existing = await findLinkedHazard(hr.id, hr.record_id);
  if (existing) {
    return {
      ok: true,
      alreadyLinked: true,
      message: '该检查隐患已关联正式隐患，未重复创建',
      data: { formalHazard: toSummary(existing) },
    };
  }

  // 并发路径：全局 advisory lock 串行化「查重 → 创建 → 写关联」
  return withBridgeLock(hr.id, async () => {
    // 锁内二次查重：其他进程可能在本进程等待锁期间已完成创建
    const lockedExisting = await findLinkedHazard(hr.id, hr.record_id);
    if (lockedExisting) {
      return {
        ok: true,
        alreadyLinked: true,
        message: '该检查隐患已关联正式隐患，未重复创建',
        data: { formalHazard: toSummary(lockedExisting) },
      };
    }

    const payload = {
      description: hr.hazard_title || hr.hazard_description || hr.description,
      location: hr.location || hr.source_location || '',
      measure: textOfMeasure(hr.corrective_actions),
      hazardType: hr.hazard_type || hr.hazard_category,
      riskLevel: hr.hazard_level,
      checkerId: hr.employee_id,
      fixerId: hr.responsible_id,
      responsibleId: hr.responsible_id,
      responsibleDeptId: hr.department_id,
      deadlineDays: daysUntil(hr.deadline_date),
      hazardSource: sourceMarker(hr.record_id),
      remark: `来源：现场检查记录 #${hr.record_id}（检查隐患 ${hr.hazard_code}）`,
    };

    // FIX06-ACCEPTANCE-02：来源关联列与正式隐患创建放入同一事务（create 的 options 内处理），
    // 不再在 create 提交后做事务外 UPDATE hazards。
    const linkColumnsAvailable = await hasLinkColumns();
    const createOptions = linkColumnsAvailable
      ? { hazardRecordId: hr.id, inspectionRecordId: hr.record_id }
      : {};
    const created = await hazardService.create(payload, req, createOptions);
    if (created && created.__t === 'json' && created.error) {
      // 状态机/组织范围的拒绝原样透出，不伪造成功
      const code = created.error.code;
      const httpStatus = code === -3 ? 409 : 500;
      return httpFail(httpStatus, code, created.error.message);
    }

    const hazard = created?.payload;
    if (!hazard || !hazard.id) {
      return httpFail(500, -1, '正式隐患创建未返回有效记录');
    }

    auditLog({
      userId: req?.user?.id,
      username: req?.user?.username,
      action: 'link',
      module: 'hazards',
      description: `检查隐患 ${hr.hazard_code} 同步为正式隐患 #${hazard.id}`,
      ip: req?.ip,
    }).catch(() => {});

    return {
      ok: true,
      alreadyLinked: false,
      message: '已同步为正式隐患，后续整改/复核/关闭请走隐患治理流程',
      data: { formalHazard: toSummary({ ...hazard, status: hazard.status || 'discovered' }) },
    };
  });
}

/** 隐患管理追溯来源检查记录（正式隐患详情使用） */
async function getInspectionSource(hazardId, user) {
  if (!(await hasLinkColumns())) {
    const r = await pool.query(
      `SELECT id, hazard_source, no, status, responsible_dept_id FROM hazards WHERE id = $1 AND is_deleted = false`,
      [hazardId]
    );
    if (r.rows.length === 0) return httpFail(404, -2, '隐患不存在');
    const denied = await checkOrgAccess(user, r.rows[0].responsible_dept_id);
    if (denied) return denied;
    const src = r.rows[0].hazard_source || '';
    if (!src.startsWith(MARKER_PREFIX)) {
      return { ok: true, data: { linked: false, reason: '该隐患不是由现场检查同步生成' } };
    }
    const recordId = Number(src.slice(MARKER_PREFIX.length));
    const rr = await pool.query(
      `SELECT hr.id AS hazard_record_id, hr.hazard_code, hr.status AS hazard_record_status,
              ir.id AS record_id, ir.item_name, ir.inspection_time, ir.inspection_location
         FROM hazard_record hr
         LEFT JOIN inspection_record ir ON ir.id = hr.record_id
        WHERE hr.record_id = $1 AND hr.is_deleted = false
        LIMIT 1`,
      [recordId]
    );
    if (rr.rows.length === 0) {
      return { ok: true, data: { linked: true, recordId, hazardRecord: null, missing: true } };
    }
    const row = rr.rows[0];
    return {
      ok: true,
      data: {
        linked: true,
        recordId,
        hazardRecord: {
          id: row.hazard_record_id,
          hazardCode: row.hazard_code,
          status: row.hazard_record_status,
          itemName: row.item_name,
          inspectionTime: row.inspection_time,
          inspectionLocation: row.inspection_location,
        },
      },
    };
  }

  const r = await pool.query(
    `SELECT hr.id AS hazard_record_id, hr.hazard_code, hr.status AS hazard_record_status,
            ir.id AS record_id, ir.item_name, ir.inspection_time, ir.inspection_location,
            h.responsible_dept_id
       FROM hazards h
       LEFT JOIN hazard_record hr ON hr.id = h.hazard_record_id
       LEFT JOIN inspection_record ir ON ir.id = h.inspection_record_id
      WHERE h.id = $1 AND h.is_deleted = false
      LIMIT 1`,
    [hazardId]
  );
  if (r.rows.length === 0) return httpFail(404, -2, '隐患不存在');
  const denied = await checkOrgAccess(user, r.rows[0].responsible_dept_id);
  if (denied) return denied;
  const row = r.rows[0];
  return {
    ok: true,
    data: {
      linked: Boolean(row.hazard_record_id || row.record_id),
      recordId: row.record_id,
      hazardRecord: row.hazard_record_id
        ? {
            id: row.hazard_record_id,
            hazardCode: row.hazard_code,
            status: row.hazard_record_status,
            itemName: row.item_name,
            inspectionTime: row.inspection_time,
            inspectionLocation: row.inspection_location,
          }
        : null,
    },
  };
}

module.exports = {
  sourceMarker,
  hasLinkColumns,
  getFormalHazard,
  linkFormalHazard,
  getInspectionSource,
  __resetSchemaCache: () => { schemaCache = null; },
};

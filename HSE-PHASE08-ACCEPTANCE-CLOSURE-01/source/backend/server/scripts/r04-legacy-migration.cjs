#!/usr/bin/env node
'use strict';

/**
 * R04 历史 H5/飞书数据迁移账本工具（可重复、可审计、可断点续跑）。
 *
 * 安全边界：
 * - 仅允许 test_* 或 *_test 隔离库；不读取 .env 默认生产库；连接后二次核对 current_database()。
 * - 默认只写迁移控制面；传入 --formal 时，对 activity/training 记录按 employeeCode 精确解析员工并写入正式业务表 training_activity_records。
 * - 人员身份绝不按姓名猜测；employeeCode 找不到或员工已删除时写入失败隔离清单，批次标记 completed_with_errors。
 * - 附件父记录不在本次输入集内时标为 orphan，明确进入对账缺口，不伪装已映射。
 *
 * 用法：
 *   DB_NAME=test_xxx node server/scripts/r04-legacy-migration.cjs \
 *     --input legacy.jsonl --batch-id h5-20261227-01 [--dry-run] [--resume] [--fail-after N] [--report-out report.json]
 *   DB_NAME=test_xxx node server/scripts/r04-legacy-migration.cjs --reconcile --batch-id h5-20261227-01
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENTITY_REQUIRED = {
  employee: ['employeeCode', 'name', 'town'],
  org: ['code', 'name'],
  activity: ['clientRequestId', 'activityKind', 'stateCode', 'month', 'town', 'employeeCode'],
  patrol: ['clientRequestId', 'town', 'employeeCode', 'inspectDate'],
  hazard: ['clientRequestId', 'town', 'employeeCode', 'status'],
  training: ['clientRequestId', 'activityKind', 'stateCode', 'month', 'town', 'employeeCode'],
  attachment: ['parentEntity', 'parentLegacyId', 'objectKey', 'mimeType', 'sizeBytes', 'sha256'],
};

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function assertSafeDb(name) {
  if (!name || !/^(test_[A-Za-z0-9_]+|[A-Za-z0-9_]+_test)$/.test(name) || name.toLowerCase() === 'safety_dashboard') {
    throw new Error(`[legacy-migration] 拒绝在非隔离测试库执行: ${name || '(empty)'}`);
  }
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_LINE', message: '源记录必须是 JSON 对象' };
  }
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  const entity = typeof raw.entity === 'string' ? raw.entity.trim() : '';
  const legacyId = raw.legacyId === undefined || raw.legacyId === null ? '' : String(raw.legacyId).trim();
  if (!source) return { ok: false, code: 'MISSING_SOURCE', message: '缺少 source（如 h5 / feishu）' };
  if (!entity) return { ok: false, code: 'MISSING_ENTITY', message: '缺少 entity' };
  if (!legacyId) return { ok: false, code: 'MISSING_LEGACY_ID', message: '缺少 legacyId' };
  if (!Object.prototype.hasOwnProperty.call(ENTITY_REQUIRED, entity)) {
    return { ok: false, code: 'UNSUPPORTED_ENTITY', message: `不支持的 entity=${entity}` };
  }
  const payload = raw.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, code: 'MISSING_PAYLOAD', message: '缺少 payload 对象' };
  }
  const missing = ENTITY_REQUIRED[entity].filter((k) => {
    const v = payload[k];
    return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  });
  if (missing.length) {
    return { ok: false, code: 'MISSING_REQUIRED_FIELD', message: `缺少必填字段: ${missing.join(', ')}` };
  }
  if (entity === 'activity' || entity === 'training') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(payload.month))) {
      return { ok: false, code: 'INVALID_MONTH', message: 'month 必须为 YYYY-MM' };
    }
    if (!['uploaded', 'not_held'].includes(String(payload.stateCode))) {
      return { ok: false, code: 'INVALID_STATE_CODE', message: 'stateCode 仅允许 uploaded / not_held' };
    }
    if (payload.stateCode === 'not_held' && !payload.noReason) {
      return { ok: false, code: 'MISSING_NO_REASON', message: 'not_held 必须提供 noReason' };
    }
  }
  if (entity === 'attachment') {
    const size = Number(payload.sizeBytes);
    if (!Number.isFinite(size) || size <= 0) return { ok: false, code: 'INVALID_ATTACHMENT_SIZE', message: 'sizeBytes 必须 > 0' };
    if (!/^[a-f0-9]{64}$/i.test(String(payload.sha256))) return { ok: false, code: 'INVALID_ATTACHMENT_SHA256', message: 'sha256 必须为 64 位十六进制' };
    if (!['patrol', 'hazard', 'training_activity', 'employee_induction', 'activity'].includes(String(payload.parentEntity))) {
      return { ok: false, code: 'INVALID_PARENT_ENTITY', message: 'attachment.parentEntity 非法' };
    }
  }
  const normalized = {
    legacyId,
    entity,
    source,
    status: entity === 'attachment' ? 'child' : (payload.stateCode || payload.status || 'active'),
    employeeCode: payload.employeeCode ? String(payload.employeeCode) : null,
    town: payload.town || null,
    parentEntity: payload.parentEntity || null,
    parentLegacyId: payload.parentLegacyId !== undefined ? String(payload.parentLegacyId) : (raw.parentLegacyId !== undefined ? String(raw.parentLegacyId) : null),
    payload,
  };
  const payloadText = JSON.stringify(canonicalize(raw));
  return { ok: true, source, entity, legacyId, parentEntity: normalized.parentEntity, parentLegacyId: normalized.parentLegacyId, normalized, payloadSha256: sha256(payloadText) };
}

function parseJsonl(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      out.push({ lineNo: i + 1, parsed: false, rawSha256: sha256(line), error: { code: 'INVALID_JSON', message: err.message } });
      continue;
    }
    out.push({ lineNo: i + 1, parsed: true, raw, rawSha256: sha256(line) });
  }
  return out;
}

async function ensureLedgerTables(client) {
  for (const file of ['007_r04_legacy_migration_ledger.sql', '008_r04_legacy_batch_partial_status.sql', '009_r04_legacy_batch_status_width.sql']) {
    const ddl = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', file), 'utf8');
    await client.query(ddl);
  }
}

const FORMAL_ACTIVITY_KINDS = ['daily_training', 'monthly_training', 'weekly_meeting', 'driver_three_check', 'onboarding'];

/** 正式业务表写入：仅 activity/training → training_activity_records；员工身份按 employee_code 精确解析，失败即隔离。 */
async function applyFormalActivity(client, { batchId, v, lineNo }) {
  const p = v.normalized.payload;
  if (!FORMAL_ACTIVITY_KINDS.includes(String(p.activityKind))) {
    return { ok: false, code: 'INVALID_ACTIVITY_KIND', message: `activityKind 不在正式表约束内: ${p.activityKind}` };
  }
  if (p.stateCode === 'not_held' && !p.noReason) {
    return { ok: false, code: 'MISSING_NO_REASON', message: 'not_held 必须提供 noReason' };
  }
  const empRes = await client.query(
    `SELECT id, employee_code, name, department FROM public.employee
     WHERE employee_code = $1 AND COALESCE(is_deleted, false) = false LIMIT 1`,
    [String(p.employeeCode)]
  );
  if (!empRes.rows.length) {
    return { ok: false, code: 'EMPLOYEE_MAP_NOT_FOUND', message: `未找到有效员工 employee_code=${p.employeeCode}，禁止按姓名推断` };
  }
  const emp = empRes.rows[0];
  // FIXUP02 WP-B：迁移状态三态解析（显式作废 / 显式有效 / 来源缺失）。
  // 未知状态 fail-closed；来源缺失不再被当作“显式 active”覆盖正式库已有状态。
  const legacyStatusRaw = p.recordStatus ?? p.record_status ?? p.legacyStatus ?? p.status;
  const hasLegacyStatus = legacyStatusRaw !== undefined && legacyStatusRaw !== null && String(legacyStatusRaw).trim() !== '';
  const legacyStatus = hasLegacyStatus ? String(legacyStatusRaw).trim().toLowerCase() : '';
  let sourceRecordStatus = 'unspecified';
  if (hasLegacyStatus) {
    if (['voided', '已作废'].includes(legacyStatus)) sourceRecordStatus = 'voided';
    else if (['active', 'valid', '有效'].includes(legacyStatus)) sourceRecordStatus = 'active';
    else {
      return { ok: false, code: 'INVALID_RECORD_STATUS', message: `不支持的 recordStatus=${legacyStatusRaw}，拒绝迁移以避免改变历史状态` };
    }
  }
  const legacyKey = `${v.source}:${v.entity}:${v.legacyId}`;
  if (legacyKey.length > 56) {
    return { ok: false, code: 'LEGACY_KEY_TOO_LONG', message: 'legacy client_request_id 超过 64 字符' };
  }
  const clientRequestId = `legacy:${legacyKey}`;
  const recordNo = `LEG-${sha256(legacyKey).slice(0, 20)}`;
  // 同一 legacy 业务主键并发迁移时按事务级 advisory lock 串行化，避免两次运行同时判定为“不存在”后重复建行/重复事件。
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [clientRequestId]);
  const existingRes = await client.query(
    `SELECT id, record_status, sync_revision FROM public.training_activity_records
      WHERE client_request_id = $1 FOR UPDATE`,
    [clientRequestId]
  );
  const existing = existingRes.rows && existingRes.rows[0];

  const markLedgerMapped = async (pgId) => {
    await client.query(
      `UPDATE public.legacy_migration_records
       SET status='mapped', target_table='training_activity_records', target_pg_id=$3, updated_at=now()
       WHERE source=$1 AND entity=$2 AND legacy_id=$4`,
      [v.source, v.entity, Number(pgId), v.legacyId]
    );
  };

  const auditStatusDecision = async ({ action, event, previousStatus, targetStatus, pgId }) => {
    // sys_operation_log 为正式审计表；按 legacyKey + 生命周期事件去重，重复迁移/新批次重放不产生重复审计。
    const detail = {
      legacyKey, legacyId: v.legacyId, source: v.source, entity: v.entity, batchId,
      sourceRecordStatus, previousStatus, targetStatus, pgId: Number(pgId), event,
    };
    await client.query(
      `INSERT INTO public.sys_operation_log (user_id, username, action, module, description, detail)
       SELECT 0, 'legacy-migration', $1::varchar(50), 'legacy_migration', $2::text, $3::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM public.sys_operation_log
          WHERE module = 'legacy_migration' AND action = $1::varchar(50)
            AND detail->>'legacyKey' = $4::text AND detail->>'event' = $5::text
       )`,
      [action, `legacy migration ${event}: ${legacyKey}`, JSON.stringify(detail), legacyKey, event]
    );
  };

  if (existing) {
    const existingStatus = String(existing.record_status);
    // 更新策略：历史迁移对已存在业务记录“只允许单向 active -> voided”，绝不覆盖业务字段，绝不把 voided 复活为 active。
    if (existingStatus === 'voided') {
      if (sourceRecordStatus === 'active') {
        await auditStatusDecision({ action: 'legacy_migration_status_preserved', event: 'preserved_voided_on_explicit_active', previousStatus: 'voided', targetStatus: 'voided', pgId: existing.id });
        await markLedgerMapped(existing.id);
        return { ok: true, pgId: Number(existing.id), clientRequestId, recordStatus: 'voided', statusChanged: false, decision: 'PRESERVED_VOIDED_OVERRIDES_EXPLICIT_ACTIVE' };
      }
      if (sourceRecordStatus === 'unspecified') {
        await auditStatusDecision({ action: 'legacy_migration_status_preserved', event: 'preserved_voided_on_missing_status', previousStatus: 'voided', targetStatus: 'voided', pgId: existing.id });
        await markLedgerMapped(existing.id);
        return { ok: true, pgId: Number(existing.id), clientRequestId, recordStatus: 'voided', statusChanged: false, decision: 'PRESERVED_VOIDED_ON_MISSING_STATUS' };
      }
      // existing voided + source voided：幂等，不改业务行、不重复审计/Outbox。
      await markLedgerMapped(existing.id);
      return { ok: true, pgId: Number(existing.id), clientRequestId, recordStatus: 'voided', statusChanged: false, decision: 'UNCHANGED_VOIDED' };
    }
    if (sourceRecordStatus === 'voided') {
      const updated = await client.query(
        `UPDATE public.training_activity_records
            SET record_status = 'voided', sync_revision = sync_revision + 1, updated_at = now()
          WHERE id = $1 AND record_status = 'active'
          RETURNING id, record_status, sync_revision, biz_uuid, record_no, activity_kind`,
        [Number(existing.id)]
      );
      const row = updated.rows && updated.rows[0];
      if (!row) throw new Error(`MIGRATION_CONCURRENT_STATUS_CONFLICT id=${existing.id}`);
      const syncRevision = Number(row.sync_revision);
      const outboxRes = await client.query(
        `INSERT INTO public.pg_sync_outbox
           (aggregate_type, aggregate_id, sync_revision, event_type, payload)
         VALUES ('activity', $1, $2, 'void', $3::jsonb)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [Number(row.id), syncRevision, JSON.stringify({
          aggregateType: 'activity', bizUuid: row.biz_uuid, recordNo: row.record_no,
          activityKind: row.activity_kind, recordStatus: 'voided', syncRevision,
          voidReason: 'legacy_backfill_explicit_voided',
        })]
      );
      await auditStatusDecision({ action: 'legacy_migration_status_change', event: 'active_to_voided', previousStatus: 'active', targetStatus: 'voided', pgId: row.id });
      await markLedgerMapped(row.id);
      return {
        ok: true, pgId: Number(row.id), clientRequestId, recordStatus: 'voided', statusChanged: true,
        decision: 'VOIDED_FROM_EXPLICIT_LEGACY', syncRevision, outboxId: outboxRes.rows && outboxRes.rows[0] ? outboxRes.rows[0].id : null,
      };
    }
    // existing active + 来源显式 active / 缺失状态：不覆盖正式业务字段与迁移批次归属，保持幂等。
    await markLedgerMapped(existing.id);
    return { ok: true, pgId: Number(existing.id), clientRequestId, recordStatus: 'active', statusChanged: false, decision: 'UNCHANGED_ACTIVE' };
  }

  // 正式库不存在的历史记录：仅首次导入。来源缺失状态时仅对新行默认 active，来源明确 voided 时直接为 voided。
  const recordStatus = sourceRecordStatus === 'voided' ? 'voided' : 'active';
  const inserted = await client.query(
    `INSERT INTO public.training_activity_records
       (record_no, batch_no, activity_kind, training_category, state_code, no_reason,
        submitter_employee_id, submitter_name, submitter_dept, submitter_role_label,
        town, month, review_status, record_status, client_request_id, remark, migration_batch_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',$16,$13,$14,$15)
     ON CONFLICT (client_request_id) DO NOTHING
     RETURNING id, record_status, sync_revision`,
    [
      recordNo, String(batchId).slice(0, 32), String(p.activityKind), p.trainingCategory || null,
      String(p.stateCode), p.stateCode === 'not_held' ? String(p.noReason).slice(0, 100) : null,
      emp.id, emp.name, emp.department || 'legacy-import', p.roleLabel || null,
      String(p.town), String(p.month), clientRequestId,
      p.remark ? String(p.remark).slice(0, 200) : `migrated from ${legacyKey}`, batchId, recordStatus,
    ]
  );
  const insertedRow = inserted.rows && inserted.rows[0];
  if (!insertedRow) return { ok: false, code: 'MIGRATION_CONCURRENT_CONFLICT', message: `并发创建冲突，请重试: ${clientRequestId}` };
  const pgId = Number(insertedRow.id);
  await auditStatusDecision({ action: 'legacy_migration_import', event: `imported_${recordStatus}`, previousStatus: null, targetStatus: recordStatus, pgId });
  await markLedgerMapped(pgId);
  return { ok: true, pgId, clientRequestId, recordStatus, statusChanged: false, decision: sourceRecordStatus === 'voided' ? 'IMPORTED_VOIDED' : (sourceRecordStatus === 'unspecified' ? 'IMPORTED_ACTIVE_MISSING_STATUS' : 'IMPORTED_ACTIVE') };
}

/** 正式附件元数据写入：仅当父业务记录已映射到正式表时写入 biz_attachments(staging)，不伪造 bound/COS 对象。 */
async function applyFormalAttachment(client, { batchId, v }) {
  const p = v.normalized.payload;
  if (!['activity', 'training'].includes(String(v.parentEntity))) {
    return { ok: false, code: 'ATTACHMENT_PARENT_DOMAIN_UNSUPPORTED', message: `暂仅支持 activity/training 附件正式映射，实际=${v.parentEntity}` };
  }
  const parent = (await client.query(
    `SELECT target_table, target_pg_id FROM public.legacy_migration_records
     WHERE source=$1 AND entity=$2 AND legacy_id=$3 AND target_pg_id IS NOT NULL LIMIT 1`,
    [v.source, v.parentEntity, v.parentLegacyId]
  )).rows[0];
  if (!parent || parent.target_table !== 'training_activity_records') {
    return { ok: false, code: 'ATTACHMENT_PARENT_NOT_MAPPED', message: `父记录未映射正式表: ${v.parentEntity}:${v.parentLegacyId}` };
  }
  if (!['image/jpeg', 'image/png'].includes(String(p.mimeType))) {
    return { ok: false, code: 'ATTACHMENT_MIME_UNSUPPORTED', message: `mimeType 不允许: ${p.mimeType}` };
  }
  if (!p.uploaderUsername) {
    return { ok: false, code: 'ATTACHMENT_UPLOADER_REQUIRED', message: '正式附件必须提供 uploaderUsername 精确映射 users.id，禁止猜测' };
  }
  const user = (await client.query('SELECT id FROM public.users WHERE username=$1 LIMIT 1', [String(p.uploaderUsername)])).rows[0];
  if (!user) return { ok: false, code: 'UPLOADER_MAP_NOT_FOUND', message: `未找到上传用户 username=${p.uploaderUsername}` };
  const inserted = await client.query(
    `INSERT INTO public.biz_attachments
       (biz_type, biz_id, slot, sort_no, storage_provider, bucket, object_key, original_name,
        mime_type, size_bytes, sha256, status, uploader_user_id, legacy_feishu_file_token,
        legacy_source_base, migration_batch_id)
     VALUES ('training_activity',$1,$2,0,'cos','legacy-pending-cos',$3,$4,$5,$6,$7,'staging',$8,$9,$10,$11)
     ON CONFLICT (object_key) DO UPDATE SET
       biz_type=EXCLUDED.biz_type, biz_id=EXCLUDED.biz_id, slot=EXCLUDED.slot,
       original_name=EXCLUDED.original_name, mime_type=EXCLUDED.mime_type,
       size_bytes=EXCLUDED.size_bytes, sha256=EXCLUDED.sha256,
       legacy_feishu_file_token=EXCLUDED.legacy_feishu_file_token,
       legacy_source_base=EXCLUDED.legacy_source_base,
       migration_batch_id=EXCLUDED.migration_batch_id, updated_at=now()
     RETURNING id`,
    [parent.target_pg_id, p.kind || 'legacy', String(p.objectKey), p.originalName || null,
      String(p.mimeType), Number(p.sizeBytes), String(p.sha256).toLowerCase(), user.id,
      p.fileToken ? String(p.fileToken) : v.legacyId, String(v.source), batchId]
  );
  const pgId = Number(inserted.rows[0].id);
  await client.query(
    `UPDATE public.legacy_migration_records
     SET status='mapped', target_table='biz_attachments', target_pg_id=$3, updated_at=now()
     WHERE source=$1 AND entity=$2 AND legacy_id=$4`,
    [v.source, v.entity, pgId, v.legacyId]
  );
  return { ok: true, pgId, stagingOnly: true };
}

async function runMigration({ client, inputText, sourceFile = 'memory.jsonl', batchId, dryRun = false, resume = false, failAfter = null, formal = false }) {
  assertSafeDb((await client.query('SELECT current_database() AS db')).rows[0].db);
  await ensureLedgerTables(client);
  const lines = parseJsonl(inputText);
  const sourceSha = sha256(inputText);
  const totalLines = lines.length;
  if (!batchId) throw new Error('必须显式提供 batchId');

  // 预扫描：分离合法规范化记录、失败行、父记录集合（用于附件孤儿判定）
  const valid = [];
  const preFailures = [];
  const parentKeySet = new Set();
  for (const item of lines) {
    if (!item.parsed) {
      preFailures.push({ lineNo: item.lineNo, code: item.error.code, message: item.error.message, entity: null, legacyId: null, rawSha256: item.rawSha256 });
      continue;
    }
    const norm = normalizeRecord(item.raw);
    if (!norm.ok) {
      preFailures.push({
        lineNo: item.lineNo, code: norm.code, message: norm.message,
        entity: item.raw && item.raw.entity ? String(item.raw.entity) : null,
        legacyId: item.raw && item.raw.legacyId !== undefined ? String(item.raw.legacyId) : null,
        rawSha256: item.rawSha256,
      });
      continue;
    }
    valid.push({ lineNo: item.lineNo, ...norm });
    if (norm.entity !== 'attachment') parentKeySet.add(`${norm.source}:${norm.entity}:${norm.legacyId}`);
  }
  const uniqueKeys = new Set(valid.map((v) => `${v.source}:${v.entity}:${v.legacyId}`));

  if (dryRun && !resume) {
    await client.query('BEGIN');
  }
  let checkpoint = 0;
  let processed = 0;
  try {
    if (!dryRun) {
      await client.query(
        `INSERT INTO public.legacy_migration_batches (batch_id, source_file, source_sha256, dry_run, status, total_lines)
         VALUES ($1,$2,$3,false,'running',$4)
         ON CONFLICT (batch_id) DO UPDATE SET updated_at = now(),
           status = CASE WHEN legacy_migration_batches.status IN ('completed','completed_with_errors') THEN legacy_migration_batches.status ELSE 'running' END,
           last_error = NULL`,
        [batchId, sourceFile, sourceSha, totalLines]
      );
      const b = (await client.query('SELECT checkpoint_line, status FROM public.legacy_migration_batches WHERE batch_id=$1', [batchId])).rows[0];
      if (b.status === 'completed' || b.status === 'completed_with_errors') {
        return buildReconcile(client, batchId, { alreadyCompleted: true });
      }
      checkpoint = resume ? Number(b.checkpoint_line || 0) : 0;
      if (!resume) {
        await client.query('DELETE FROM public.legacy_migration_failures WHERE batch_id=$1', [batchId]);
        await client.query('DELETE FROM public.legacy_migration_records WHERE batch_id=$1', [batchId]);
        await client.query('UPDATE public.legacy_migration_batches SET checkpoint_line=0, processed_lines=0, staged_count=0, orphan_count=0, failed_count=0 WHERE batch_id=$1', [batchId]);
      }
      await client.query('UPDATE public.legacy_migration_batches SET total_lines=$2, source_sha256=$3 WHERE batch_id=$1', [batchId, totalLines, sourceSha]);
    }

    const handled = new Map();
    for (const v of valid) handled.set(v.lineNo, v);
    const failMap = new Map(preFailures.map((f) => [f.lineNo, f]));
    const lineNumbers = [...new Set([...handled.keys(), ...failMap.keys()])].sort((a, b) => a - b);
    let stagedSince = 0; let orphanSince = 0; let failedSince = 0;

    for (const lineNo of lineNumbers) {
      if (lineNo <= checkpoint) continue;
      let outcome = 'failed';
      if (!dryRun) await client.query('BEGIN');
      try {
        const f = failMap.get(lineNo);
        if (f) {
          if (!dryRun) {
            await client.query(
              `INSERT INTO public.legacy_migration_failures (batch_id, line_no, entity, legacy_id, error_code, error_message, raw_sha256)
               VALUES ($1,$2,$3,$4,$5,$6,$7)
               ON CONFLICT (batch_id, line_no) DO UPDATE SET error_code=EXCLUDED.error_code, error_message=EXCLUDED.error_message,
                 entity=EXCLUDED.entity, legacy_id=EXCLUDED.legacy_id, raw_sha256=EXCLUDED.raw_sha256`,
              [batchId, lineNo, f.entity, f.legacyId, f.code, f.message, f.rawSha256]
            );
          }
          failedSince += 1;
        } else {
          const v = handled.get(lineNo);
          let status = 'staged';
          if (v.entity === 'attachment') {
            const key = `${v.source}:${v.parentEntity}:${v.parentLegacyId}`;
            if (!parentKeySet.has(key)) status = 'orphan';
          }
          if (!dryRun) {
            await client.query(
              `INSERT INTO public.legacy_migration_records
                 (batch_id, source, entity, legacy_id, legacy_parent_id, normalized, payload_sha256, status, first_seen_line)
               VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)
               ON CONFLICT (source, entity, legacy_id) DO UPDATE SET
                 batch_id = EXCLUDED.batch_id,
                 legacy_parent_id = EXCLUDED.legacy_parent_id,
                 normalized = EXCLUDED.normalized,
                 payload_sha256 = EXCLUDED.payload_sha256,
                 status = EXCLUDED.status,
                 target_table = NULL,
                 target_pg_id = NULL,
                 updated_at = now()`,
              [batchId, v.source, v.entity, v.legacyId, v.parentLegacyId, JSON.stringify(v.normalized), v.payloadSha256, status, lineNo]
            );
            if (formal && status === 'staged' && (v.entity === 'activity' || v.entity === 'training' || v.entity === 'attachment')) {
              const applied = v.entity === 'attachment'
                ? await applyFormalAttachment(client, { batchId, v })
                : await applyFormalActivity(client, { batchId, v, lineNo });
              if (!applied.ok) {
                await client.query(
                  `INSERT INTO public.legacy_migration_failures (batch_id, line_no, entity, legacy_id, error_code, error_message, raw_sha256)
                   VALUES ($1,$2,$3,$4,$5,$6,$7)
                   ON CONFLICT (batch_id, line_no) DO UPDATE SET error_code=EXCLUDED.error_code, error_message=EXCLUDED.error_message,
                     entity=EXCLUDED.entity, legacy_id=EXCLUDED.legacy_id, raw_sha256=EXCLUDED.raw_sha256`,
                  [batchId, lineNo, v.entity, v.legacyId, applied.code, applied.message, v.payloadSha256]
                );
                outcome = 'failed';
              } else {
                outcome = 'mapped';
              }
            }
            await client.query(
              `INSERT INTO public.legacy_migration_batches
                 (batch_id, source_file, source_sha256, dry_run, status, total_lines, processed_lines, staged_count, orphan_count, failed_count, checkpoint_line)
               VALUES ($1,$2,$3,false,'running',$4,$5,$6,$7,$8,$9)
               ON CONFLICT (batch_id) DO UPDATE SET
                 processed_lines = EXCLUDED.processed_lines,
                 staged_count = EXCLUDED.staged_count,
                 orphan_count = EXCLUDED.orphan_count,
                 failed_count = EXCLUDED.failed_count,
                 checkpoint_line = EXCLUDED.checkpoint_line,
                 updated_at = now()`,
              [batchId, sourceFile, sourceSha, totalLines,
                Number((await client.query('SELECT processed_lines FROM public.legacy_migration_batches WHERE batch_id=$1', [batchId])).rows[0].processed_lines || 0) + 1,
                Number((await client.query('SELECT staged_count FROM public.legacy_migration_batches WHERE batch_id=$1', [batchId])).rows[0].staged_count || 0) + (status === 'staged' ? 1 : 0),
                Number((await client.query('SELECT orphan_count FROM public.legacy_migration_batches WHERE batch_id=$1', [batchId])).rows[0].orphan_count || 0) + (status === 'orphan' ? 1 : 0),
                Number((await client.query('SELECT failed_count FROM public.legacy_migration_batches WHERE batch_id=$1', [batchId])).rows[0].failed_count || 0),
                lineNo]
            );
          }
          if (status === 'staged') stagedSince += 1; else orphanSince += 1;
          outcome = status;
        }
        if (!dryRun) {
          await client.query('UPDATE public.legacy_migration_batches SET checkpoint_line=$2, processed_lines=processed_lines WHERE batch_id=$1', [batchId, lineNo]);
          await client.query('COMMIT');
        }
      } catch (err) {
        if (!dryRun) await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
      processed += 1;
      if (failAfter !== null && processed >= failAfter) {
        if (!dryRun) {
          await client.query('UPDATE public.legacy_migration_batches SET status=\'failed\', last_error=$2 WHERE batch_id=$1', [batchId, `simulated interruption after ${processed} records`]);
        }
        const simulated = new Error(`SIMULATED_INTERRUPTION after ${processed} records`);
        simulated.code = 'SIMULATED_INTERRUPTION';
        throw simulated;
      }
    }

    if (dryRun) {
      await client.query('ROLLBACK').catch(() => {});
      const expected = buildExpected(lines);
      const uniqueMap = new Map();
      for (const v of valid) uniqueMap.set(`${v.source}:${v.entity}:${v.legacyId}`, v);
      let dryStaged = 0; let dryOrphan = 0;
      for (const v of uniqueMap.values()) {
        if (v.entity === 'attachment' && !parentKeySet.has(`${v.source}:${v.parentEntity}:${v.parentLegacyId}`)) dryOrphan += 1;
        else dryStaged += 1;
      }
      return { dryRun: true, batchId, totalLines, uniqueRecords: uniqueKeys.size, staged: dryStaged, orphan: dryOrphan, failed: preFailures.length, duplicateLines: valid.length - uniqueKeys.size, expected, checkpoint: 0 };
    }

    // 完成批次：以控制面真实唯一记录为准重算计数（重复行不重复计数，重复执行幂等）
    const recCounts = (await client.query(
      `SELECT status, count(*)::int AS n FROM public.legacy_migration_records WHERE batch_id=$1 GROUP BY status`, [batchId]
    )).rows;
    const staged = recCounts.filter((r) => r.status !== 'orphan').reduce((s, r) => s + Number(r.n || 0), 0);
    const orphan = Number((recCounts.find((r) => r.status === 'orphan') || { n: 0 }).n);
    const failed = Number((await client.query('SELECT count(*)::int AS n FROM public.legacy_migration_failures WHERE batch_id=$1', [batchId])).rows[0].n);
    const lastLine = totalLines;
    const finalStatus = failed > 0 || orphan > 0 ? 'completed_with_errors' : 'completed';
    await client.query(
      `UPDATE public.legacy_migration_batches SET status=$7, processed_lines=$2, staged_count=$3, orphan_count=$4, failed_count=$5,
         checkpoint_line=$6, last_error=$8, updated_at=now(), completed_at=now() WHERE batch_id=$1`,
      [batchId, totalLines, staged, orphan, failed, lastLine, finalStatus,
        failed > 0 ? 'PARTIAL_FAILURES' : (orphan > 0 ? 'ORPHAN_ATTACHMENTS' : null)]
    );
    return buildReconcile(client, batchId, { totalLines, uniqueRecords: uniqueKeys.size, duplicateLines: valid.length - uniqueKeys.size, formal });
  } catch (err) {
    if (dryRun) await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

function buildExpected(lines) {
  const byEntity = {};
  let invalid = 0;
  const validList = [];
  for (const item of lines) {
    if (!item.parsed) { invalid += 1; continue; }
    const n = normalizeRecord(item.raw);
    if (!n.ok) { invalid += 1; continue; }
    validList.push(n);
  }
  const parentSet = new Set(validList.filter((v) => v.entity !== 'attachment').map((v) => `${v.source}:${v.entity}:${v.legacyId}`));
  for (const v of validList) {
    const key = `${v.source}:${v.entity}`;
    byEntity[key] = byEntity[key] || { staged: 0, orphan: 0, total: 0 };
    byEntity[key].total += 1;
    if (v.entity === 'attachment' && !parentSet.has(`${v.source}:${v.parentEntity}:${v.parentLegacyId}`)) byEntity[key].orphan += 1;
    else byEntity[key].staged += 1;
  }
  return { byEntity, failedLines: invalid, uniqueRecords: new Set(validList.map((v) => `${v.source}:${v.entity}:${v.legacyId}`)).size, duplicateLines: validList.length - new Set(validList.map((v) => `${v.source}:${v.entity}:${v.legacyId}`)).size };
}

async function buildReconcile(client, batchId, extra = {}) {
  const batch = (await client.query('SELECT * FROM public.legacy_migration_batches WHERE batch_id=$1', [batchId])).rows[0];
  if (!batch) throw new Error(`未找到迁移批次 ${batchId}`);
  const rec = (await client.query(
    `SELECT source, entity, status, count(*)::int AS n FROM public.legacy_migration_records
     WHERE batch_id=$1 GROUP BY source, entity, status ORDER BY source, entity, status`, [batchId]
  )).rows;
  const fail = (await client.query(
    `SELECT error_code, count(*)::int AS n FROM public.legacy_migration_failures WHERE batch_id=$1 GROUP BY error_code ORDER BY error_code`, [batchId]
  )).rows;
  const orphans = (await client.query(
    `SELECT source, entity, legacy_id, legacy_parent_id FROM public.legacy_migration_records
     WHERE batch_id=$1 AND status='orphan' ORDER BY entity, legacy_id`, [batchId]
  )).rows;
  const actualStaged = rec.filter((r) => r.status !== 'orphan').reduce((s, r) => s + r.n, 0);
  const actualOrphan = rec.filter((r) => r.status === 'orphan').reduce((s, r) => s + r.n, 0);
  const actualFailed = fail.reduce((s, r) => s + r.n, 0);
  const formalRes = (await client.query(
    `SELECT target_table, count(*)::int AS mapped_records, count(DISTINCT target_pg_id)::int AS distinct_targets
     FROM public.legacy_migration_records WHERE batch_id=$1 AND target_pg_id IS NOT NULL AND target_table IS NOT NULL
     GROUP BY target_table ORDER BY target_table`, [batchId]
  )).rows;
  const formalByTable = {};
  for (const r of formalRes) formalByTable[r.target_table] = { mapped_records: Number(r.mapped_records), distinct_targets: Number(r.distinct_targets) };
  const formalTotal = Object.values(formalByTable).reduce((s, x) => s + x.mapped_records, 0);
  const failureDetails = (await client.query(
    `SELECT line_no, entity, legacy_id, error_code, error_message FROM public.legacy_migration_failures
     WHERE batch_id=$1 ORDER BY line_no`, [batchId]
  )).rows;
  return {
    batch_id: batchId,
    status: batch.status,
    last_error: batch.last_error,
    source_sha256: batch.source_sha256,
    total_lines: batch.total_lines,
    processed_lines: batch.processed_lines,
    checkpoint_line: batch.checkpoint_line,
    record_status_counts: rec,
    failure_code_counts: fail,
    failure_details: failureDetails,
    orphans,
    formal_target: {
      mapped_records_total: formalTotal,
      by_table: formalByTable,
    },
    totals: { staged: actualStaged, orphan: actualOrphan, failed: actualFailed },
    reconciled: ['completed', 'completed_with_errors'].includes(batch.status) && actualStaged === Number(batch.staged_count) && actualOrphan === Number(batch.orphan_count) && actualFailed === Number(batch.failed_count),
    ...extra,
  };
}

function parseArgs(argv) {
  const out = { dryRun: false, resume: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--resume') out.resume = true;
    else if (a === '--reconcile') out.reconcile = true;
    else if (a === '--input') out.input = argv[++i];
    else if (a === '--batch-id') out.batchId = argv[++i];
    else if (a === '--report-out') out.reportOut = argv[++i];
    else if (a === '--fail-after') out.failAfter = Number(argv[++i]);
    else if (a === '--formal') out.formal = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbName = process.env.DB_NAME;
  assertSafeDb(dbName);
  const { Pool } = require('pg');
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: require('./integration-gate').assertTestPort(process.env.DB_PORT, 'DB_PORT（历史迁移工具仅允许显式隔离端口）'),
    user: process.env.DB_USER || 'postgres',
    database: dbName,
    connectionTimeoutMillis: 5000,
    ...(process.env.DB_PASSWORD ? { password: process.env.DB_PASSWORD } : {}),
  });
  const client = await pool.connect();
  try {
    const actual = (await client.query('SELECT current_database() AS db')).rows[0].db;
    if (actual !== dbName) throw new Error(`连接库 ${actual} 与期望 ${dbName} 不一致`);
    let report;
    if (args.reconcile) {
      if (!args.batchId) throw new Error('--reconcile 需要 --batch-id');
      report = await buildReconcile(client, args.batchId);
    } else {
      if (!args.input || !args.batchId) throw new Error('需要 --input 与 --batch-id');
      const inputText = fs.readFileSync(path.resolve(args.input), 'utf8');
      report = await runMigration({
        client, inputText, sourceFile: path.basename(args.input), batchId: args.batchId,
        dryRun: args.dryRun, resume: args.resume,
        failAfter: args.failAfter !== undefined && Number.isFinite(args.failAfter) ? args.failAfter : null,
        formal: Boolean(args.formal),
      });
    }
    const text = JSON.stringify(report, null, 2) + '\n';
    if (args.reportOut) {
      fs.mkdirSync(path.dirname(path.resolve(args.reportOut)), { recursive: true });
      fs.writeFileSync(path.resolve(args.reportOut), text, 'utf8');
    }
    process.stdout.write(text);
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err.code ? `[${err.code}] ${err.message}` : (err.message || err)); process.exit(1); });
}
module.exports = { normalizeRecord, parseJsonl, runMigration, buildReconcile, buildExpected, assertSafeDb, applyFormalActivity };
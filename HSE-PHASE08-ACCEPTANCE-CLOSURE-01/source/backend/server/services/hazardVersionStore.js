'use strict';

/**
 * FIX06-ACCEPTANCE-01：public.hazard_versions 统一版本号分配与写入。
 *
 * 规则：
 *   - 版本号格式为 <major>.<minor>（数字段），首次写入为 1.0，后续按当前隐患已有
 *     版本的最大数值递增 minor（例如 1.0 -> 1.1 -> 1.2）。
 *   - 同一隐患的所有写入先在事务内对 public.hazards 行加 FOR UPDATE 锁，再读取已有
 *     版本并生成下一个版本号；配合迁移 011 的 UNIQUE (hazard_id, version) 约束，
 *     保证并发写入不会产生重复版本。
 *   - 本模块不吞异常：缺表、结构不兼容、唯一冲突或事务失败都会向调用方抛出，
 *     由上层事务整体 ROLLBACK（包括业务更新与 Outbox）。
 */

const VERSION_RE = /^(\d+)\.(\d+)$/;

function pickNextHazardVersion(rows) {
  const used = new Set();
  let maxMajor = 1n;
  let maxMinor = -1n;
  for (const row of rows || []) {
    const value = String((row && row.version) == null ? '' : row.version).trim();
    if (!value) continue;
    used.add(value);
    const match = VERSION_RE.exec(value);
    if (!match) continue;
    const major = BigInt(match[1]);
    const minor = BigInt(match[2]);
    if (major > maxMajor || (major === maxMajor && minor > maxMinor)) {
      maxMajor = major;
      maxMinor = minor;
    }
  }
  let nextMinor = maxMinor < 0n ? 0n : maxMinor + 1n;
  let candidate = `${maxMajor}.${nextMinor}`;
  while (used.has(candidate)) {
    nextMinor += 1n;
    candidate = `${maxMajor}.${nextMinor}`;
  }
  if (candidate.length > 32) {
    const err = new Error(`HAZARD_VERSION_OVERFLOW: ${candidate}`);
    err.code = 'HAZARD_VERSION_OVERFLOW';
    throw err;
  }
  return candidate;
}

async function allocateHazardVersion(client, hazardId, options = {}) {
  if (!client || typeof client.query !== 'function') {
    const err = new Error('HAZARD_VERSION_TX_REQUIRED: hazard_versions 写入需要有效数据库事务客户端');
    err.code = 'HAZARD_VERSION_TX_REQUIRED';
    throw err;
  }
  // 同一隐患串行分配版本号：父表行锁保证并发写入串行。
  // 状态流转/移动端写入调用方已经在本事务内对 hazards 行 FOR UPDATE，可传 lockParent=false 避免重复加锁；
  // 附件上传/删除等未显式锁父表行的路径保持默认 lockParent=true。
  if (options.lockParent !== false) {
    await client.query('SELECT id FROM public.hazards WHERE id=$1 FOR UPDATE', [hazardId]);
  }
  const res = await client.query(
    'SELECT version FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY id',
    [hazardId]
  );
  return pickNextHazardVersion(res && res.rows);
}

function requireVersionActor(changedBy) {
  const actor = String(changedBy == null ? '' : changedBy).trim();
  if (!actor || ['unknown', 'system'].includes(actor.toLowerCase())) {
    const err = new Error('HAZARD_VERSION_ACTOR_REQUIRED: 缺少真实操作人，拒绝写入隐患版本记录');
    err.code = 'HAZARD_VERSION_ACTOR_REQUIRED';
    throw err;
  }
  return actor.slice(0, 64);
}

async function insertHazardVersion(client, hazardId, changeType, summary, changedBy, options = {}) {
  const actor = requireVersionActor(changedBy);
  const version = await allocateHazardVersion(client, hazardId, options);
  // 保持既有参数兼容顺序：[hazardId, changeType, summary, changedBy, version]
  // 既有单元测试 mock 读取 params[1] 作为 change_type、params[3] 作为 changed_by。
  await client.query(
    `INSERT INTO hazard_versions (hazard_id, version, change_type, change_summary, changed_by)
     VALUES ($1, $5, $2, $3, $4)`,
    [hazardId, changeType, summary || null, actor, version]
  );
  return version;
}

module.exports = {
  VERSION_RE,
  pickNextHazardVersion,
  allocateHazardVersion,
  insertHazardVersion,
  requireVersionActor,
};

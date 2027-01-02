'use strict';

const engine = require('../db/migrations/schema-fingerprint-engine.cjs');

function base() {
  return {
    tables: ['a', 'b'],
    columns: { a: { id: { type: 'integer', nullable: false, default: null } }, b: { id: { type: 'integer', nullable: false, default: null } } },
    primaryKeys: { a: ['id'] },
    foreignKeys: [], uniqueConstraints: [], checkConstraints: [], indexes: [],
    counts: { tables: 2 }, fingerprint_sha256: 'base',
  };
}
function actualWith(pk) {
  return { ...base(), primaryKeys: pk, fingerprint_sha256: 'actual' };
}

describe('FIX02 WP-A bidirectional primary key fingerprint comparison', () => {
  test('missing primary key is rejected', () => {
    const r = engine.compareComplete(base(), actualWith({}), {});
    expect(r.ok).toBe(false);
    expect(r.issues.missingPrimaryKeys).toEqual([{ table: 'a', expected: ['id'] }]);
  });

  test('changed primary key is rejected', () => {
    const r = engine.compareComplete(base(), actualWith({ a: ['other'], b: ['id'] }), {});
    expect(r.ok).toBe(false);
    expect(r.issues.changedPrimaryKeys).toEqual([{ table: 'a', expected: ['id'], actual: ['other'] }]);
  });

  test('extra primary key on a baseline table without PK is fail-closed', () => {
    const r = engine.compareComplete(base(), actualWith({ a: ['id'], b: ['id'] }), {});
    expect(r.ok).toBe(false);
    expect(r.issues.extraPrimaryKeys).toEqual([{ table: 'b', actual: ['id'] }]);
    expect(r.issues.unknownExtraDifferences).toContainEqual({ kind: 'primaryKey', key: 'b' });
  });

  test('extra primary key only passes when explicitly mapped; MANUAL_BLOCK still fails', () => {
    const compat = { extraObjects: [{ kind: 'primaryKey', key: 'b', disposition: 'MIGRATION', mapping: 'test' }] };
    const ok = engine.compareComplete(base(), actualWith({ a: ['id'], b: ['id'] }), compat);
    expect(ok.ok).toBe(true);
    expect(ok.issues.mappedExtraDifferences).toHaveLength(1);
    const manual = engine.compareComplete(base(), actualWith({ a: ['id'], b: ['id'] }), { extraObjects: [{ kind: 'primaryKey', key: 'b', disposition: 'MANUAL_BLOCK', mapping: 'test' }] });
    expect(manual.ok).toBe(false);
    expect(manual.issues.extraPrimaryKeys).toEqual([]);
    expect(manual.issues.manualBlockDifferences).toHaveLength(1);
  });
});

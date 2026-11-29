import test from 'node:test';
import assert from 'node:assert/strict';
import { tickDecision, publishAfterConflict } from '../src/refresh-engine.mjs';

const SIG_A = 'remote-signature-a';
const SIG_B = 'remote-signature-b';
const bundleOf = (hash) => ({ hashes: { facts: hash } });

// —— tickDecision：探针分类 → 翻转决策 ——

test('tickDecision: unknown 分类必须抛出且带原因', () => {
  assert.throws(
    () => tickDecision({ classification: { unknown: true, reason: '探针不完整' }, tickCount: 1, fullEvery: 6 }),
    /探针不完整/,
  );
});

test('tickDecision: ownOnly 受 fullEvery 门控（0 = 从不兜底，这是 server 手动轮的口径）', () => {
  const ownOnly = { ownOnly: true, reason: '只有 PM 自己的写回' };
  assert.equal(tickDecision({ classification: ownOnly, tickCount: 6, fullEvery: 0 }).refresh, false);
  assert.equal(tickDecision({ classification: ownOnly, tickCount: 6, fullEvery: 6 }).refresh, true);
  assert.equal(tickDecision({ classification: ownOnly, tickCount: 3, fullEvery: 6 }).refresh, false);
  assert.equal(tickDecision({ classification: ownOnly, tickCount: 12, fullEvery: 6 }).refresh, true);
  const d = tickDecision({ classification: ownOnly, tickCount: 6, fullEvery: 6 });
  assert.equal(d.ownOnly, true);
  assert.equal(d.real, false);
});

test('tickDecision: fresh 旁路 ownOnly（CLI --fresh 语义），走 decideRefresh', () => {
  const d = tickDecision({
    classification: { ownOnly: true, reason: 'own' },
    prevSignature: null, nextSignature: SIG_A, tickCount: 3, fullEvery: 6, fresh: true,
  });
  assert.equal(d.refresh, true);
  assert.equal(d.real, true);
  assert.match(d.reason, /--fresh 强制/);
});

test('tickDecision: 远端真变化 → real 翻转；无变化 → 不翻', () => {
  const changed = tickDecision({ classification: { ownOnly: false }, prevSignature: SIG_A, nextSignature: SIG_B, tickCount: 5, fullEvery: 6 });
  assert.equal(changed.refresh, true);
  assert.equal(changed.real, true);
  const unchanged = tickDecision({ classification: { ownOnly: false }, prevSignature: SIG_A, nextSignature: SIG_A, tickCount: 5, fullEvery: 0 });
  assert.equal(unchanged.refresh, false);
  assert.equal(unchanged.real, false);
});

test('tickDecision: 远端确认已发布 → 非 real 决策不再重算（对账后避免打架）', () => {
  const d = tickDecision({
    classification: { ownOnly: true, reason: 'own' },
    tickCount: 6, fullEvery: 6, reconciledConfirmed: true,
  });
  assert.equal(d.refresh, false, 'ownOnly 兜底全量被对账结果压掉');
  const realChange = tickDecision({
    classification: { ownOnly: false },
    prevSignature: SIG_A, nextSignature: SIG_B, tickCount: 1, fullEvery: 6, reconciledConfirmed: true,
  });
  assert.equal(realChange.refresh, true, 'real 变化不受对账影响');
});

// —— publishAfterConflict：单写者冲突协议（sync → 探针 → 重算 → 只重试一次）——

const baseDeps = (overrides = {}) => {
  const calls = { sync: 0, probe: 0, auditFresh: 0, recordAudit: [], publish: [] };
  const deps = {
    bundle: bundleOf('sha256:' + 'a'.repeat(64)),
    sync: async () => { calls.sync += 1; return { status: 'updated' }; },
    probe: async () => { calls.probe += 1; return { snapshotComplete: true, headSha: '2'.repeat(40) }; },
    signatureOf: (p) => `sig-${p.headSha.slice(0, 1)}`,
    auditFresh: async () => { calls.auditFresh += 1; return { bundle: bundleOf('sha256:' + 'b'.repeat(64)), stdout: 'audit-tail' }; },
    recordAudit: (b, sig, p) => { calls.recordAudit.push({ hash: b.hashes.facts, sig, probe: p }); },
    publish: async (b, sig) => { calls.publish.push({ hash: b.hashes.facts, sig }); return { status: 'published', commit: 'c'.repeat(40) }; },
    ...overrides,
  };
  return { calls, deps };
};

test('publishAfterConflict: 成功路径 sync→探针→重算→记账→重发布一次', async () => {
  const { calls, deps } = baseDeps();
  const r = await publishAfterConflict(deps);
  assert.deepEqual(calls.sync, 1);
  assert.deepEqual(calls.probe, 1);
  assert.deepEqual(calls.auditFresh, 1);
  assert.deepEqual(calls.publish.length, 1);
  assert.deepEqual(calls.recordAudit, [{ hash: 'sha256:' + 'b'.repeat(64), sig: 'sig-2', probe: calls.recordAudit[0].probe }]);
  assert.equal(r.result.status, 'published');
  assert.equal(r.bundle.hashes.facts, 'sha256:' + 'b'.repeat(64));
  assert.equal(r.stdout, 'audit-tail');
});

test('publishAfterConflict: 同步结果不可信 → error 且不重算不发布', async () => {
  const { calls, deps } = baseDeps({ sync: async () => ({ status: 'untrusted' }) });
  const r = await publishAfterConflict(deps);
  assert.equal(r.result.status, 'error');
  assert.match(r.result.error, /冲突同步失败/);
  assert.deepEqual(calls.auditFresh, 0);
  assert.deepEqual(calls.publish, []);
  assert.equal(r.result.hash, 'sha256:' + 'a'.repeat(64), 'error 携带冲突前的包指纹');
});

test('publishAfterConflict: 重探针不完整 → 等待重试，不重算', async () => {
  const { calls, deps } = baseDeps({ probe: async () => ({ snapshotComplete: false }) });
  const r = await publishAfterConflict(deps);
  assert.match(r.result.error, /探针不完整/);
  assert.deepEqual(calls.auditFresh, 0);
});

test('publishAfterConflict: 重算失败/无包 → error 原样返回，只重试一次', async () => {
  const { calls, deps } = baseDeps({ auditFresh: async () => { throw new Error('audit boom'); } });
  const r = await publishAfterConflict(deps);
  assert.equal(r.result.status, 'error');
  assert.match(r.result.error, /audit boom/);
  assert.deepEqual(calls.publish, []);

  const again = baseDeps({ auditFresh: async () => ({ bundle: null }) });
  const r2 = await publishAfterConflict(again.deps);
  assert.match(r2.result.error, /未生成数据包/);
});

test('publishAfterConflict: 重试后仍冲突 → 原样返回冲突结果，不做第二次重试', async () => {
  const { calls, deps } = baseDeps({
    publish: async (b, sig) => {
      calls.publish.push({ hash: b.hashes.facts, sig });
      return { status: 'conflict', code: 'CONFLICT', hash: 'sha256:' + 'b'.repeat(64) };
    },
  });
  const r = await publishAfterConflict(deps);
  assert.equal(r.result.code, 'CONFLICT');
  assert.deepEqual(calls.publish.length, 1, '引擎内只重试一次，再冲突交给下一轮退避');
  assert.deepEqual(calls.auditFresh, 1);
});

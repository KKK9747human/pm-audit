import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchOnce } from '../src/watch.mjs';

// seen.json 只增不减会让长期 watch 的仓库无限膨胀。watchOnce 超过上限（5000）时应
// 修剪当前采集窗口之外的 sha；窗口内的新提交照常解读、照常登记。
test('watchOnce: seen 超上限时修剪窗口外 sha，窗口内新提交照常解读', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pm-seen-prune-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = 'prune-demo';
  const plan = { nodes: [{ id: 'A2', title: '被解读的任务', owner: 'A', est: 'S', deps: [] }] };
  mkdirSync(join(root, 'cache', id), { recursive: true });
  mkdirSync(join(root, 'projects', id), { recursive: true });
  writeFileSync(join(root, 'projects', id, 'project.json'), JSON.stringify({
    id, name: id, repo: 'acme/demo', members: { A: { name: 'A' } }, plan: 'plan.json', localRepo: null,
  }));
  writeFileSync(join(root, 'projects', id, 'plan.json'), JSON.stringify({ project: id, nodes: plan.nodes }));

  const seenOutside = Array.from({ length: 5010 }, (_, i) => `old${String(i).padStart(6, '0')}`);
  const seenInWindow = 'aaaaaaaa';
  const newSha = 'bbbbbbbb';
  writeFileSync(join(root, 'cache', id, 'seen.json'), JSON.stringify({ shas: [...seenOutside, seenInWindow] }));
  writeFileSync(join(root, 'cache', id, 'raw.json'), JSON.stringify({
    branchCommits: [
      { name: 'main', sha: 'x'.repeat(40), commits: [{ sha: seenInWindow, message: '旧提交', date: '2026-11-28T00:00:00Z', author: 'a', parents: 1 }] },
      { name: 'task/A2', sha: 'y'.repeat(40), commits: [{ sha: newSha, message: '新功能提交', date: '2026-11-29T00:00:00Z', author: 'a', parents: 1 }] },
    ],
  }));

  const logs = [];
  const r = await watchOnce({ id, localRepo: null, plan }, root, { comment: false, log: (m) => logs.push(m) });

  assert.match(logs.join('\n'), /seen 修剪：5011 → 1/, '修剪日志应报告窗口外条目全部丢弃');
  assert.equal(r.written.length, 1, '窗口内的新提交照常解读');
  assert.match(r.written[0], /interpretations/, '解读文件落在 interpretations 目录');
  assert.match(readFileSync(r.written[0], 'utf8'), /新功能提交/);

  const seenAfter = JSON.parse(readFileSync(join(root, 'cache', id, 'seen.json'), 'utf8'));
  assert.deepEqual(seenAfter.shas, [seenInWindow, newSha], '合并写回只含窗口内 sha（修剪 + 新登记）');
  assert.ok(!seenAfter.shas.some((s) => s.startsWith('old')), '窗口外旧 sha 必须全部消失');
});

test('watchOnce: 未超上限时不触发修剪，行为不变', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pm-seen-noprune-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = 'small-demo';
  const plan = { nodes: [{ id: 'A1', title: 'x', owner: 'A', est: 'S', deps: [] }] };
  mkdirSync(join(root, 'cache', id), { recursive: true });
  mkdirSync(join(root, 'projects', id), { recursive: true });
  writeFileSync(join(root, 'projects', id, 'project.json'), JSON.stringify({
    id, name: id, repo: 'acme/demo', members: {}, plan: 'plan.json', localRepo: null,
  }));
  writeFileSync(join(root, 'projects', id, 'plan.json'), JSON.stringify({ project: id, nodes: plan.nodes }));
  writeFileSync(join(root, 'cache', id, 'seen.json'), JSON.stringify({ shas: ['aaaaaaaa'] }));
  writeFileSync(join(root, 'cache', id, 'raw.json'), JSON.stringify({
    branchCommits: [
      { name: 'main', sha: 'x'.repeat(40), commits: [{ sha: 'aaaaaaaa', message: '旧', date: '2026-11-28T00:00:00Z', author: 'a', parents: 1 }] },
      { name: 'main', sha: 'x'.repeat(40), commits: [{ sha: 'cccccccc', message: '[PM] 写回', date: '2026-11-29T00:00:00Z', author: 'a', parents: 1 }] },
    ],
  }));

  const logs = [];
  const r = await watchOnce({ id, localRepo: null, plan }, root, { comment: false, log: (m) => logs.push(m) });
  assert.doesNotMatch(logs.join('\n'), /seen 修剪/);
  assert.equal(r.written.length, 0, '[PM] 自身写回不解读');
  const seenAfter = JSON.parse(readFileSync(join(root, 'cache', id, 'seen.json'), 'utf8'));
  assert.deepEqual(seenAfter.shas, ['aaaaaaaa'], '无新提交走早退分支：seen 保持原样、不重写');
});

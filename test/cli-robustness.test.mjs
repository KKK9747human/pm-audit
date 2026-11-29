import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellSafe } from '../src/comment.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));

// —— shellSafe 单测 ——

test('shellSafe: 命令串里的 shell 元字符一律净化', () => {
  assert.equal(shellSafe('正常标题'), '正常标题');
  assert.equal(shellSafe('a"b'), "a'b", '双引号换单引号');
  assert.equal(shellSafe('a`b'), "a'b", '反引号（命令替换入口）');
  assert.equal(shellSafe('$(whoami)'), "'(whoami)", '$( 命令替换入口');
  assert.equal(shellSafe('${VAR}'), "'{VAR}");
  assert.equal(shellSafe('a\\b'), "a'b", '反斜杠');
  assert.equal(shellSafe('a\nb\rc'), 'a b c', '换行折成空格，命令不能被拆行');
  assert.equal(shellSafe(null), '');
});

// —— 集成：临时目录里拷贝 bin+src，跑真实 CLI ——

function makeTempCli(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pm-cli-robust-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(repo, 'src'), join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'bin'), { recursive: true });
  return dir;
}

function seedProject(dir, id, { title, repoName } = {}) {
  mkdirSync(join(dir, 'projects', id), { recursive: true });
  writeFileSync(join(dir, 'projects', id, 'project.json'), JSON.stringify({
    id,
    name: id,
    repo: repoName || 'acme/demo',
    defaultBranch: 'main',
    admin: 'Octo',
    members: { m1: { name: 'One', github: 'one' } },
    planSource: '',
    commitWindowDays: 30,
    staleDays: 5,
    activeWindowDays: 14,
    maxBranchesToScan: 8,
    plan: 'plan.json',
  }), 'utf8');
  writeFileSync(join(dir, 'projects', id, 'plan.json'), JSON.stringify({
    project: id,
    nodes: [{ id: 'A1', title: title || '普通任务', owner: 'm1', est: 'S', deps: [] }],
  }), 'utf8');
}

function runCli(dir, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(dir, 'bin', 'pmctl.mjs'), ...args], {
      cwd: dir,
      env: { ...process.env, PM_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('集成：pmctl list 里单个损坏数据包只标记该项目，不影响列表与其他项目', async (t) => {
  const dir = makeTempCli(t);
  cpSync(join(repo, 'bin', 'pmctl.mjs'), join(dir, 'bin', 'pmctl.mjs'));
  seedProject(dir, 'good');
  seedProject(dir, 'bad', { repoName: 'acme/broken' });
  mkdirSync(join(dir, 'data', 'bad'), { recursive: true });
  writeFileSync(join(dir, 'data', 'bad', 'bundle.pm.json'), '{"project": 截断的坏 JSON', 'utf8');

  const r = await runCli(dir, ['list']);
  assert.equal(r.code, 0, `list 应正常退出（stderr: ${r.err}）`);
  assert.match(r.out, /bad\t.*数据包损坏/, '坏包项目被显式标记');
  assert.match(r.out, /good\t/, '好项目照常列出（good 尚无审计数据，显示未审计属正常）');
});

test('集成：issues 生成的命令串净化标题里的 shell 元字符，非法仓库/成员被拒', async (t) => {
  const dir = makeTempCli(t);
  cpSync(join(repo, 'bin', 'pmctl.mjs'), join(dir, 'bin', 'pmctl.mjs'));
  seedProject(dir, 'evil', { title: '正常`id`与$(reboot)还有"x"' });
  const r = await runCli(dir, ['issues', 'evil']);
  assert.equal(r.code, 0, `issues 应正常退出（stderr: ${r.err}）`);
  assert.match(r.out, /gh issue create/);
  assert.doesNotMatch(r.out, /`|\$\(/, '输出命令串不得残留反引号或 $( 替换入口');
  assert.match(r.out, /正常'id'与'\(reboot\)还有'x/, '净化后的标题占位单引号');
  assert.match(r.out, /--repo acme\/demo/);
  assert.match(r.out, /--assignee one/, '合法成员照常带 assignee');

  const badRepo = makeTempCli(t);
  cpSync(join(repo, 'bin', 'pmctl.mjs'), join(badRepo, 'bin', 'pmctl.mjs'));
  seedProject(badRepo, 'ugly', { repoName: 'not a repo' });
  const r2 = await runCli(badRepo, ['issues', 'ugly']);
  assert.equal(r2.code, 1, `非法仓库地址必须报错退出（code ${r2.code}，out ${JSON.stringify(r2.out.slice(0, 200))}，err ${JSON.stringify(r2.err.slice(0, 200))}）`);
  assert.match(r2.err, /仓库地址不合法/);
});

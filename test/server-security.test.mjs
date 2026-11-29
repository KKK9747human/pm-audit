import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sampleProject, sampleRaw } from './lib/fixture.mjs';
import { buildFacts } from '../src/facts.mjs';
import { buildBundle } from '../src/bundle.mjs';

// 服务端安全面：请求体读取、来源门禁、planPath 收口、导入管理员门槛、CLI 参数解析。
// 单测用「切片加载」：只把目标函数抽进临时 ESM 模块真导入，不启动 server、不碰仓库状态。
const repo = fileURLToPath(new URL('../', import.meta.url));
const source = (file) => readFileSync(join(repo, file), 'utf8').replace(/\r\n/g, '\n');
const serverSource = source('server.mjs');
const cliSource = source('bin/pmctl.mjs');
const coreSource = source('public/js/core.js');

// 取一个顶层函数的完整源码：收尾大括号在第 0 列（与 refresh-flow.test 同一约定）。
function topLevelFunction(text, signature) {
  const from = text.indexOf(signature);
  assert.notEqual(from, -1, `entry marker missing: ${signature}`);
  const end = text.indexOf('\n}\n', from);
  assert.notEqual(end, -1, `function end missing: ${signature}`);
  return text.slice(from, end + 3);
}

const modules = new Map();
let sliceSeq = 0;
async function loadSlice(name, code) {
  if (!modules.has(name)) {
    const dir = mkdtempSync(join(tmpdir(), `pm-sec-${name.replace(/[^a-z0-9-]/gi, '')}-${++sliceSeq}-`));
    const file = join(dir, `${name.replace(/[^a-z0-9-]/gi, '') || 'slice'}.mjs`);
    writeFileSync(file, code, 'utf8');
    modules.set(name, import(pathToFileURL(file).href));
  }
  return modules.get(name);
}

async function* chunks(list) {
  for (const c of list) yield c;
}

// —— readBody：跨块 UTF-8、大小上限、JSON 解析 ——

test('readBody: 多字节字符跨块不再损坏（回归：逐 chunk toString 会产生 U+FFFD）', async () => {
  // 切片里没有 DEFAULT_BODY_LIMIT 常量，注入与 server.mjs 相同的值。
  const { readBody } = await loadSlice('readbody', `const DEFAULT_BODY_LIMIT = 1024 * 1024;\n${topLevelFunction(serverSource, 'async function readBody(')}\nexport { readBody };`);
  for (const ch of ['审', 'α', '😀']) {
    const text = `{"title":"项目进度${ch}测试"}`;
    const buf = Buffer.from(text, 'utf8');
    const charStart = Buffer.byteLength(text.slice(0, text.indexOf(ch)), 'utf8');
    const mid = charStart + Math.floor(Buffer.byteLength(ch, 'utf8') / 2);
    const parsed = await readBody(chunks([buf.subarray(0, mid), buf.subarray(mid)]));
    assert.equal(parsed.title, `项目进度${ch}测试`);
    assert.ok(!parsed.title.includes('\uFFFD'), '解码结果不得包含替换符');
  }
});

test('readBody: 超限抛 PAYLOAD_TOO_LARGE，空体给 {}，非法 JSON 有明确错误', async () => {
  const { readBody } = await loadSlice('readbody2', `const DEFAULT_BODY_LIMIT = 1024 * 1024;\n${topLevelFunction(serverSource, 'async function readBody(')}\nexport { readBody };`);
  await assert.rejects(() => readBody(chunks([Buffer.alloc(64), Buffer.alloc(64)]), 100), (err) => err.code === 'PAYLOAD_TOO_LARGE');
  assert.deepEqual(await readBody(chunks([])), {});
  await assert.rejects(() => readBody(chunks([Buffer.from('不是 JSON')])), /不是合法 JSON/);
});

test('readJson: 超限映射 413、非法 JSON 映射 400', async () => {
  // readBody + 常量区（DEFAULT_BODY_LIMIT / MAX_*，与 readJson 连续）+ send，整段切出来。
  const consts = serverSource.slice(serverSource.indexOf('const DEFAULT_BODY_LIMIT'), serverSource.indexOf('\nfunction modelReady()'));
  const code = [
    topLevelFunction(serverSource, 'async function readBody('),
    topLevelFunction(serverSource, 'function send('),
    consts,
    '\nexport { readJson };',
  ].join('\n');
  const { readJson } = await loadSlice('readjson', code);
  const respond = () => {
    const out = [];
    return {
      out,
      res: {
        writeHead(code_, headers) { out.push(['head', code_, headers]); },
        end(body) { out.push(['end', body]); },
      },
    };
  };
  const big = { a: 'x'.repeat(2000) };
  const tooBig = respond();
  assert.equal(await readJson(chunks([Buffer.from(JSON.stringify(big))]), tooBig.res, 1000), undefined);
  assert.equal(tooBig.out[0][1], 413);
  const bad = respond();
  assert.equal(await readJson(chunks([Buffer.from('不是 JSON')]), bad.res), undefined);
  assert.equal(bad.out[0][1], 400);
});

test('readJson: null / false / 0 / "" / [] 一律 400 并返回 undefined（回归：曾被当成「已响应」导致请求挂死）', async () => {
  const consts = serverSource.slice(serverSource.indexOf('const DEFAULT_BODY_LIMIT'), serverSource.indexOf('\nfunction modelReady()'));
  const code = [
    topLevelFunction(serverSource, 'async function readBody('),
    topLevelFunction(serverSource, 'function send('),
    consts,
    '\nexport { readJson };',
  ].join('\n');
  const { readJson } = await loadSlice('readjson-falsy', code);
  const respond = () => {
    const out = [];
    return {
      out,
      res: {
        writeHead(code_, headers) { out.push(['head', code_, headers]); },
        end(body) { out.push(['end', body]); },
      },
    };
  };
  // 这些都是合法 JSON，但都不是对象。readBody 会把它们原样解析出来，
  // 调用点的 `if (body === undefined) return;` 必须靠 readJson 先挡掉，
  // 否则 null/false/0/"" 会被误判成「已响应」→ 不发任何响应 → 请求挂到 requestTimeout。
  for (const raw of ['null', 'false', '0', '""', '[]']) {
    const r = respond();
    assert.equal(await readJson(chunks([Buffer.from(raw)]), r.res), undefined, `${raw} 应返回 undefined`);
    assert.equal(r.out[0][1], 400, `${raw} 应回 400`);
    assert.match(r.out[1][1], /JSON 对象/);
  }
  // 正常对象照旧返回
  const ok = respond();
  assert.deepEqual(await readJson(chunks([Buffer.from('{"a":1}')]), ok.res), { a: 1 });
  assert.equal(ok.out.length, 0, '正常对象不应产生错误响应');
});

// —— Host/Origin 门禁 ——

function loadGate(env = {}) {
  const from = serverSource.indexOf('const allowedHosts');
  const gateCode = serverSource.slice(from, serverSource.indexOf('\n}\n', serverSource.indexOf('function requestAllowed(')) + 3);
  return loadSlice(`gate-${JSON.stringify(env)}`, `const envAll = ${JSON.stringify(env)};\n${gateCode}\nexport { hostOnly, requestAllowed, allowedHosts };`);
}

test('requestAllowed: 回环 Host 放行（含端口、大小写、IPv6 括号），缺失/陌生 Host 拒绝', async () => {
  const { requestAllowed } = await loadGate({});
  const req = (headers) => ({ headers, method: 'GET' });
  assert.equal(requestAllowed(req({ host: `127.0.0.1:7317` })).ok, true);
  assert.equal(requestAllowed(req({ host: `LOCALHOST:7317` })).ok, true, 'Host 大小写不敏感');
  assert.equal(requestAllowed(req({ host: `[::1]:7317` })).ok, true);
  assert.equal(requestAllowed(req({ host: 'localhost' })).ok, true);
  assert.equal(requestAllowed(req({ host: 'evil.example' })).ok, false);
  assert.equal(requestAllowed(req({})).ok, false, '缺失 Host 拒绝');
  assert.match(requestAllowed(req({ host: 'evil.example' })).error, /PM_ALLOWED_HOSTS/);
});

test('requestAllowed: 写请求的跨站 Origin 拒绝，同源放行，GET 不看 Origin', async () => {
  const { requestAllowed } = await loadGate({});
  const post = (origin, method = 'POST') => requestAllowed({ headers: { host: '127.0.0.1:7317', ...(origin !== undefined ? { origin } : {}) }, method });
  assert.equal(post('https://evil.example').ok, false, '跨站 POST 拒绝');
  assert.equal(post('null').ok, false, 'origin: null（沙箱 iframe）拒绝');
  assert.equal(post(`http://127.0.0.1:7317`).ok, true);
  assert.equal(post(`http://localhost:9999`).ok, true, '同机其它端口的应用视为同源（本机攻击面不在此门禁的目标内）');
  assert.equal(post(undefined).ok, true, '无 Origin（curl/CLI 直连）放行');
  assert.equal(requestAllowed({ headers: { host: '127.0.0.1:7317', origin: 'https://evil.example' }, method: 'GET' }).ok, true, 'GET 带 evil Origin 也放行（读接口无 CORS 头，浏览器拿不到响应）');
});

test('requestAllowed: PM_ALLOWED_HOSTS 追加的主机/IP 放行（反代与公网 IP 部署）', async () => {
  const { requestAllowed } = await loadGate({ PM_ALLOWED_HOSTS: '203.0.113.8, pm.example.com' });
  assert.equal(requestAllowed({ headers: { host: '203.0.113.8:7317' }, method: 'GET' }).ok, true);
  assert.equal(requestAllowed({ headers: { host: 'pm.example.com' }, method: 'GET' }).ok, true);
  assert.equal(requestAllowed({ headers: { host: '203.0.113.8:7317', origin: 'https://pm.example.com' }, method: 'POST' }).ok, true);
  assert.equal(requestAllowed({ headers: { host: 'evil.example' }, method: 'GET' }).ok, false, '追加名单不扩大到其它主机');
});

// —— 前端 safeHref ——

test('safeHref: 只放行 http(s)/相对路径/锚点，javascript: 与 data: 降级为 null', async () => {
  const { safeHref } = await loadSlice('safehref', `${topLevelFunction(coreSource, 'function safeHref(')}\nexport { safeHref };`);
  assert.equal(safeHref('https://github.com/a/b'), 'https://github.com/a/b');
  assert.equal(safeHref('http://github.com/a/b'), 'http://github.com/a/b');
  assert.equal(safeHref('/js/core.js'), '/js/core.js');
  assert.equal(safeHref('#trail'), '#trail');
  assert.equal(safeHref('./x.md'), './x.md');
  assert.equal(safeHref('../x.md'), '../x.md');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('JaVaScRiPt:alert(1)'), null);
  assert.equal(safeHref('data:text/html,<script>'), null);
  assert.equal(safeHref('vbscript:x'), null);
  assert.equal(safeHref(''), null);
  assert.equal(safeHref(null), null);
});

// —— CLI parseArgs ——

test('parseArgs: 布尔旗标不吞位参数（回归：--publish proj1 曾变成全项目开写回）', async () => {
  const from = cliSource.indexOf('const BOOLEAN_FLAGS');
  const end = cliSource.indexOf('\n}\n', cliSource.indexOf('function parseArgs(')) + 3;
  const { parseArgs } = await loadSlice('parseargs', `${cliSource.slice(from, end)}\nexport { parseArgs };`);
  assert.deepEqual(parseArgs(['watch', '--publish', 'proj1']), { flags: { publish: true }, pos: ['watch', 'proj1'] });
  assert.deepEqual(parseArgs(['audit', '--fresh', 'proj1']), { flags: { fresh: true }, pos: ['audit', 'proj1'] });
  assert.deepEqual(parseArgs(['watch', '--interval', '5', 'proj1']), { flags: { interval: '5' }, pos: ['watch', 'proj1'] }, '值旗标行为不变');
  assert.deepEqual(parseArgs(['project:add', '--id', 'x', '--repo', 'o/n']), { flags: { id: 'x', repo: 'o/n' }, pos: ['project:add'] });
  assert.deepEqual(parseArgs(['audit', '--all']), { flags: { all: true }, pos: ['audit'] });
  assert.deepEqual(parseArgs(['watch', '--no-interpret', '--once']), { flags: { 'no-interpret': true, once: true }, pos: ['watch'] });
  assert.deepEqual(parseArgs(['adopt', '--dry-run']), { flags: { 'dry-run': true }, pos: ['adopt'] });
});

// —— 真实 server 集成：门禁接线、413、planPath 收口、导入门槛 ——

const request = (port, path, { method = 'GET', host, origin, body, timeoutMs = 15000 } = {}) => new Promise((resolve, reject) => {
  // 超时要自己兜住：被测缺陷正是「服务端一个响应都不发」，只等 error 事件会等到天荒地老。
  const timer = setTimeout(() => reject(new Error(`请求超时（${timeoutMs}ms）：${method} ${path}`)), timeoutMs);
  const req = http.request(
    {
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        host: host ?? `127.0.0.1:${port}`,
        ...(origin !== undefined ? { origin } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
    },
    (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          text: data,
          json() { try { return JSON.parse(data); } catch { return null; } },
        });
      });
    },
  );
  req.on('error', (err) => { clearTimeout(timer); reject(err); });
  req.end(body);
});

async function startServer(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pm-sec-live-'));
  cpSync(join(repo, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(repo, 'public'), join(dir, 'public'), { recursive: true });
  copyFileSync(join(repo, 'server.mjs'), join(dir, 'server.mjs'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 端口是随机的，可能撞上别的进程（EADDRINUSE → server 立刻退出）。
  // 撞了就换一个端口重试，别让偶发的端口占用变成一条红测试。
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = 41000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [join(dir, 'server.mjs')], {
      env: { ...process.env, PM_PORT: String(port), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.on('exit', (code) => { if (code && code !== 0) child.__exitCode = code; });
    t.after(() => child.kill());
    for (let i = 0; i < 60; i++) {
      if (child.__exitCode) { lastError = new Error(`server 提前退出（code ${child.__exitCode}）`); break; }
      try {
        const r = await request(port, '/api/health');
        if (r.status === 200) return { dir, port };
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill();
  }
  throw lastError || new Error('server 5 秒内未就绪');
}

test('集成：门禁接线——好 Host 放行，陌生 Host 与跨站 Origin 403，合法请求不受影响', async (t) => {
  const { port } = await startServer(t);
  const health = await request(port, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json().ok, true);

  const evil = await request(port, '/api/health', { host: 'evil.example' });
  assert.equal(evil.status, 403);
  assert.match(evil.json().error, /PM_ALLOWED_HOSTS/);

  const rebound = await request(port, '/api/health', { host: 'attacker.invalid:7317' });
  assert.equal(rebound.status, 403, 'DNS rebinding 携带的陌生 Host 拒绝');

  const cross = await request(port, '/api/settings', { method: 'POST', origin: 'https://evil.example', body: '{}' });
  assert.equal(cross.status, 403, '跨站写请求在进入路由前被拒');
  assert.match(cross.json().error, /Origin/);

  const same = await request(port, '/api/settings', { method: 'POST', origin: `http://127.0.0.1:${port}`, body: '{}' });
  assert.ok(same.status < 403 && same.status < 500, `同源写请求不被门禁拦截（得到 ${same.status}）`);

  const curl = await request(port, '/api/settings', { method: 'POST', body: '{}' });
  assert.ok(curl.status !== 403, '无 Origin 的直连写请求放行');

  const bad = await request(port, '/api/settings', { method: 'POST', body: '不是 JSON' });
  assert.equal(bad.status, 400, '非法 JSON 是 400，不再是外层 catch 的 404');
});

test('集成：请求体超过 1MB 默认上限返回 413', async (t) => {
  const { port } = await startServer(t);
  const big = await request(port, '/api/settings', { method: 'POST', body: `{"pad":"${'x'.repeat(1200 * 1024)}"}` });
  assert.equal(big.status, 413);
});

test('集成：PM_ALLOWED_HOSTS 放行公网 IP 场景，陌生 Host 仍拒绝', async (t) => {
  const { port } = await startServer(t, { PM_ALLOWED_HOSTS: '203.0.113.8' });
  assert.equal((await request(port, '/api/health', { host: '203.0.113.8' })).status, 200);
  assert.equal((await request(port, '/api/health', { host: '203.0.113.9' })).status, 403);
});

test('集成：planPath 只收 projects/<id>/ 与 tmp/，绝对路径与逃逸路径拒绝', async (t) => {
  const { dir, port } = await startServer(t);
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  writeFileSync(join(dir, 'tmp', 'plan-sec.json'), JSON.stringify({
    nodes: [{ id: 'S1', title: '安全夹具', owner: 'A', est: 'S', deps: [] }],
  }), 'utf8');
  const members = { A: { name: '成员A' } };

  const ok = await request(port, '/api/projects', {
    method: 'POST',
    body: JSON.stringify({ id: 'sec-plan', repo: 'fixture/never-contact', planPath: 'tmp/plan-sec.json', members }),
  });
  assert.equal(ok.status, 200, `tmp/ 内的 planPath 应放行（${ok.text}）`);
  assert.ok(existsSync(join(dir, 'projects', 'sec-plan', 'plan.json')));

  const escape = await request(port, '/api/projects', {
    method: 'POST',
    body: JSON.stringify({ id: 'sec-escape', repo: 'fixture/never-contact', planPath: join(dir, '..', 'elsewhere', 'plan.json'), members }),
  });
  assert.equal(escape.status, 400);
  assert.match(escape.json().error, /只能指向/);

  const outOfScope = await request(port, '/api/projects', {
    method: 'POST',
    body: JSON.stringify({ id: 'sec-scope', repo: 'fixture/never-contact', planPath: 'data/sec-plan/bundle.pm.json', members }),
  });
  assert.equal(outOfScope.status, 400, 'root 内但不在白名单目录也拒绝');

  const badId = await request(port, '/api/projects', {
    method: 'POST',
    body: JSON.stringify({ id: 'Bad_ID', repo: 'fixture/never-contact', plan: { nodes: [{ id: 'S1', title: 'x', owner: 'A', est: 'S', deps: [] }] }, members }),
  });
  assert.equal(badId.status, 400, '非法项目 id 直接拒绝');
});

// 一个能通过指纹校验的数据包（包内管理员是 fixture 里的别人）
function validBundle(id = 'gate-check', admin = 'someone-else') {
  const project = sampleProject({
    id,
    name: '导入夹具',
    repo: 'fixture/never-contact',
    admin,
    members: { m1: { name: 'One', github: 'one' } },
  });
  const raw = sampleRaw();
  raw.repo.full_name = project.repo;
  raw.fetchedAt = '2026-11-20T10:00:00.000Z';
  const facts = buildFacts(project.plan, raw, project, raw.fetchedAt);
  return buildBundle(project, raw, facts);
}

test('集成：falsy 的 JSON 请求体得到 4xx，而不是一个响应都不发', async (t) => {
  const { port } = await startServer(t);
  // 回归：null / false / 0 / "" / [] 是合法 JSON 但不是对象。
  // 以前 readJson 直接把它们交给调用点，调用点的 `if (!body) return;` 会当成「已响应」
  // 于是直接返回、不发任何响应 → 请求一直挂到 Node 的 requestTimeout（默认 300 秒）。
  for (const raw of ['null', 'false', '0', '""', '[]']) {
    for (const path of ['/api/settings', '/api/import', '/api/projects']) {
      const r = await request(port, path, { method: 'POST', body: raw, timeoutMs: 8000 });
      assert.equal(r.status, 400, `${path} body=${raw} 应回 400（实际 ${r.status}）`);
      assert.match(r.json().error, /JSON 对象/);
    }
  }
  // 正常对象照旧走业务逻辑（不是被这层挡掉）
  const ok = await request(port, '/api/projects', { method: 'POST', body: '{}' });
  assert.match(ok.json().error, /缺 id 或 repo/, '空对象应交给业务逻辑处理，而不是被请求体这层挡掉');
});

test('集成：导入——新建项目允许非管理员（只读），覆盖已有项目仍要管理员', async (t) => {
  const { dir, port } = await startServer(t);

  // 1) 新建项目：包内管理员是别人、本机身份也不是 → 允许导入，但标记只读
  const created = await request(port, '/api/import', {
    method: 'POST',
    body: JSON.stringify({ bundle: validBundle('gate-new', 'someone-else') }),
  });
  assert.equal(created.status, 200, `新建项目应允许非管理员导入（${created.text.slice(0, 160)}）`);
  assert.equal(created.json().readOnly, true, '本机身份不在包内管理员名单 → 只读');
  assert.match(created.json().notice || '', /只读/);
  assert.ok(existsSync(join(dir, 'projects', 'gate-new')), '新建项目应落盘');
  assert.ok(existsSync(join(dir, 'data', 'gate-new', 'bundle.pm.json')), '数据包应落盘');

  // 2) 覆盖本机已有项目：本机身份不是该项目的管理员 → 403，且不得覆盖已有数据包
  const bundleFile = join(dir, 'data', 'gate-new', 'bundle.pm.json');
  writeFileSync(bundleFile, '{"marker":"keep-me"}', 'utf8');
  const again = await request(port, '/api/import', {
    method: 'POST',
    body: JSON.stringify({ bundle: validBundle('gate-new', 'someone-else') }),
  });
  assert.equal(again.status, 403, '覆盖已有项目仍要管理员');
  assert.equal(JSON.parse(readFileSync(bundleFile, 'utf8')).marker, 'keep-me', '被拒的导入不得覆盖本机已有数据包');

  // 3) 数据包本身不合格时仍是 400/409，不是 403
  const broken = await request(port, '/api/import', { method: 'POST', body: '{"broken":true}' });
  assert.equal(broken.status, 400, '缺合法 project.id 给出明确 400');
});

test('集成：静态服务解码 URI（中文名可访问）并把穿越挡在 public/ 内', async (t) => {
  const { dir, port } = await startServer(t);
  assert.equal((await request(port, '/js/core.js')).status, 200, '子目录静态文件照常伺服');

  // 中文文件名：URL 编码访问，decodeURIComponent 后应能读到
  writeFileSync(join(dir, 'public', '中文.js'), 'console.log("fixture");', 'utf8');
  assert.equal((await request(port, '/%E4%B8%AD%E6%96%87.js')).status, 200, '解码后的中文文件名伺服');

  // %2e%2e 解码后重新出现的穿越：resolve 前缀断言必须挡下
  assert.equal((await request(port, '/%2e%2e%2fserver.mjs')).status, 404, '解码为 ../server.mjs 的穿越被拒');
  assert.equal((await request(port, '/%2e%2e/server.mjs')).status, 404);
  assert.equal((await request(port, '/no-such-file.js')).status, 404);
});

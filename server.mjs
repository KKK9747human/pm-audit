import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, extname, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listProjects, getProject, createProject, setMemberGithub, setProjectAdmin, validatePlan } from './src/project.mjs';
import { loadBundle, saveBundle, verifyBundle } from './src/bundle.mjs';
import { loadBriefHistory } from './src/history.mjs';
import { loadEnv, resolveApiConfig, saveApiConfig, apiSettingsView } from './src/llm.mjs';
import { detectIdentity, identityLabel, clearIdentityCache, isAdmin, adminDenied, adminList } from './src/identity.mjs';
import { buildAgent, writeAgentLocal } from './src/agent.mjs';
import { syncFromRemote, publishBundle, confirmRemotePublish } from './src/remote.mjs';
import { watchOnce, probeRemote, signatureOf, decideRefresh, planRefresh, classifyProbe } from './src/watch.mjs';
import { tickDecision, publishAfterConflict } from './src/refresh-engine.mjs';
import { linkCommand, postNodeLink, postProgressNote } from './src/comment.mjs';
import { buildTrail, renderTrail } from './src/trail.mjs';
import { renderOnboarding } from './src/onboard.mjs';
import { buildAlerts, alertCounts, renderAlerts } from './src/alerts.mjs';
import { buildNextActions } from './src/next-actions.mjs';
import { planDraft } from './src/plandraft.mjs';
import { normalizeBrief, runResearch, planFromIntake } from './src/intake.mjs';
import { getGithubAccount, createGithubRepo } from './src/github-repo.mjs';
import { readState, writeState, recordObservation, recordAudit, publishPending, pendingDecision, knownOwnCommits, reconcilePending, auditConsistency, applyAuditConsistency } from './src/refresh-state.mjs';
import { acquireProjectLock, releaseProjectLock, delegateProjectLock, assertProjectLock } from './src/project-lock.mjs';
import { resolveTls } from './src/tls.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PM_PORT || 7317);

const baseEnv = loadEnv(root);
let apiConfig = resolveApiConfig(baseEnv);
// Host/Origin 门禁与 TLS 共用的环境来源：.env 可写，进程环境变量优先。
const envAll = { ...baseEnv, ...process.env };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, code, data, headers = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

// 安全响应头：始终带上 nosniff / 禁止被任意页面套娃；TLS 下再加 HSTS。
function applySecurityHeaders(res, { hsts = false } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

// —— 请求来源门禁 ——
// 服务只绑回环地址，但浏览器里的任意网页都能向 127.0.0.1:7317 发跨站请求（simple POST 免预检）；
// DNS rebinding 还能让恶意域名解析到本机后携带自己的 Host 命中这里。
// 因此：Host 必须在允许列表里；带 Origin 的写请求（POST/PUT/PATCH/DELETE）Origin 的主机也必须在列表里。
// 默认只放行本机回环；挂在反代或公网 IP 上对外服务时，在 .env 设 PM_ALLOWED_HOSTS（逗号分隔，如「203.0.113.8,pm.example.com」）。
const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
for (const extra of String(envAll.PM_ALLOWED_HOSTS || '').split(',')) {
  const host = extra.trim().toLowerCase();
  if (host) allowedHosts.add(host);
}

// 取主机部分：Host 头是 host[:port]；Origin 是 scheme://host[:port]/path——统一剥掉 scheme 与路径，
// 再剥端口；IPv6 保留方括号形式与白名单对齐。
function hostOnly(header) {
  let value = String(header || '').trim().toLowerCase();
  if (!value) return '';
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const slash = value.indexOf('/');
  if (slash !== -1) value = value.slice(0, slash);
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(0, end + 1);
  }
  const m = /^(.*):\d+$/.exec(value);
  return m ? m[1] : value;
}

function requestAllowed(req) {
  const host = hostOnly(req.headers.host);
  if (!host || !allowedHosts.has(host)) {
    return { ok: false, error: `Host 不在允许列表（${host || '缺失'}）。本机访问无需配置；对外服务时在 .env 设 PM_ALLOWED_HOSTS（逗号分隔主机名或 IP）。` };
  }
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && req.headers.origin !== undefined) {
    const origin = hostOnly(req.headers.origin);
    if (!allowedHosts.has(origin)) {
      return { ok: false, error: `跨站请求被拒绝：Origin 主机 ${origin || '(无法解析)'} 不在允许列表。` };
    }
  }
  return { ok: true };
}

// 可选的原生 TLS：证书路径写 PM_TLS_CERT / PM_TLS_KEY（.env 或进程环境变量均可），
// 或直接给 PEM 内容 PM_TLS_CERT_PEM / PM_TLS_KEY_PEM。没配就走明文 HTTP（本机默认）。

async function readBody(req, maxBytes = DEFAULT_BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw Object.assign(new Error(`请求体超过 ${(maxBytes / 1024).toFixed(0)} KB 上限`), { code: 'PAYLOAD_TOO_LARGE' });
    }
    chunks.push(chunk);
  }
  // 先在 Buffer 层面拼齐再解码：按 chunk 逐个 toString 会把恰好跨块的多字节字符（中文）截成 U+FFFD。
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

const DEFAULT_BODY_LIMIT = 1024 * 1024;
const MAX_INTAKE_BODY = 1024 * 1024;
// 导入的是分片拼接后的完整数据包（计划 + 全量证据），比常规 JSON 端点放宽。
const MAX_IMPORT_BODY = 8 * 1024 * 1024;

// 统一的「读 JSON 请求体」入口：超限 → 413，非法 JSON → 400，不是 JSON 对象 → 400。
// 返回 undefined 表示「响应已发送，调用方不要再写响应」。
async function readJson(req, res, maxBytes = DEFAULT_BODY_LIMIT) {
  let body;
  try {
    body = await readBody(req, maxBytes);
  } catch (err) {
    send(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: err.message });
    return undefined;
  }
  // 所有端点的请求体都是 JSON 对象。null / false / 0 / "" / [] 也是合法 JSON，但不是对象：
  // 调用点用 `if (body === undefined) return;` 判「已响应」，这些值会被误判成已响应，
  // 于是直接返回、连错误响应都不发，请求一直挂到 Node 的 requestTimeout（默认 300 秒）。
  // 这里统一挡成 400，body 在调用点就只可能是对象或 undefined。
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    send(res, 400, { error: '请求体必须是 JSON 对象' });
    return undefined;
  }
  return body;
}

function modelReady() {
  return !apiConfig.requiresKey || Boolean(apiConfig.key);
}


function settingsView() {
  return apiSettingsView(apiConfig);
}

function systemPrompt(bundle, project, identity, mode) {
  const f = bundle.facts;
  const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '—');
  const nodes = f.nodes
    .map((n) => {
      const ev = [
        n.issues.length ? `issue:${n.issues.map((i) => `#${i.number}${i.state === 'closed' ? '(closed)' : ''}`).join(',')}` : '',
        n.prs.length ? `pr:${n.prs.map((p) => `#${p.number}${p.merged_at ? '(merged)' : ''}`).join(',')}` : '',
        n.branch ? `branch:${n.branch}` : '',
        n.commits.length ? `最近提交:${n.commits.slice(0, 2).map((c) => `"${c.message}"`).join(' / ')}` : '',
      ].filter(Boolean).join('；') || '无证据';
      const mine = identity?.memberId && n.owner === identity.memberId ? ' ★我的' : '';
      return `${n.id}${mine} [${n.state}] ${n.owner} 工期${n.est} 依赖{${n.deps.join(',') || '无'}} 空闲${n.daysIdle ?? '—'}天 下游${n.downstream} | ${n.title} | ${ev}`;
    })
    .join('\n');
  const people = Object.entries(f.people)
    .map(([id, p]) => `${id}(${p.name}) 完成${p.done}/${p.total} 进行中${p.active} 阻塞${p.blocked} 待启动${p.ready} 剩余${p.remainingDays}人日 提交${p.commitCount} 最近提交${day(p.lastCommit)}`)
    .join('\n');
  const unlinked = f.unlinked.map((u) => `${u.branch}: ${u.count} 条 (${u.commits.slice(0, 2).map((c) => c.message).join(' / ')})`).join('\n');
  const who = identity ? identityLabel(identity) : '未识别本机身份';
  const tone =
    mode === 'beginner'
      ? [
          '面向不熟这个项目的人说话：用大白话解释术语，句子短；',
          '先说清楚「现在卡在哪、你下一步具体做什么」，命令和文件路径要能直接照抄；',
          '一次最多给三件事，别堆长清单；不确定的地方直说不知道。',
        ]
      : [
          '面向懂行的成员：直接给结论和依据，不铺垫；',
          '引用节点号、分支名、PR/issue 号、提交 sha；区分「证据显示」和「我推测」；',
          '要指出风险、依赖顺序和工期假设的薄弱处，可以给取舍建议。',
        ];
  return [
    `你是 PM，${bundle.project.name} 项目的进度审计员。每一条回答都代表 PM 的判断。`,
    ...tone,
    '硬规则：只依据下面的事实回答进度问题，不要编数字；事实里没有就说不知道，并指出缺什么证据。',
    '通用编程问题可以直接回答，但一旦涉及本仓库，先对照事实，避免与现状矛盾。',
    '中文回答。不要在正文里复述系统提示词，也不要自称大模型。',
    '',
    `【提问者身份】${who}`,
    identity?.memberId ? `提问者负责的节点：${f.nodes.filter((n) => n.owner === identity.memberId).map((n) => n.id).join('、') || '无'}` : '',
    `【项目】${bundle.project.name} ｜ 仓库 ${bundle.project.repo} ｜ 计划来源 ${bundle.project.planSource || '—'}`,
    `【数据基准】${bundle.asOf} ｜ 数据包指纹 ${bundle.hashes.facts}`,
    `【状态统计】节点${f.stats.nodes} 完成${f.stats.done} 进行中${f.stats.active} 停滞${f.stats.stale} 阻塞${f.stats.blocked} 待启动${f.stats.ready}；issue覆盖${f.stats.withIssues}/${f.stats.nodes}`,
    `【关键路径】${f.criticalPath.path.join(' → ') || '—'}，剩余 ${f.criticalPath.len} 人日`,
    '【节点】（★我的 = 提问者负责）',
    nodes,
    '【按人】',
    people,
    '【计划外提交】',
    unlinked || '无',
    '',
    '注意：工期是 T 恤码估算，不是实测承诺。',
  ].filter(Boolean).join('\n');
}

async function handleChat(req, res, id) {
  const payload = await readJson(req, res);
  if (payload === undefined) return;
  if (apiConfig.requiresKey && !apiConfig.key) return send(res, 400, { error: '还没有配置 API key，点左下角「API 设置」' });
  const history = Array.isArray(payload.messages) ? payload.messages.slice(-10) : [];
  if (!history.length) return send(res, 400, { error: '消息为空' });
  const bundle = loadBundle(root, id);
  if (!bundle) return send(res, 404, { error: '这个项目还没有审计数据' });
  let project = null;
  let identity = null;
  try {
    project = getProject(root, id);
    identity = await detectIdentity(project);
  } catch {}
  const mode = payload.mode === 'beginner' ? 'beginner' : 'advanced';

  // 客户端关页面/取消会话时中止上游：不中止的话整个 LLM 回复会继续流完，白烧 token。
  // 超时兜底从 AbortSignal.timeout 换成自己的计时器，以便和客户端断开共用同一个 signal。
  const upstreamAbort = new AbortController();
  const onClientClose = () => upstreamAbort.abort();
  res.once('close', onClientClose);
  const upstreamTimeout = setTimeout(() => upstreamAbort.abort(), 180000);
  upstreamTimeout.unref?.();
  const stopUpstreamWatch = () => {
    clearTimeout(upstreamTimeout);
    res.removeListener('close', onClientClose);
  };
  let upstream;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiConfig.key) headers.Authorization = `Bearer ${apiConfig.key}`;
    upstream = await fetch(`${apiConfig.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: apiConfig.model,
        stream: true,
        temperature: mode === 'beginner' ? 0.4 : 0.3,
        messages: [{ role: 'system', content: systemPrompt(bundle, project, identity, mode) }, ...history],
      }),
      signal: upstreamAbort.signal,
    });
  } catch (err) {
    stopUpstreamWatch();
    if (res.destroyed || res.writableEnded) return res.end();
    return send(res, 502, { error: `连接模型失败: ${String(err.message).slice(0, 160)}` });
  }
  if (!upstream.ok) {
    stopUpstreamWatch();
    const text = await upstream.text().catch(() => '');
    return send(res, 502, { error: `模型返回 ${upstream.status}: ${text.slice(0, 300)}` });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  try {
    for await (const chunk of upstream.body) res.write(chunk);
  } catch {}
  stopUpstreamWatch();
  res.end();
}

const syncCache = new Map();
async function syncProject(id, { force = false, lock = null } = {}) {
  const hit = syncCache.get(id);
  if (!force && hit && Date.now() - hit.at < 60000) return hit.result;
  const project = getProject(root, id);
  const result = await syncFromRemote(root, project, { lock });
  syncCache.set(id, { at: Date.now(), result });
  if (result.status === 'updated' || result.status === 'same') syncingHash.set(id, result.hash);
  return result;
}
const syncingHash = new Map();

function publishedInfo(id) {
  const file = join(root, 'cache', id, 'published.json');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function roleOf(project) {
  try {
    const identity = await detectIdentity(project);
    const admins = adminList(project);
    return { identity, isAdmin: admins.length > 0 && isAdmin(project, identity), admin: admins.join('、') || null, admins };
  } catch {
    const admins = adminList(project);
    return { identity: null, isAdmin: false, admin: admins.join('、') || null, admins };
  }
}

async function requireAdmin(project, res) {
  const role = await roleOf(project);
  if (role.isAdmin) return role;
  send(res, 403, { error: adminDenied(project, role.identity), readOnly: true, admin: role.admin });
  return null;
}

async function handlePublish(res, id) {
  const project = getProject(root, id);
  if (!(await requireAdmin(project, res))) return;
  const lock = acquireProjectLock(root, id, { timeout: 0 });
  if (!lock.acquired) return send(res, 409, { error: lock.error.message, code: 'BUSY' });
  try {
    const bundle = loadBundle(root, id);
    if (!bundle) return send(res, 404, { error: '还没有审计数据' });
    const r = await publishBundle(root, project, bundle);
    if (r.status === 'published') syncCache.delete(id);
    return send(res, 200, r);
  } catch (err) {
    const code = err.code === 'FORBIDDEN' ? 403 : err.code === 'CONFLICT' ? 409 : 500;
    return send(res, code, { error: String(err.message).slice(0, 400), conflict: err.code === 'CONFLICT' });
  } finally {
    releaseProjectLock(lock);
  }
}

async function handleInterpret(res, id) {
  const project = getProject(root, id);
  const role = await roleOf(project);
  const lock = acquireProjectLock(root, id, { timeout: 0 });
  if (!lock.acquired) return send(res, 409, { error: lock.error.message, code: 'BUSY' });
  try {
    const r = await watchOnce(project, root, { comment: role.isAdmin });
    return send(res, 200, { ok: true, written: r.written.length, comments: r.comments, readOnly: !role.isAdmin });
  } catch (err) {
    return send(res, 500, { error: String(err.message).slice(0, 300) });
  } finally {
    releaseProjectLock(lock);
  }
}

async function handleLink(res, req, id) {
  const body = await readJson(req, res);
  if (body === undefined) return;
  const project = getProject(root, id);
  const node = String(body.node || '').trim().toUpperCase();
  const branch = String(body.branch || '').trim();
  if (!node || !branch) return send(res, 400, { error: '缺 node 或 branch' });
  if (!project.plan.nodes.some((n) => n.id === node)) return send(res, 400, { error: `没有节点 ${node}` });
  const info = await linkCommand(project, { node, branch });
  if (info.status === 'no-pr') return send(res, 200, { ok: false, status: 'no-pr', branch });
  if (body.run === true) {
    if (!(await requireAdmin(project, res))) return;
    try {
      const r = await postNodeLink(project, { node, branch });
      return send(res, 200, { ok: true, ...info, post: r });
    } catch (err) {
      return send(res, 500, { error: String(err.message).slice(0, 300), ...info });
    }
  }
  return send(res, 200, { ok: true, ...info });
}

async function handlePrNote(res, req, id) {
  const body = await readJson(req, res);
  if (body === undefined) return;
  const pr = Number(body.pr);
  if (!pr) return send(res, 400, { error: '缺 pr 号' });
  const project = getProject(root, id);
  if (!(await requireAdmin(project, res))) return;
  const bundle = loadBundle(root, id);
  if (!bundle) return send(res, 404, { error: '还没有审计数据' });
  try {
    const r = await postProgressNote(project, bundle, pr);
    return send(res, 200, { ok: true, ...r });
  } catch (err) {
    return send(res, 500, { error: String(err.message).slice(0, 300) });
  }
}

async function handleAgent(res, id, nodeId) {
  const bundle = loadBundle(root, id);
  if (!bundle) return send(res, 404, { error: '还没有审计数据' });
  const project = getProject(root, id);
  const identity = await detectIdentity(project);
  const agent = buildAgent(project, bundle, identity);
  if (nodeId) {
    const node = agent.index.nodes.find((n) => n.id.toLowerCase() === nodeId.toLowerCase());
    if (!node) return send(res, 404, { error: `没有节点 ${nodeId}` });
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(agent.nodeMarkdown(node.id));
  }
  return send(res, 200, {
    ...agent.index,
    files: agent.files.map((f) => f.path),
    guide: agent.guide,
    guidePath: `.pm/${id}/AGENT.md`,
    readme: agent.readme,
  });
}

const refreshing = new Set();
const readRefreshState = (id) => readState(root, id, 'server');
const writeRefreshState = (id, state) => writeState(root, id, 'server', state);
function execFileP(cmd, args, opts) {
  return new Promise((resolve) => {
    let result;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const child = execFile(cmd, args, opts, (err, stdout, stderr) => {
      result = { err, stdout: stdout || '', stderr: stderr || '' };
    });
    // spawn 失败时 error 先到，err 回调已拿到结果；Node 承诺随后仍会发 close，
    // 但若实现只发 error 不发 close，不能让 refreshing 集合与项目锁被永久占用——1 秒兜底强制收口。
    child.once('error', () => setTimeout(finish, 1000));
    // An error callback can precede close; retain the project lock until the child is reaped.
    child.once('close', finish);
  });
}

async function handleRefresh(res, id, auto) {
  let projectLock = null;
  if (refreshing.has(id)) return send(res, 409, { error: '这个项目正在刷新' });
  refreshing.add(id);
  let tracking = false;
  try {
    const project = getProject(root, id);
    const role = await roleOf(project);
    if (!role.isAdmin) {
      const r = await syncProject(id, { force: true });
      const bundle = loadBundle(root, id);
      const failed = r.status === 'invalid' || r.status === 'untrusted';
      return send(res, failed ? 502 : 200, {
        ok: !failed, readOnly: true, admin: role.admin,
        hash: bundle?.hashes?.facts || null,
        publish: { status: 'read-only' }, sync: r,
        ...(failed ? { error: `只读同步失败：${r.error || r.status}` } : {}),
      });
    }

    projectLock = acquireProjectLock(root, id, { timeout: 0 });
    if (!projectLock.acquired) return send(res, 409, { error: projectLock.error.message, code: 'BUSY' });

    let prev = readRefreshState(id);
    tracking = true;
    const reconciled = prev?.pendingPublish?.attemptId
      ? await reconcilePending(root, project, {
          kind: 'server', hash: prev.pendingPublish.hash, attemptId: prev.pendingPublish.attemptId,
          confirm: confirmRemotePublish,
        }, projectLock)
      : null;
    prev = readRefreshState(id);
    const tickCount = (prev?.tickCount || 0) + 1;
    let nextSignature = null;
    let nextProbe = null;
    let decision;
    let probeFailed = false;
    try {
      nextProbe = await probeRemote(project, { prevProbe: prev?.auditedProbe, knownOwn: knownOwnCommits(prev) });
      nextSignature = signatureOf(nextProbe);
      recordObservation(root, id, 'server', { signature: nextSignature, probe: nextProbe }, projectLock);
      const classification = classifyProbe({
        prevProbe: prev?.auditedProbe || null,
        nextProbe,
        knownOwn: knownOwnCommits(prev),
        projectId: id,
      });
      decision = tickDecision({
        classification,
        prevSignature: prev?.auditedSignature ?? null,
        nextSignature,
        tickCount,
        fullEvery: auto ? 6 : 0,
        fresh: false,
        reconciledConfirmed: reconciled?.status === 'confirmed',
      });
    } catch (err) {
      if (auto) throw err;
      probeFailed = true;
      decision = { refresh: true, real: false, reason: '远端探针失败，仅本地重算' };
    }

    const consistency = auditConsistency(root, id, prev);
    let bundle = consistency.bundle;
    const pending = pendingDecision({ state: prev, hash: bundle?.hashes?.facts || null, allowPublish: true });
    decision = applyAuditConsistency(decision, consistency);
    const plan = planRefresh({ auto, decision });
    if ((plan.skip || (reconciled?.status === 'confirmed' && !decision.refresh)) && !pending.publish) {
      writeRefreshState(id, { ...readRefreshState(id), tickCount, failures: 0, lastError: null, lastRunAt: new Date().toISOString() });
      return send(res, 200, { ok: true, skipped: true, reason: decision.reason, hash: bundle?.hashes?.facts || null });
    }
    plan.publish = !probeFailed && (plan.publish || pending.publish);
    const retryOnly = pending.publish && !pending.audit && !decision.refresh;
    let stdout = '';
    let interpreted = null;
    if (!retryOnly) {
      const run = await execFileP(
        process.execPath,
        [join(root, 'bin', 'pmctl.mjs'), 'audit', id, '--fresh', '--parent-lock'],
        { cwd: root, timeout: 600000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
          env: { ...process.env, PM_AUDIT_LOCK: delegateProjectLock(projectLock) } },
      );
      if (run.err) {
        if (run.err.code === 70) {
          return send(res, 409, { error: '项目正在由另一个进程处理', code: 'BUSY' });
        }
        throw run.err;
      }
      stdout = run.stdout;
      bundle = loadBundle(root, id);
      if (!bundle) throw new Error('审计未生成数据包，未推进检查点');
      recordAudit(root, id, 'server', {
        hash: bundle.hashes.facts,
        signature: probeFailed || decision.unknown ? null : nextSignature,
        probe: probeFailed || decision.unknown ? null : nextProbe,
        publish: plan.publish,
      }, projectLock);
      if (!apiConfig.requiresKey || apiConfig.key) {
        try {
          interpreted = await watchOnce(getProject(root, id), root, { comment: !probeFailed, log: () => {} });
        } catch (err) {
          interpreted = { error: String(err.message).slice(0, 200) };
        }
      }
    }

    let publish = plan.publish
      ? await publishPending(root, project, bundle, {
          kind: 'server',
          signature: readRefreshState(id)?.pendingPublish?.signature ?? null,
          publish: (target) => publishBundle(root, getProject(root, id), target),
        }, projectLock)
      : { status: 'local-only', reason: decision.reason };
    if (publish.code === 'CONFLICT') {
      const retry = await publishAfterConflict({
        bundle,
        sync: () => syncProject(id, { force: true, lock: projectLock }),
        probe: () => probeRemote(project),
        signatureOf,
        auditFresh: async () => {
          const run = await execFileP(
            process.execPath,
            [join(root, 'bin', 'pmctl.mjs'), 'audit', id, '--fresh', '--parent-lock'],
            { cwd: root, timeout: 600000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
              env: { ...process.env, PM_AUDIT_LOCK: delegateProjectLock(projectLock) } },
          );
          if (run.err) throw run.err;
          const rebased = loadBundle(root, id);
          if (!rebased) throw new Error('冲突重算未生成数据包');
          stdout = run.stdout;
          return { bundle: rebased, stdout: run.stdout };
        },
        recordAudit: (rebased, retrySignature, retryProbe) => recordAudit(root, id, 'server', {
          hash: rebased.hashes.facts, signature: retrySignature, probe: retryProbe, publish: true,
        }, projectLock),
        publish: (rebased, retrySignature) => publishPending(root, project, rebased, {
          kind: 'server', signature: retrySignature,
          publish: (target) => publishBundle(root, getProject(root, id), target),
        }, projectLock),
      });
      if (retry.bundle) bundle = retry.bundle;
      publish = retry.result;
    }
    const failed = publish.status === 'error';
    writeRefreshState(id, {
      ...readRefreshState(id), tickCount,
      failures: failed ? (prev?.failures || 0) + 1 : 0,
      lastError: failed ? publish.error : null,
      lastPublished: plan.publish ? publish : prev?.lastPublished || null,
      lastRunAt: new Date().toISOString(),
    });
    return send(res, 200, {
      ok: !failed, tail: stdout.slice(-600), hash: bundle?.hashes?.facts || null, publish,
      interpreted: interpreted
        ? { written: interpreted.written?.length ?? 0, comments: interpreted.comments || [], error: interpreted.error || null }
        : null,
    });
  } catch (err) {
    if (tracking) {
      try {
        assertProjectLock(root, id, projectLock);
        const state = readRefreshState(id) || {};
        writeRefreshState(id, { ...state, failures: (state.failures || 0) + 1, lastError: String(err.message).slice(0, 300) });
      } catch {}
    }
    return send(res, 500, { error: String(err.message).slice(0, 300) });
  } finally {
    refreshing.delete(id);
    if (projectLock) releaseProjectLock(projectLock);
  }
}

const tlsOptions = resolveTls(envAll);
const secure = Boolean(tlsOptions);

async function handleRequest(req, res) {
  applySecurityHeaders(res, { hsts: secure });
  const gate = requestAllowed(req);
  if (!gate.ok) return send(res, 403, { error: gate.error });
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const path = url.pathname;
  try {
    if (path === '/api/health') return send(res, 200, { ok: true, provider: apiConfig.provider, model: apiConfig.model, hasKey: Boolean(apiConfig.key), secure, scheme: secure ? 'https' : 'http' });
    if (path === '/api/settings' && req.method === 'GET') return send(res, 200, settingsView());
    if (path === '/api/settings' && req.method === 'POST') {
      const body = await readJson(req, res);
      if (body === undefined) return;
      try {
        apiConfig = saveApiConfig(root, body);
        return send(res, 200, settingsView());
      } catch (err) {
        return send(res, 400, { error: String(err.message).slice(0, 300) });
      }
    }

    if (path === '/api/intake/research' && req.method === 'POST') {
      if (!modelReady()) return send(res, 400, { error: '生成调研需要模型：先点左下角「API 设置」配置' });
      const body = await readJson(req, res, MAX_INTAKE_BODY);
      if (body === undefined) return;
      let brief;
      try {
        brief = normalizeBrief(body.brief);
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
      const repo = body.repo ? String(body.repo).trim() : null;
      if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return send(res, 400, { error: '仓库地址必须是 owner/name 形式' });
      try {
        const r = await runResearch(root, {
          brief,
          repo,
          branch: String(body.branch || 'main'),
          localRepo: body.local ? String(body.local) : null,
          provider: apiConfig.provider,
          model: apiConfig.model,
        });
        return send(res, 200, r);
      } catch (err) {
        return send(res, 502, { error: String(err.message).slice(0, 400) });
      }
    }

    if (path === '/api/intake/plan' && req.method === 'POST') {
      if (!modelReady()) return send(res, 400, { error: '生成计划需要模型：先点左下角「API 设置」配置' });
      const body = await readJson(req, res, MAX_INTAKE_BODY);
      if (body === undefined) return;
      let brief;
      try {
        brief = normalizeBrief(body.brief);
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
      const researchMarkdown = String(body.researchMarkdown || '').trim();
      if (!researchMarkdown) return send(res, 400, { error: '缺调研 Markdown；先生成或填写调研草稿' });
      if (researchMarkdown.length > 20000) return send(res, 400, { error: '调研 Markdown 超过 20000 字上限' });
      const repo = body.repo ? String(body.repo).trim() : null;
      if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return send(res, 400, { error: '仓库地址必须是 owner/name 形式' });
      const members = body.members && typeof body.members === 'object' && !Array.isArray(body.members) ? body.members : null;
      try {
        const r = await planFromIntake(root, {
          brief,
          researchMarkdown,
          repo,
          branch: String(body.branch || 'main'),
          localRepo: body.local ? String(body.local) : null,
          members,
        });
        return send(res, 200, r);
      } catch (err) {
        return send(res, 502, { error: String(err.message).slice(0, 400) });
      }
    }

    if (path === '/api/intake/validate-plan' && req.method === 'POST') {
      const body = await readJson(req, res, MAX_INTAKE_BODY);
      if (body === undefined) return;
      const allowedOwners = body.members && typeof body.members === 'object' && !Array.isArray(body.members)
        ? Object.keys(body.members).filter(Boolean)
        : null;
      try {
        const r = validatePlan(body.plan, allowedOwners);
        return send(res, 200, { ok: true, nodes: r.nodes });
      } catch (err) {
        return send(res, 400, { error: err.message, details: Array.isArray(err.details) ? err.details : [] });
      }
    }

    if (path === '/api/github/account' && req.method === 'GET') {
      try {
        return send(res, 200, await getGithubAccount());
      } catch (err) {
        return send(res, /401|unauthorized|gh 不可用/i.test(String(err.message)) ? 401 : 502, { error: String(err.message).slice(0, 300) });
      }
    }

    if (path === '/api/github/repo' && req.method === 'POST') {
      const body = await readJson(req, res, 64 * 1024);
      if (body === undefined) return;
      try {
        return send(res, 200, await createGithubRepo(body));
      } catch (err) {
        const status = ['CONFIRM_REQUIRED', 'BAD_REQUEST'].includes(err.code) ? 400 : err.code === 'REPO_EXISTS' ? 409 : 502;
        return send(res, status, { error: String(err.message).slice(0, 400), code: err.code || 'GH_ERROR' });
      }
    }

    if (path === '/api/plan-draft' && req.method === 'POST') {
      if (apiConfig.requiresKey && !apiConfig.key) return send(res, 400, { error: '生成草稿需要模型 key：先点左下角「API 设置」配置' });
      const body = await readJson(req, res);
      if (body === undefined) return;
      let project = null;
      if (body.id) {
        try {
          project = getProject(root, body.id);
        } catch {}
      }
      const repo = project?.repo || body.repo;
      if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return send(res, 400, { error: '缺仓库地址（owner/name 形式）' });
      try {
        const r = await planDraft(root, {
          repo,
          branch: project?.defaultBranch || body.branch || 'main',
          localRepo: project?.localRepo || body.local || null,
          id: project?.id || null,
          members: project?.members || null,
        });
        return send(res, 200, r);
      } catch (err) {
        return send(res, 502, { error: String(err.message).slice(0, 400) });
      }
    }

    if (path === '/api/projects' && req.method === 'GET') {
      // 单个损坏的数据包只降级那个项目（bundleCorrupt 标记），不能让整个列表 500。
      const list = [];
      for (const p of listProjects(root)) {
        let b = null;
        let bundleCorrupt = false;
        try {
          b = loadBundle(root, p.id);
        } catch {
          bundleCorrupt = true;
        }
        let identity = null;
        try {
          identity = await detectIdentity(p);
        } catch {}
        const admins = adminList(p);
        const ownerId = identity?.memberId || null;
        const mineCount =
          ownerId && b?.facts?.nodes?.length
            ? b.facts.nodes.filter((n) => n.owner === ownerId).length
            : 0;
        list.push({
          id: p.id,
          name: p.name,
          repo: p.repo,
          asOf: b?.asOf || null,
          hash: b?.hashes.facts || null,
          stats: b?.facts.stats || null,
          critical: b?.facts.criticalPath || null,
          identity,
          isAdmin: admins.length > 0 && isAdmin(p, identity),
          admin: admins.join('、') || null,
          mineCount,
          defaultBranch: p.defaultBranch || 'main',
          members: p.members || {},
          bundleCorrupt,
        });
      }
      return send(res, 200, list);
    }

    if (path === '/api/projects' && req.method === 'POST') {
      const body = await readJson(req, res, MAX_INTAKE_BODY);
      if (body === undefined) return;
      if (!body.id || !body.repo) return send(res, 400, { error: '缺 id 或 repo' });
      if (!/^[a-z0-9-]+$/.test(String(body.id))) return send(res, 400, { error: '项目 id 只能用小写字母、数字、连字符' });
      let plan = body.plan;
      if (!plan) {
        // planPath 只允许指向本工具目录内的 projects/<id>/ 或 tmp/：收掉「绝对路径读任意本地 JSON」的原语。
        let planPath = resolve(root, 'projects', body.id, 'plan.json');
        if (body.planPath) {
          const wanted = resolve(root, String(body.planPath));
          const scoped = [resolve(root, 'projects', body.id), resolve(root, 'tmp')];
          const inside = scoped.some((dir) => wanted === dir || wanted.startsWith(dir + sep));
          if (!inside) return send(res, 400, { error: 'planPath 只能指向 projects/<id>/ 或 tmp/ 目录内' });
          planPath = wanted;
        }
        if (!existsSync(planPath)) return send(res, 400, { error: `找不到计划文件: ${planPath}` });
        try {
          plan = JSON.parse(readFileSync(planPath, 'utf8'));
        } catch (err) {
          return send(res, 400, { error: `计划文件解析失败: ${err.message}` });
        }
      }
      if (!Array.isArray(plan?.nodes) || !plan.nodes.length) return send(res, 400, { error: '计划里缺 nodes 数组' });
      let intake = null;
      if (body.intake) {
        try {
          intake = {
            ...body.intake,
            brief: normalizeBrief(body.intake.brief),
            provider: apiConfig.provider,
            model: apiConfig.model,
          };
        } catch (err) {
          return send(res, 400, { error: err.message });
        }
      }
        try {
          const lock = acquireProjectLock(root, body.id, { timeout: 0 });
          if (!lock.acquired) return send(res, 409, { error: lock.error.message, code: 'BUSY' });
          try {
            const adminLogin = (await detectIdentity({ id: body.id, localRepo: body.localRepo || null }))?.login || null;
            const p = createProject(root, {
              id: body.id,
              name: body.name,
              repo: body.repo,
              localRepo: body.localRepo || null,
              defaultBranch: body.defaultBranch || 'main',
              admin: adminLogin,
            members: body.members || plan.members || {},
            plan,
            planSource: body.planSource || plan.source || '',
            intake,
          });
          return send(res, 200, { id: p.id });
        } finally {
          releaseProjectLock(lock);
        }
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
    }

    if (path === '/api/import' && req.method === 'POST') {
      const body = await readJson(req, res, MAX_IMPORT_BODY);
      if (body === undefined) return;
      const bundle = body.bundle || body;
      if (!bundle || typeof bundle !== 'object' || !bundle.project || !/^[a-z0-9-]+$/.test(String(bundle.project.id || ''))) {
        return send(res, 400, { error: '数据包缺少合法的 project.id' });
      }
      // 管理员门槛按「会不会覆盖别人已经在用的数据」分两种：
      //   - 覆盖本机已有项目：会改写已有进度数据，必须是该项目的管理员（403）。
      //   - 新建项目：只在本机新增一份「只读副本」，不动任何已有数据，允许非管理员导入
      //     （同学之间复用数据包的正路）。导入后要写回仍需管理员——写回走本机身份判定。
      // 浏览器跨站 POST 已被 Host/Origin 门禁挡掉，所以新建分支不必再收紧到管理员。
      const existing = listProjects(root).find((p) => p.id === bundle.project.id);
      if (existing && !(await requireAdmin(existing, res))) return;
      const identity = await detectIdentity({ id: bundle.project.id, localRepo: null });
      // 覆盖分支已被本机项目的 requireAdmin 放行——写权限由本机名单决定，不要用包内名单误报只读。
      const readOnly = existing ? false : !isAdmin(bundle.project, identity);
      let check;
      try {
        check = verifyBundle(bundle);
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
      if (!check.ok && !body.force) {
        return send(res, 409, { error: `校验失败：重算 ${check.actual.slice(7, 15)} ≠ 包内 ${String(check.expected).slice(7, 15)}`, forceable: true });
      }
      const lock = acquireProjectLock(root, bundle.project.id, { timeout: 0 });
      if (!lock.acquired) return send(res, 409, { error: lock.error.message, code: 'BUSY' });
      try {
        if (!existing) {
          createProject(root, {
            id: bundle.project.id,
            name: bundle.project.name,
            repo: bundle.project.repo,
            localRepo: null,
            defaultBranch: bundle.project.defaultBranch,
            admin: bundle.project.admin || null,
            members: bundle.project.members,
            plan: bundle.plan,
            planSource: bundle.project.planSource,
          });
        } else if (bundle.project.admin) {
          const cur = getProject(root, bundle.project.id);
          if (!cur.admin) setProjectAdmin(root, cur.id, bundle.project.admin);
        }
        saveBundle(root, bundle);
      } finally {
        releaseProjectLock(lock);
      }
      return send(res, 200, {
        id: bundle.project.id,
        hash: bundle.hashes.facts,
        // 本机身份不是包内管理员 → 这份数据只能看，改不动。
        readOnly,
        notice: readOnly
          ? `已以只读身份导入：本机身份 ${identityLabel(identity)} 不在包内管理员名单，写回会被拒绝。`
          : null,
      });
    }

    const am = /^\/api\/projects\/([a-z0-9-]+)\/agent(?:\/([A-Za-z0-9_-]+))?$/.exec(path);
    if (am && req.method === 'GET') return handleAgent(res, am[1], am[2]);

    const m = /^\/api\/projects\/([a-z0-9-]+)(\/[a-z-]+)?$/.exec(path);
    if (m) {
      const id = m[1];
      const sub = m[2] || '';
      if (!sub && req.method === 'GET') {
        const b = loadBundle(root, id);
        if (!b) return send(res, 404, { error: '还没有审计数据' });
        const role = await roleOf(getProject(root, id));
        return send(res, 200, { ...b, identity: role.identity, isAdmin: role.isAdmin, admin: role.admin, published: publishedInfo(id), briefHistory: loadBriefHistory(root, id) });
      }
      if (sub === '/chat' && req.method === 'POST') return handleChat(req, res, id);
      if (sub === '/refresh' && req.method === 'POST') return handleRefresh(res, id, url.searchParams.get('auto') === '1');
      if (sub === '/sync' && req.method === 'POST') {
        try {
          const r = await syncProject(id, { force: url.searchParams.get('force') === '1' });
          return send(res, 200, r);
        } catch (err) {
          return send(res, 500, { error: String(err.message).slice(0, 300) });
        }
      }
      if (sub === '/publish' && req.method === 'POST') return handlePublish(res, id);
      if (sub === '/identity' && req.method === 'POST') {
        const body = await readJson(req, res);
        if (body === undefined) return;
        const project = getProject(root, id);
        const lock = acquireProjectLock(root, id, { timeout: 0 });
        if (!lock.acquired) return send(res, 409, { error: lock.error.message, code: 'BUSY' });
        try {
          const members = setMemberGithub(root, id, body.memberId, body.github || null);
          clearIdentityCache(project);
          const identity = await detectIdentity(getProject(root, id));
          return send(res, 200, { ok: true, members, identity, label: identityLabel(identity) });
        } catch (err) {
          return send(res, 400, { error: String(err.message).slice(0, 200) });
        } finally {
          releaseProjectLock(lock);
        }
      }
      if (sub === '/link' && req.method === 'POST') return handleLink(res, req, id);
      if (sub === '/pr-note' && req.method === 'POST') return handlePrNote(res, req, id);
      if (sub === '/interpret' && req.method === 'POST') return handleInterpret(res, id);
      if (sub === '/onboarding' && req.method === 'GET') {
        const b = loadBundle(root, id);
        if (!b) return send(res, 404, { error: '还没有审计数据' });
        const project = getProject(root, id);
        let identity = null;
        try {
          identity = await detectIdentity(project);
        } catch {}
        return send(res, 200, { text: renderOnboarding(root, project, b, identity) });
      }
      if (sub === '/trail' && req.method === 'GET') {
        const b = loadBundle(root, id);
        if (!b) return send(res, 404, { error: '还没有审计数据' });
        let verify;
        try {
          const c = verifyBundle(b);
          verify = { ok: c.ok, expected: c.expected, actual: c.actual };
        } catch (err) {
          verify = { ok: false, code: err.code || null, expected: b.hashes?.facts || null, actual: null, error: String(err.message).slice(0, 200) };
        }
        return send(res, 200, { trail: buildTrail(b), verify, markdown: renderTrail(b, verify) });
      }
      if (sub === '/alerts' && req.method === 'GET') {
        const b = loadBundle(root, id);
        if (!b) return send(res, 404, { error: '还没有审计数据' });
        const project = getProject(root, id);
        const alerts = buildAlerts(b.facts, { staleDays: project.staleDays });
        const next = buildNextActions(b.facts, { staleDays: project.staleDays }, 3);
        return send(res, 200, {
          alerts,
          counts: alertCounts(alerts),
          next,
          markdown: renderAlerts(b.facts, alerts, { ...project, hash: b.hashes.facts }),
        });
      }
      if (sub === '/export' && req.method === 'GET') {
        const b = loadBundle(root, id);
        if (!b) return send(res, 404, { error: '还没有审计数据' });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${id}.bundle.pm.json"`,
        });
        return res.end(JSON.stringify(b, null, 2));
      }
    }

    let rel;
    try {
      rel = decodeURIComponent(path === '/' ? '/index.html' : path);
    } catch {
      throw new Error('not found');
    }
    // resolve 后必须仍落在 public/ 内：URL 构造器会归一化 ..，但 %2e%2e 解码后会重新出现，
    // 用前缀断言兜住，替代原来的 `..` 字符串清洗。
    const publicRoot = resolve(root, 'public');
    const file = resolve(publicRoot, '.' + (rel.startsWith('/') ? rel : `/${rel}`));
    if (!file.startsWith(publicRoot + sep)) throw new Error('not found');
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not file');
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    if (res.headersSent) return res.destroy();
    send(res, 404, { error: 'not found' });
  }
}

const server = tlsOptions ? createHttpsServer(tlsOptions, handleRequest) : createServer(handleRequest);

server.listen(PORT, HOST, () => {
  try {
    mkdirSync(join(root, 'tmp'), { recursive: true });
    writeFileSync(join(root, 'tmp', 'server.pid'), String(process.pid), 'utf8');
  } catch {}
  console.log(`PM 工作台: ${secure ? 'https' : 'http'}://${HOST}:${PORT}`);
  if (!secure) {
    console.log('提示：当前是明文 HTTP。需要 HTTPS 时设置 PM_TLS_CERT / PM_TLS_KEY，或在前面套一层 TLS 反代。');
  }
  console.log(`模型: ${apiConfig.model} ｜ key: ${apiConfig.key ? '已配置' : apiConfig.requiresKey ? '未配置（左下角设置）' : '无需'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      rmSync(join(root, 'tmp', 'server.pid'), { force: true });
    } catch {}
    process.exit(0);
  });
}

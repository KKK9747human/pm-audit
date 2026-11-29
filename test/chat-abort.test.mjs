import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// handleChat 的 SSE 上游必须在客户端断开时中止——否则整个 LLM 回复会继续流完，白烧 token。
// 切片真源码，依赖通过临时 deps.mjs 模块注入（函数值走模块导出，不走 JSON），真导入执行。
const repo = fileURLToPath(new URL('../', import.meta.url));
const serverSource = readFileSync(join(repo, 'server.mjs'), 'utf8').replace(/\r\n/g, '\n');

function topLevelFunction(text, signature) {
  const from = text.indexOf(signature);
  assert.notEqual(from, -1, `entry marker missing: ${signature}`);
  const end = text.indexOf('\n}\n', from);
  assert.notEqual(end, -1, `function end missing: ${signature}`);
  return text.slice(from, end + 3);
}

const CHAT_DEPS_SOURCE = String.raw`
export const probe = { aborted: false, consumed: 0, ended: false };
export const apiConfig = {
  provider: 'fixture', baseUrl: 'https://fixture.invalid/v1',
  model: 'fixture-model', key: 'fixture-key', requiresKey: false,
};
export const root = '/fixture-root';
export const readJson = async () => ({ messages: [{ role: 'user', content: 'hi' }], mode: 'advanced' });
export const loadBundle = () => ({
  facts: { nodes: [] }, project: { name: 'Fixture' },
  hashes: { facts: 'sha256:x' }, asOf: '2026-11-29T00:00:00Z',
});
export const getProject = () => ({ id: 'demo', members: {} });
export const detectIdentity = async () => null;
export const systemPrompt = () => 'sys';
export async function fetch(url, opts) {
  const signal = opts.signal;
  const body = (async function* () {
    try {
      while (true) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            probe.aborted = signal.aborted;
            reject(signal.reason || new Error('fixture aborted'));
          }, { once: true });
        });
        probe.consumed += 1;
        yield 'data: fixture-chunk\n\n';
      }
    } finally {
      probe.ended = true;
    }
  })();
  return { ok: true, body };
}
`;

async function loadChatSlice() {
  const dir = mkdtempSync(join(tmpdir(), 'pm-chat-abort-'));
  const depsFile = join(dir, 'deps.mjs');
  writeFileSync(depsFile, CHAT_DEPS_SOURCE, 'utf8');
  const chatFn = topLevelFunction(serverSource, 'async function handleChat(');
  const sendFn = topLevelFunction(serverSource, 'function send(');
  const chatFile = join(dir, 'chat.mjs');
  writeFileSync(chatFile, [
    `import { probe, apiConfig, root, readJson, loadBundle, getProject, detectIdentity, systemPrompt, fetch } from './deps.mjs';`,
    chatFn,
    sendFn,
    `export { handleChat, probe };`,
  ].join('\n'), 'utf8');
  const mod = await import(pathToFileURL(chatFile).href);
  return mod;
}

function makeRes() {
  const res = new EventEmitter();
  res.writeHead = () => {};
  res.write = () => {};
  res.end = () => { res.writableEnded = true; };
  res.destroyed = false;
  res.writableEnded = false;
  return res;
}

test('handleChat: 客户端断开必须中止上游 signal、终止流、正常收尾', async () => {
  const { handleChat, probe } = await loadChatSlice();
  const res = makeRes();
  const run = handleChat({ headers: {} }, res, 'demo');
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(probe.consumed >= 1, '客户端未断开时上游流应正常产出');
  assert.equal(res.writableEnded, false, '流保持活跃');

  res.emit('close');
  await run;

  assert.equal(probe.aborted, true, '客户端断开必须中止上游 AbortSignal');
  assert.equal(probe.ended, true, '上游流必须被终止（finally 必然到达）');
  assert.equal(res.writableEnded, true, 'handler 收尾调用 res.end');
  assert.equal(res.__sent, undefined, '断开不是错误，不应发 502');
});

test('handleChat: 上游连接失败且客户端已断开时，不再对已销毁的连接写响应', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-chat-abort2-'));
  // 复用同一个 deps 源，但把 fetch 换成永远失败、把 readJson 换成抛「响应已发送」的桩
  const depsFile = join(dir, 'deps.mjs');
  writeFileSync(depsFile, CHAT_DEPS_SOURCE.replace(
    "return { ok: true, body };",
    "throw new Error('fixture connect refused');",
  ), 'utf8');
  const chatFn = topLevelFunction(serverSource, 'async function handleChat(');
  const sendFn = topLevelFunction(serverSource, 'function send(');
  const chatFile = join(dir, 'chat.mjs');
  writeFileSync(chatFile, [
    `import { probe, apiConfig, root, readJson, loadBundle, getProject, detectIdentity, systemPrompt, fetch } from './deps.mjs';`,
    chatFn,
    sendFn,
    `export { handleChat };`,
  ].join('\n'), 'utf8');
  const { handleChat } = await import(pathToFileURL(chatFile).href);

  const res = new EventEmitter();
  res.writeHead = () => {};
  res.write = () => {};
  res.end = () => { res.writableEnded = true; };
  res.destroyed = false;
  res.writableEnded = false;

  const run = handleChat({ headers: {} }, res, 'demo');
  await new Promise((r) => setTimeout(r, 10));
  res.destroyed = true; // 客户端在连接上游期间断开
  res.emit('close');
  await run;
  assert.equal(res.writableEnded, true, '对已断开的连接只做无害收尾');
  assert.equal(res.__sent, undefined, '不得对已销毁的 socket 发 502');
});

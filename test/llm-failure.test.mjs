import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// complete() 的失败分支：无 key、网络失败、超时、HTTP 错误、非法 JSON，以及成功路径的
// 请求形状。切片真源码；fetch 经临时 deps.mjs 注入（替身可编程行为），loadEnv/
// resolveApiConfig 走真实现（.env 由 fixture root 提供）。
const repo = fileURLToPath(new URL('../', import.meta.url));
const llmSource = readFileSync(join(repo, 'src', 'llm.mjs'), 'utf8').replace(/\r\n/g, '\n');

function topLevelFunction(text, signature) {
  const from = text.indexOf(signature);
  assert.notEqual(from, -1, `entry marker missing: ${signature}`);
  const end = text.indexOf('\n}\n', from);
  assert.notEqual(end, -1, `function end missing: ${signature}`);
  return text.slice(from, end + 3);
}

const DEPS_SOURCE = [
  'export const calls = [];',
  'export async function fetch(url, opts = {}) {',
  '  calls.push({ url, opts });',
  '  if (opts.signal) {',
  '    await new Promise((resolve, reject) => {',
  '      const timer = setTimeout(resolve, 50);',
  '      opts.signal.addEventListener("abort", () => { clearTimeout(timer); reject(opts.signal.reason || new Error("aborted")); }, { once: true });',
  '    });',
  '  }',
  '  if (fetch.behavior === "network") throw new Error("connect ECONNREFUSED 127.0.0.1:1");',
  '  if (fetch.behavior === "http-error") return { ok: false, status: 401, text: async () => "invalid api key" };',
  '  if (fetch.behavior === "bad-json") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token < in JSON"); } };',
  '  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "  你好 " } }] }) };',
  '}',
  'fetch.behavior = null;',
  'fetch.reset = () => { fetch.behavior = null; calls.length = 0; };',
].join('\n');

const completeMod = (async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-llm-fail-'));
  writeFileSync(join(dir, 'deps.mjs'), DEPS_SOURCE, 'utf8');
  const llmUrl = pathToFileURL(join(repo, 'src', 'llm.mjs')).href;
  const completeFn = topLevelFunction(llmSource, 'export async function complete(').replace(/^export\s+/, '');
  writeFileSync(join(dir, 'complete.mjs'), [
    `import { loadEnv, resolveApiConfig } from ${JSON.stringify(llmUrl)};`,
    `import { fetch, calls } from './deps.mjs';`,
    completeFn,
    `export { complete, calls, fetch };`,
  ].join('\n'), 'utf8');
  return import(pathToFileURL(join(dir, 'complete.mjs')).href);
})();

function makeRoot(t, envLines = null) {
  const root = mkdtempSync(join(tmpdir(), 'pm-llm-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (envLines) writeFileSync(join(root, '.env'), envLines.join('\n'), 'utf8');
  return root;
}

const CUSTOM_ENV = ['PM_API_PROVIDER=custom', 'PM_API_BASE=https://fixture.invalid/v1', 'PM_API_MODEL=fixture-model', 'PM_API_KEY=fixture-key'];

test('complete: 未配置 key 直接人话报错，不发请求', async (t) => {
  const { complete, calls, fetch } = await completeMod;
  fetch.reset();
  const root = makeRoot(t); // 无 .env → 默认 longcat，requiresKey
  await assert.rejects(() => complete(root, [{ role: 'user', content: 'hi' }]), /未配置 API key/);
  assert.deepEqual(calls, [], '未配置 key 不得发起网络请求');
});

test('complete: 网络失败 → 「连接模型失败」并携带原因', async (t) => {
  const { complete, fetch } = await completeMod;
  fetch.reset();
  fetch.behavior = 'network';
  const root = makeRoot(t, CUSTOM_ENV);
  await assert.rejects(
    () => complete(root, [{ role: 'user', content: 'hi' }]),
    /连接模型失败.*ECONNREFUSED/,
  );
});

test('complete: 超时 → 「模型响应超时」', async (t) => {
  const { complete, fetch } = await completeMod;
  fetch.reset();
  const root = makeRoot(t, CUSTOM_ENV);
  const controller = new AbortController();
  const reason = Object.assign(new Error('The operation was aborted due to deadline'), { name: 'TimeoutError' });
  setTimeout(() => controller.abort(reason), 15);
  await assert.rejects(
    () => complete(root, [{ role: 'user', content: 'hi' }], { signal: controller.signal }),
    /模型响应超时/,
  );
});

test('complete: HTTP 非 2xx → 状态码与响应片段都在错误里', async (t) => {
  const { complete, fetch } = await completeMod;
  fetch.reset();
  fetch.behavior = 'http-error';
  const root = makeRoot(t, CUSTOM_ENV);
  await assert.rejects(
    () => complete(root, [{ role: 'user', content: 'hi' }]),
    (err) => /模型返回 401/.test(err.message) && /invalid api key/.test(err.message),
  );
});

test('complete: 200 但响应不是 JSON → 明确报「不是合法 JSON」而不是 SyntaxError', async (t) => {
  const { complete, fetch } = await completeMod;
  fetch.reset();
  fetch.behavior = 'bad-json';
  const root = makeRoot(t, CUSTOM_ENV);
  await assert.rejects(() => complete(root, [{ role: 'user', content: 'hi' }]), /不是合法 JSON/);
});

test('complete: 成功路径返回 trim 后的内容，请求形状正确', async (t) => {
  const { complete, calls, fetch } = await completeMod;
  fetch.reset();
  const root = makeRoot(t, CUSTOM_ENV);
  const messages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];
  const answer = await complete(root, messages);
  assert.equal(answer, '你好');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://fixture.invalid/v1/chat/completions');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer fixture-key');
  const body = JSON.parse(calls[0].opts.body);
  assert.deepEqual(body, {
    model: 'fixture-model',
    temperature: 0.3,
    max_tokens: 1600,
    stream: false,
    messages,
  });
});

test('complete: 无需 key 的服务商（ollama）不带 Authorization 也能请求', async (t) => {
  const { complete, calls, fetch } = await completeMod;
  fetch.reset();
  const root = makeRoot(t, ['PM_API_PROVIDER=ollama']);
  const answer = await complete(root, [{ role: 'user', content: 'hi' }]);
  assert.equal(answer, '你好');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.headers.Authorization, undefined, '无 key 不带认证头');
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
});

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const testDir = join(root, 'test');
const extraArgs = process.argv.slice(2);
const hasExplicitTarget = extraArgs.some((arg) => !arg.startsWith('-'));

const files = hasExplicitTarget
  ? []
  : readdirSync(testDir)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join('test', name));

if (!hasExplicitTarget && !files.length) {
  console.error('未找到 test/*.test.mjs 测试文件');
  process.exit(1);
}

// Node 18/20 与 Windows 命令行不自动展开带引号的 glob，显式列举文件确保跨平台一致。
const result = spawnSync(process.execPath, ['--test', ...extraArgs, ...files], {
  cwd: root,
  stdio: 'inherit',
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);

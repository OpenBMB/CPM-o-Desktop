// 在 Windows 上用已组装目录里的 Node 跑，PowerShell 示例
// & "$env:LOCALAPPDATA\Programs\CPM-o Desktop\cpm-node.exe" desktop/ci/windows/node-launchers-smoke.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const runtime = join(dirname(process.execPath), 'resources', 'app', 'runtime');
const bin = join(runtime, 'bin');
const npmVersion = JSON.parse(readFileSync(join(runtime, 'npm', 'package.json'), 'utf8')).version;
const system32 = join(process.env.SystemRoot, 'System32');
const cwd = mkdtempSync(join(tmpdir(), 'cpmo node '));

// 不让开发机的 node.exe 或 npm 配置掩盖随包脚本的问题。
const env = {
  SystemRoot: process.env.SystemRoot,
  PATH: `${bin};${system32}`,
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  USERPROFILE: cwd,
  TEMP: cwd,
  TMP: cwd,
  NPM_CONFIG_OFFLINE: 'true',
};

function run(command, expectedStatus = 0) {
  // /s /c 只去掉最外层引号，保留 npm 启动脚本实际使用的 "node"。
  const result = spawnSync(join(system32, 'cmd.exe'), ['/d', '/s', '/c', `"${command}"`], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedStatus, `${command} (exit ${result.status})\n${result.stderr}`);
  return result.stdout.trim();
}

try {
  for (const [name, version] of [['node', process.version], ['npm', npmVersion], ['npx', npmVersion]]) {
    for (const command of [name, `"${name}"`, `"${join(bin, name + '.cmd')}"`]) {
      assert.equal(run(`${command} --version`), version, command);
    }
  }
  assert.equal(run('"node" -p "process.execPath"'), process.execPath);
  assert.equal(run('"node" -p "process.argv[1]" "two words"'), 'two words');
  run('"node" -e "process.exit(37)"', 37);
  console.log('Windows node, npm and npx launchers passed');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

/**
 * ACP 驱动的进程抽象与生命周期小工具：驱动只依赖注入的 AgentSpawn，不直接碰 child_process / executor。
 * childProcessSpawn 是基于 node:child_process 的最小实现（stdio 全管道、不经 shell、env 完全由调用方给定），
 * 信号只发给直接子进程——会再派生进程的 agent（npx 拉起的适配器、codex app-server 等）在生产里应注入
 * 按进程组收尾的实现（如基于 services/process-group 的 ProcessGroup）。
 */
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { envPathOf, prepareSpawn, preparedSpawnOptions } from '../../../services/platform-exec';
import { withinMs } from './signals';
import { createAcpStderrDecoder } from './acp-stderr';

export interface AgentProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): void;
  /** 进程退出：退出码（被信号终止为 null）；启动失败（如 ENOENT）则 reject。 */
  exited: Promise<number | null>;
}

export type AgentSpawn = (cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => AgentProcess;

export const childProcessSpawn: AgentSpawn = (cmd, args, opts) => {
  // Windows：PATHEXT 定位、.cmd 包装经 cmd.exe（已转义）、不弹控制台窗口；批处理参数不合法时同步抛 PlatformExecError
  const envPath = envPathOf(opts.env);
  const launch = prepareSpawn(cmd, args, envPath !== undefined ? { envPath } : {});
  const child = spawn(launch.command, launch.args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, ...preparedSpawnOptions(launch) });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  exited.catch(() => undefined); // 由驱动消费；这里防未处理拒绝
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: (signal) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    },
    exited,
  };
};

export type LaunchFile = { path: string; content: string; mode: number };

const STDERR_TAIL_CHARS = 8000;

/** 持续收集 stderr 尾部（诊断用）。 */
export function collectTail(stream: Readable, platform: NodeJS.Platform = process.platform): () => Promise<string> {
  const decoder = createAcpStderrDecoder(platform);
  let tail = '';
  stream.on('data', (chunk: Buffer | string) => {
    tail = (tail + decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)).slice(-STDERR_TAIL_CHARS);
  });
  const drained = new Promise<void>((resolve) => {
    stream.once('end', resolve);
    stream.once('close', resolve);
    stream.on('error', () => resolve());
  });
  return async () => {
    // exit 可能早于 stderr 的最后一段。孙进程也可能一直占着管道，不能无限等。
    await withinMs(drained, 300);
    return (tail + decoder.end()).slice(-STDERR_TAIL_CHARS);
  };
}

/** 启动前写入配置文件（父目录 0700，文件按给定 mode，一般 0600）。 */
export async function writeLaunchFiles(files: LaunchFile[]): Promise<void> {
  for (const f of files) {
    await mkdir(dirname(f.path), { recursive: true, mode: 0o700 });
    await writeFile(f.path, f.content, { mode: f.mode });
  }
}

export async function removeLaunchFiles(files: LaunchFile[]): Promise<void> {
  await Promise.allSettled(files.map((f) => rm(f.path, { force: true })));
}

/** 收尾：graceful 时先关 stdin 等它自己退出；仍在则 SIGTERM，再不退 SIGKILL（每步宽限 graceMs）。 */
export async function shutdownProcess(proc: AgentProcess, exited: Promise<void>, graceful: boolean, graceMs: number): Promise<void> {
  if (graceful) {
    proc.stdin.end();
    if ((await withinMs(exited.then(() => true), graceMs)) === true) return;
  }
  proc.kill('SIGTERM');
  if ((await withinMs(exited.then(() => true), graceMs)) === true) return;
  proc.kill('SIGKILL');
  await withinMs(exited, graceMs);
}

/**
 * ACP 模式的一次运行：桥接层 runAcpAgent（initialize → new/resume/load → prompt → 收尾），进程经 executorAgentSpawn
 * 起在 executor 里（进程组、审计、超时可暂停、cancelTask / 宿主关停清剿都生效）。
 * claude / codex 走钉版本适配器（adapters.ts）：本机已缓存 → 宿主 node 直接起缓存里的入口（不联网）；没缓存 → npx 现下载
 * （进度消息里先说明「首次使用：正在下载」，失败翻成人话）；两种都以 CPM-o Desktop 自己的空目录为进程工作目录（不让 npx 读工作区里的
 * node_modules / .npmrc），会话工作目录照常是任务工作区。
 */
import { PassThrough, Writable } from 'node:stream';
import type { ExecResult } from '@cpmo/protocol';
import type { ExecHandle } from '../../services/executor';
import { planAcpLaunch, runAcpAgent, type AcpAgentProfile, type AgentSpawn } from './bridge';
import { anySignal, withinMs } from './bridge/signals';
import { createAcpStderrDecoder } from './bridge/acp-stderr';
import { ACP_ADAPTERS, adapterCacheStatus, adapterFailureText, adapterLoginText, adapterProcessCwd, clearIncompleteAdapterCache, isAdapterDriver, isAdapterLoginError, resolveAdapterLaunch, type AdapterLaunch } from './adapters';
import { resolveAgentBinary } from './binaries';
import { safeExtraArgs } from './argv-safety';
import { childEnv, type AgentRunOutcome, type RunScope } from './run-scope';
import { acpModelOptions } from './run-support';

/** AgentSpawn 的进程组实现：经 executor.launch（审计 / 超时 / cancelTask / 宿主关停清剿都生效）。 */
function executorAgentSpawn(
  scope: RunScope,
  onHandle: (handle: ExecHandle) => void,
  onStop: (reason: 'timeout' | 'cancelled') => void,
  extraAllowlist: readonly string[] = [],
): AgentSpawn {
  const { spec, log } = scope;
  const envAllowlist = [...scope.envAllowlist, ...extraAllowlist];
  return (cmd, args, opts) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const handle = spec.executor.launch(
      {
        taskId: spec.identity.taskId,
        driver: 'local',
        cmd,
        args,
        cwd: opts.cwd,
        env: opts.env,
        envAllowlist,
        timeoutMs: spec.profile.timeoutMs,
      },
      {
        // 审计落进 agent-runner 受理时登记的那一行（同一 id），历史查询一行看全
        runId: spec.identity.runId,
        stdin: true,
        reapGroupOnExit: true,
        stderrDecoder: createAcpStderrDecoder(),
        redact: scope.secrets.list(),
        onEvent: (event) => {
          if (event.type === 'stdout') stdout.write(event.chunk);
          else if (event.type === 'stderr') stderr.write(event.chunk);
        },
        onLine: (stream, line) => (stream === 'stdout' ? log.stdout(line) : log.entry('stderr', { line })),
        onStopRequested: onStop,
      },
    );
    onHandle(handle);
    const stdin = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const line of text.split('\n')) if (line.trim() !== '') log.entry('stdin', { line: line.length > 8_000 ? `${line.slice(0, 8_000)}…` : line });
        handle.write(text);
        callback();
      },
      final(callback) {
        handle.endInput();
        callback();
      },
    });
    const exited = handle.done.then((result) => {
      stdout.end();
      stderr.end();
      if (result.exitCode === null && result.killed === undefined && result.error !== undefined && result.durationMs < 1_000 && /ENOENT|spawn|策略拦截/.test(result.error)) {
        const error = new Error(result.error) as NodeJS.ErrnoException;
        if (/ENOENT/.test(result.error)) error.code = 'ENOENT';
        throw error;
      }
      return result.exitCode;
    });
    exited.catch(() => undefined);
    return { stdin, stdout, stderr, exited, kill: (signal) => handle.kill(signal === 'SIGKILL' ? 'immediate' : 'graceful') };
  };
}

/** claude / codex：怎么起适配器（已缓存直接起 / npx 现下载）+ 首次下载的说明。 */
function prepareAdapter(scope: RunScope, driver: 'claude' | 'codex'): AdapterLaunch {
  // 上次下载中途被杀留下的半个目录：npx 不会自愈（每次 ENOENT），先清掉再下
  const cleared = clearIncompleteAdapterCache(adapterCacheStatus(driver));
  const adapter = resolveAdapterLaunch(driver);
  if (cleared) scope.notes.push(`${ACP_ADAPTERS[driver].label} 适配器上次下载没完成，已清掉残留重新下载。`);
  scope.secrets.addInherited(adapter.envAllowlist);
  if (!adapter.cached) {
    const info = ACP_ADAPTERS[driver];
    const why = adapter.status.problem !== undefined ? `（${adapter.status.problem}）` : '';
    const text = `首次使用：正在联网下载 ${info.label} 适配器（约 ${info.downloadMb} MB）${why}，可能要几十秒到几分钟；下次直接用本机缓存。`;
    scope.notes.push(`${text}想提前下好，可在「能力」页 › 子智能体 点「预热适配器」。`);
    scope.emit({ kind: 'status', text });
  }
  return adapter;
}

export async function runAcpMode(scope: RunScope): Promise<AgentRunOutcome> {
  const { spec, log } = scope;
  const driverId = spec.profile.driver as AcpAgentProfile;
  const adapterDriver = isAdapterDriver(driverId) ? driverId : undefined;
  const adapter = adapterDriver !== undefined ? prepareAdapter(scope, adapterDriver) : undefined;
  const cmd = adapter?.cmd ?? resolveAgentBinary(spec.profile.binPath) ?? spec.profile.binPath;
  const model = acpModelOptions(driverId, spec.profile);
  // 档位 extraArgs（P1-2：ACP 模式以前整个丢掉）：先去掉与安全参数冲突的项，再由启动计划放到各家合适的位置
  const extra = safeExtraArgs(driverId, spec.profile.extraArgs);
  if (extra.note !== undefined) scope.notes.push(extra.note);
  const plan = planAcpLaunch(driverId, {
    configDir: scope.configDir,
    cmd,
    ...(adapter !== undefined ? { baseArgs: adapter.args } : {}),
    policy: spec.policy,
    extraArgs: extra.args,
    ...(spec.profile.model !== undefined ? { model: spec.profile.model } : {}),
    ...(scope.endpoint !== undefined ? { endpoint: scope.endpoint } : {}),
    ...(model.baseConfig !== undefined ? { baseConfig: model.baseConfig } : {}),
  });
  const args = model.rewriteArgs(plan.args);
  // 启动计划里的安全变量（权限 / 信任 / 项目配置开关）压过档位 env
  const env = childEnv(cmd, spec.profile.env, model.env, plan.env);
  scope.notes.push(...model.notes);
  let handle: ExecHandle | undefined;
  let stopReason: 'timeout' | 'cancelled' | undefined;
  const spawn = executorAgentSpawn(
    scope,
    (live) => {
      handle = live;
      spec.registerPause(() => live.pauseTimeout());
    },
    (reason) => {
      stopReason = reason;
      scope.abort.abort();
    },
    adapter?.envAllowlist ?? [],
  );
  const signal = anySignal([spec.signal, scope.abort.signal]);
  try {
    const result = await runAcpAgent({
      run: spec.identity,
      spawn,
      handlers: spec.handlers,
      launch: { cmd: plan.cmd, args, env: {}, files: [...plan.files, ...model.files] },
      mcpServers: plan.mcpServers,
      ...(plan.sessionMeta !== undefined ? { sessionMeta: plan.sessionMeta } : {}),
      ...(plan.sessionMode !== undefined ? { sessionMode: plan.sessionMode } : {}),
      ...(plan.sessionModeRequired === true ? { sessionModeRequired: true } : {}),
      ...(plan.permissionHint !== undefined ? { permissionHint: plan.permissionHint } : {}),
      cwd: spec.cwd,
      ...(adapter !== undefined ? { processCwd: adapterProcessCwd(spec.executor.workspacesRoot) } : {}),
      env,
      prompt: scope.task,
      ...(spec.images !== undefined ? { images: spec.images } : {}),
      onEvent: scope.emit,
      signal: signal.signal,
      ...(spec.resumeSessionId !== undefined ? { resumeSessionId: spec.resumeSessionId } : {}),
      ...(scope.bridgeServerName !== undefined ? { bridgeServerName: scope.bridgeServerName } : {}),
      // npx 首次下载适配器可能很久：握手 / 建会话放宽到 3 分钟（已缓存的秒起，用缺省 60s）
      ...(adapter !== undefined && !adapter.cached ? { timeouts: { requestMs: 180_000 } } : {}),
    });
    scope.notes.push(...(result.warnings ?? []));
    if (result.resumeError !== undefined) scope.notes.push(`续接会话失败（${result.resumeError}），已新开会话。`);
    // runAcpAgent 收尾后进程应已退出；万一还挂着（孙进程占着管道等），立即按组清掉再取结果
    let execResult: ExecResult | undefined;
    if (handle !== undefined) {
      execResult = await withinMs(handle.done, 5_000);
      if (execResult === undefined) {
        handle.kill('immediate');
        execResult = await handle.done;
      }
    }
    const killed = execResult?.killed ?? stopReason;
    // 适配器没握上手（agentInfo 缺失）：没缓存 = 下载 / 启动失败，已缓存 = 缓存坏了——都翻成人话
    const adapterFailed = adapterDriver !== undefined && adapter !== undefined && result.agentInfo === undefined;
    let error: string | undefined;
    if (killed === 'timeout') {
      error =
        adapterFailed && !adapter.cached
          ? adapterFailureText(adapterDriver, `下载超时：agent 无响应 ${result.error ?? ''}`)
          : `子智能体超时（${Math.round(spec.profile.timeoutMs / 1000)} 秒，等你回答的时间不计）——可在「能力」页 › 子智能体 › 设置（档位覆盖） 调大该档位 timeoutMs，或把任务拆小。`;
    } else if (killed === 'cancelled' || (spec.signal?.aborted === true && result.isError)) error = '子智能体已取消。';
    else if (result.isError) {
      // 执行策略拦截（允许清单 / 阻断模式）不是适配器的问题：照原文说
      if (adapterFailed && /策略拦截/.test(result.error ?? '')) error = result.error;
      else if (adapterFailed) error = adapterFailureText(adapterDriver, result.error, { cached: adapter.cached, exitCode: result.exitCode ?? execResult?.exitCode });
      else if (adapterDriver !== undefined && isAdapterLoginError(result.error)) error = adapterLoginText(adapterDriver, result.error);
      else error = result.error ?? 'ACP 子智能体报告失败';
    }
    log.entry('note', { acpStopReason: result.stopReason, agentInfo: result.agentInfo, resumed: result.resumed });
    return {
      ok: error === undefined,
      text: result.text !== '' ? result.text : scope.acc.text,
      exitCode: result.exitCode ?? execResult?.exitCode ?? null,
      durationMs: Date.now() - scope.startedAt,
      logPath: log.path,
      notes: scope.notes,
      ...(execResult !== undefined ? { execRunId: execResult.runId } : {}),
      ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
      ...(killed !== undefined ? { killed } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(result.usage !== undefined ? { usage: result.usage } : {}),
    };
  } finally {
    signal.dispose();
  }
}

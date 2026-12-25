/**
 * 系统原生的「选择文件夹 / 文件」对话框（coding 前台选工作区、给 agent 指定可执行文件用）。admin-server 就跑在用户这台机器上，页面（浏览器 / 桌面壳）
 * 拿不到原生对话框选中的真实路径，所以由服务端弹：
 *
 * | 平台    | 命令                                                                                 | 取消                     |
 * |---------|--------------------------------------------------------------------------------------|--------------------------|
 * | macOS   | `osascript -e 'activate' -e 'POSIX path of (choose folder with prompt …)'`             | 退出码 1，stderr 含 -128 |
 * | Windows | PowerShell `System.Windows.Forms.FolderBrowserDialog`                                | 输出为空                 |
 * | Linux   | `zenity --file-selection --directory`，没有就 `kdialog --getexistingdirectory`         | 退出码 1                 |
 *
 * 选文件（kind=file）：macOS `choose file`、Windows `OpenFileDialog`、Linux `zenity --file-selection` / `kdialog --getopenfilename`。
 * macOS 先 `activate`（osascript 自己）把对话框带到最前面，不需要「自动化」授权。
 * 同一时刻只弹一个（第二个请求回 busy）；用户一直不选，到 PICK_TIMEOUT_MS 收掉。
 */
import { spawn } from 'node:child_process';
import os from 'node:os';

export type FolderPickResult =
  | { ok: true; path: string }
  | { ok: true; cancelled: true }
  | { ok: false; code: 'busy' | 'unsupported' | 'failed'; detail: string };

export interface PickCommand {
  command: string;
  args: string[];
}

export interface RunOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 命令本身不存在（ENOENT）。 */
  missing?: boolean;
}

/** 跑一个命令到结束（测试注入）。 */
export type PickRunner = (cmd: PickCommand, timeoutMs: number) => Promise<RunOutcome>;

export const PICK_TIMEOUT_MS = 10 * 60_000;

/** 选什么：文件夹（工作区）或文件（agent 可执行文件）。 */
export type PickKind = 'folder' | 'file';

const appleString = (text: string): string => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// Windows PowerShell 的 Console.Out 可能使用本地代码页（如 936）。直接写 UTF-8 字节，避免改动共享控制台的编码。
const windowsSelection = (property: 'FileName' | 'SelectedPath'): string =>
  [
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
    `$bytes = [Text.Encoding]::UTF8.GetBytes($d.${property});`,
    '[Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)',
    '}',
  ].join(' ');

/** 各平台要试的命令（按顺序，前一个不存在才试下一个）。 */
export function pickCommands(platform: NodeJS.Platform, prompt: string, startDir?: string, kind: PickKind = 'folder'): PickCommand[] {
  if (platform === 'darwin') {
    const from = startDir !== undefined ? ` default location (POSIX file ${appleString(startDir)})` : '';
    const what = kind === 'file' ? 'choose file' : 'choose folder';
    return [{ command: 'osascript', args: ['-e', 'activate', '-e', `POSIX path of (${what} with prompt ${appleString(prompt)}${from})`] }];
  }
  if (platform === 'win32' && kind === 'file') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.OpenFileDialog',
      `$d.Title = '${prompt.replace(/'/g, "''")}'`,
      "$d.Filter = 'Programs (*.exe;*.cmd;*.bat;*.ps1)|*.exe;*.cmd;*.bat;*.ps1|All files (*.*)|*.*'",
      ...(startDir !== undefined ? [`$d.InitialDirectory = '${startDir.replace(/'/g, "''")}'`] : []),
      windowsSelection('FileName'),
    ].join('; ');
    return [{ command: 'powershell.exe', args: ['-NoProfile', '-STA', '-Command', script] }];
  }
  if (platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$d.Description = '${prompt.replace(/'/g, "''")}'`,
      '$d.ShowNewFolderButton = $true',
      ...(startDir !== undefined ? [`$d.SelectedPath = '${startDir.replace(/'/g, "''")}'`] : []),
      windowsSelection('SelectedPath'),
    ].join('; ');
    return [{ command: 'powershell.exe', args: ['-NoProfile', '-STA', '-Command', script] }];
  }
  if (kind === 'file') {
    return [
      { command: 'zenity', args: ['--file-selection', `--title=${prompt}`, ...(startDir !== undefined ? [`--filename=${startDir.replace(/\/?$/, '/')}`] : [])] },
      { command: 'kdialog', args: ['--getopenfilename', startDir ?? os.homedir(), '--title', prompt] },
    ];
  }
  return [
    { command: 'zenity', args: ['--file-selection', '--directory', `--title=${prompt}`, ...(startDir !== undefined ? [`--filename=${startDir.replace(/\/?$/, '/')}`] : [])] },
    { command: 'kdialog', args: ['--getexistingdirectory', startDir ?? os.homedir(), '--title', prompt] },
  ];
}

export const runPickCommand: PickRunner = (cmd, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cmd.command, cmd.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    timer.unref?.();
    const done = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error: NodeJS.ErrnoException) => done({ code: null, stdout, stderr: error.message, ...(error.code === 'ENOENT' ? { missing: true } : {}) }));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });

/** 读一次命令结局：选中 / 取消 / 失败。 */
export function interpretPick(platform: NodeJS.Platform, outcome: RunOutcome): FolderPickResult {
  const chosen = outcome.stdout.trim();
  if (outcome.code === 0 && chosen !== '') return { ok: true, path: platform === 'win32' || chosen === '/' ? chosen : chosen.replace(/\/+$/, '') };
  if (platform === 'darwin' && /-128\b/.test(outcome.stderr)) return { ok: true, cancelled: true };
  if (platform === 'win32' && outcome.code === 0) return { ok: true, cancelled: true };
  if (platform !== 'darwin' && platform !== 'win32' && outcome.code === 1) return { ok: true, cancelled: true };
  return { ok: false, code: 'failed', detail: `exit ${String(outcome.code)}: ${outcome.stderr.trim().slice(0, 300)}` };
}

export class FolderPicker {
  private busy = false;

  constructor(
    private readonly runner: PickRunner = runPickCommand,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly timeoutMs: number = PICK_TIMEOUT_MS,
  ) {}

  async pick(prompt: string, startDir?: string, kind: PickKind = 'folder'): Promise<FolderPickResult> {
    if (this.busy) return { ok: false, code: 'busy', detail: '已经有一个选择对话框开着' };
    this.busy = true;
    try {
      for (const cmd of pickCommands(this.platform, prompt, startDir, kind)) {
        const outcome = await this.runner(cmd, this.timeoutMs);
        if (outcome.missing === true) continue;
        return interpretPick(this.platform, outcome);
      }
      return { ok: false, code: 'unsupported', detail: `${this.platform} 上没有可用的系统选择${kind === 'file' ? '文件' : '文件夹'}对话框` };
    } finally {
      this.busy = false;
    }
  }
}

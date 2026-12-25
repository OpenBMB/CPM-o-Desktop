/**
 * 系统原生的选择文件夹对话框（coding 前台选工作区）：各平台的命令、选中 / 取消 / 失败的判读、同一时刻只弹一个、
 * 命令不存在时换下一个（Linux：zenity → kdialog）、都没有 = unsupported。真对话框不弹（注入 runner）。
 */
import { describe, expect, it } from 'vitest';
import { FolderPicker, interpretPick, pickCommands, runPickCommand, type PickRunner } from '../src/folder-picker';

describe('pickCommands', () => {
  it('macOS：osascript 先 activate 再 choose folder；提示与起点里的引号转义', () => {
    const [cmd] = pickCommands('darwin', '选 "工作区"', '/Users/me/code');
    expect(cmd!.command).toBe('osascript');
    expect(cmd!.args).toEqual(['-e', 'activate', '-e', 'POSIX path of (choose folder with prompt "选 \\"工作区\\"" default location (POSIX file "/Users/me/code"))']);
  });
  it('Linux：zenity 在前、kdialog 兜底；Windows：PowerShell FolderBrowserDialog', () => {
    expect(pickCommands('linux', 'x').map((c) => c.command)).toEqual(['zenity', 'kdialog']);
    const [win] = pickCommands('win32', "it's");
    expect(win!.command).toBe('powershell.exe');
    expect(win!.args.at(-1)).toContain("$d.Description = 'it''s'");
  });
  it.each([
    ['folder', 'SelectedPath'],
    ['file', 'FileName'],
  ] as const)('Windows %s：选中路径按 UTF-8 写入管道，不依赖控制台代码页', (kind, property) => {
    const [cmd] = pickCommands('win32', '选择', undefined, kind);
    const script = cmd!.args.at(-1)!;
    expect(script).toContain(`[Text.Encoding]::UTF8.GetBytes($d.${property})`);
    expect(script).toContain('[Console]::OpenStandardOutput().Write(');
  });
});

describe('runPickCommand', () => {
  it('中文路径的一个 UTF-8 字符分两次写入时仍能完整读回', async () => {
    const script = `
      const bytes = Buffer.from('测试');
      process.stdout.write(bytes.subarray(0, 1));
      setTimeout(() => process.stdout.write(bytes.subarray(1)), 50);
    `;
    const result = await runPickCommand({ command: process.execPath, args: ['-e', script] }, 3000);
    expect(result).toEqual({ code: 0, stdout: '测试', stderr: '' });
  });
});

describe('interpretPick', () => {
  it('选中：去掉末尾斜杠和换行；macOS 取消（-128）、Linux 退出码 1、Windows 空输出都算取消', () => {
    expect(interpretPick('darwin', { code: 0, stdout: '/Users/me/code/app/\n', stderr: '' })).toEqual({ ok: true, path: '/Users/me/code/app' });
    expect(interpretPick('darwin', { code: 1, stdout: '', stderr: 'execution error: User canceled. (-128)' })).toEqual({ ok: true, cancelled: true });
    expect(interpretPick('linux', { code: 1, stdout: '', stderr: '' })).toEqual({ ok: true, cancelled: true });
    expect(interpretPick('win32', { code: 0, stdout: '', stderr: '' })).toEqual({ ok: true, cancelled: true });
    expect(interpretPick('win32', { code: 0, stdout: 'C:\\code\\app', stderr: '' })).toEqual({ ok: true, path: 'C:\\code\\app' });
    expect(interpretPick('darwin', { code: 1, stdout: '', stderr: 'boom' })).toMatchObject({ ok: false, code: 'failed' });
  });
});

describe('FolderPicker', () => {
  it('同一时刻只弹一个：第二个请求回 busy，第一个结束后又能弹', async () => {
    let release: (() => void) | undefined;
    const runner: PickRunner = () => new Promise((resolve) => (release = () => resolve({ code: 0, stdout: '/tmp/a\n', stderr: '' })));
    const picker = new FolderPicker(runner, 'darwin');
    const first = picker.pick('p');
    expect(await picker.pick('p')).toMatchObject({ ok: false, code: 'busy' });
    release!();
    expect(await first).toEqual({ ok: true, path: '/tmp/a' });
    const again = picker.pick('p');
    release!();
    expect(await again).toEqual({ ok: true, path: '/tmp/a' });
  });
  it('命令不存在就换下一个；都没有 = unsupported', async () => {
    const tried: string[] = [];
    const missingZenity: PickRunner = async (cmd) => {
      tried.push(cmd.command);
      return cmd.command === 'zenity' ? { code: null, stdout: '', stderr: 'ENOENT', missing: true } : { code: 0, stdout: '/home/me/app\n', stderr: '' };
    };
    expect(await new FolderPicker(missingZenity, 'linux').pick('p')).toEqual({ ok: true, path: '/home/me/app' });
    expect(tried).toEqual(['zenity', 'kdialog']);
    const none: PickRunner = async () => ({ code: null, stdout: '', stderr: '', missing: true });
    expect(await new FolderPicker(none, 'linux').pick('p')).toMatchObject({ ok: false, code: 'unsupported' });
  });
});

describe('选文件（agent 可执行文件）', () => {
  it('macOS choose file；Windows OpenFileDialog（程序过滤）；Linux zenity 不带 --directory、kdialog --getopenfilename', () => {
    const mac = pickCommands('darwin', '选 dsh', '/opt/homebrew/bin', 'file');
    expect(mac[0]!.args[3]).toBe('POSIX path of (choose file with prompt "选 dsh" default location (POSIX file "/opt/homebrew/bin"))');
    const win = pickCommands('win32', 'pick', undefined, 'file');
    expect(win[0]!.args.join(' ')).toContain('OpenFileDialog');
    expect(win[0]!.args.join(' ')).toContain('*.exe;*.cmd');
    const linux = pickCommands('linux', 'pick', '/usr/bin', 'file');
    expect(linux[0]!.args).not.toContain('--directory');
    expect(linux[1]!.args[0]).toBe('--getopenfilename');
  });

  it('选中的文件路径原样返回（只去换行）', async () => {
    const picker = new FolderPicker(async () => ({ code: 0, stdout: '/opt/homebrew/bin/dsh\n', stderr: '' }), 'darwin');
    expect(await picker.pick('pick', undefined, 'file')).toEqual({ ok: true, path: '/opt/homebrew/bin/dsh' });
  });
});


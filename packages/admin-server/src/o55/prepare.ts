import type { O55Preparation } from '@cpmo/protocol';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readlink, rename, rm, stat, statfs, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { packedName, resolveWeights, type O55WeightSource } from './weights';

const revision = '151327f1755f0f63c5dd5e3b7ad1245d160ae09f';

export function buildToolPath(envPath: string | undefined): string {
  return [join(homedir(), '.local/bin'), '/opt/homebrew/bin', envPath].filter(Boolean).join(':');
}

export async function ensureSymlink(target: string, linkPath: string): Promise<void> {
  try {
    const info = await lstat(linkPath);
    if (info.isSymbolicLink()) {
      const current = await readlink(linkPath);
      if (current === target) return;
      await rm(linkPath, { force: true });
    } else {
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await symlink(target, linkPath);
}

export async function clearStaleGitLocks(source: string): Promise<void> {
  const gitDir = join(source, '.git');
  for (const name of ['index.lock', 'HEAD.lock', 'shallow.lock', 'FETCH_HEAD.lock', 'config.lock']) {
    await rm(join(gitDir, name), { force: true });
  }
}

// Build tools spawn their own children (Ninja, clang). Cancel the whole private process group.
function run(cwd: string, signal: AbortSignal, command: string, ...args: string[]): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: buildToolPath(process.env.PATH), GIT_TERMINAL_PROMPT: '0' },
    });
    let tail = '';
    const capture = (data: Buffer) => { tail = (tail + data.toString()).slice(-800); };
    child.stderr.on('data', capture);
    child.stdout.on('data', capture);
    const cancel = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ }
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    child.once('error', error => {
      signal.removeEventListener('abort', cancel);
      reject(error);
    });
    child.once('close', code => {
      signal.removeEventListener('abort', cancel);
      if (code === 0) resolve();
      else reject(new Error(command + ' (' + code + '): ' + tail.replace(/https?:\/\/\S+/g, '[URL]')));
    });
  });
}

async function build(root: string, steps: number, signal: AbortSignal) {
  const source = join(root, 'engine');
  const bin = join(root, 'venv/bin');
  const python = join(bin, 'python');
  const cmake = join(bin, 'cmake');
  const binary = join(root, 'build/bin/llama-omni-server');
  const marker = join(root, 'ready');
  if (!existsSync(marker) || !existsSync(binary)) {
    await mkdir(source, { recursive: true });
    await clearStaleGitLocks(source);
    const git = (...args: string[]) => run(source, signal, 'git', ...args);
    await run(root, signal, 'xcode-select', '-p');
    await git('init', '-q');
    const upstream = 'https://github.com/OpenBMB/llama.cpp-omni.git';
    await git('fetch', '--depth=1', upstream, revision);
    await git('checkout', '-q', '--detach', '--force', revision);
    if (steps === 10) {
      const path = join(source, 'tools/omni/token2wav/t2w-config.h');
      const original = await readFile(path, 'utf8');
      await writeFile(path, original.replace('config.n_timesteps = 5;', 'config.n_timesteps = version == T2WVersion::O5 ? 10 : 5;'));
    }
    if (!existsSync(python)) await run(root, signal, 'uv', 'venv', '--python', '3.12', 'venv');
    await run(root, signal, 'uv', 'pip', 'install', '--python', python, 'cmake', 'ninja', 'numpy', 'pyyaml', 'tqdm', 'requests', 'sentencepiece', 'xxhash');
    await run(root, signal, cmake, '-S', source, '-B', 'build', '-G', 'Ninja', '-DCMAKE_MAKE_PROGRAM=' + join(bin, 'ninja'),
      '-DCMAKE_BUILD_TYPE=Release', '-DLLAMA_BUILD_UI=OFF', '-DLLAMA_BUILD_TESTS=OFF', '-DLLAMA_OPENSSL=OFF', '-DGGML_METAL=ON');
    await run(root, signal, cmake, '--build', 'build', '--target', 'llama-omni-server', '-j', '8');
    await writeFile(marker, revision);
  }
  return { source, binary, python };
}

export async function prepare(weights: O55WeightSource, signal: AbortSignal, stage: (step: O55Preparation) => void) {
  stage('checking');
  const { models, input, steps, packed } = await resolveWeights(weights, signal);
  signal.throwIfAborted();
  const root = join(homedir(), 'Library/Caches/cpm-harness/o55', revision + '-' + steps);
  await mkdir(root, { recursive: true });
  stage('building');
  const { source, binary, python } = await build(root, steps, signal);
  const stats = await stat(input);
  const id = createHash('sha256').update([input, stats.size, stats.mtimeMs].join(':')).digest('hex').slice(0, 16);
  const dir = join(root, 'models-' + id);
  await mkdir(dir, { recursive: true });
  const model = join(dir, packedName);
  if (packed) {
    await ensureSymlink(input, model);
  } else if (!existsSync(model)) {
    stage('packing');
    const disk = await statfs(dir);
    if (disk.bavail * disk.bsize < stats.size * 1.1) throw new Error('Not enough space for LES: ' + dir);
    const temp = join(dir, 'partial.gguf');
    const convert = join(source, 'tools/moe/convert_les_gguf.py');
    try {
      await rm(temp, { force: true });
      await run(dir, signal, python, convert, 'pack', '--model', input, '--out', temp, '--thinking', 'keep');
      stage('verifying');
      await run(dir, signal, python, convert, 'verify', '--model', input, '--packed', temp);
      await rename(temp, model);
    } finally {
      await rm(temp, { force: true });
    }
  }
  for (const subdir of ['audio', 'vision', 'tts', 'token2wav-gguf']) {
    await ensureSymlink(join(models, subdir), join(dir, subdir));
  }
  const reference = await readFile(join(source, 'tools/omni/assets/default_ref_audio/default_ref_audio.wav'), 'base64');
  return { source, binary, model, reference, root };
}

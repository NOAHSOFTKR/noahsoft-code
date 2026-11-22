import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const maxOutput = 512 * 1024;
const maxPaths = 500;
const maxBytes = 32 * 1024 * 1024;

function git(cwd: string, args: string[], isolated = false) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  // Read the repository at cwd even when a parent shell uses a redirected index.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']) {
    delete (env as NodeJS.ProcessEnv)[name];
  }
  if (isolated) {
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(cwd, 'empty-config'),
      GIT_CEILING_DIRECTORIES: path.dirname(cwd),
    });
    delete (env as NodeJS.ProcessEnv).GIT_EXTERNAL_DIFF;
    delete (env as NodeJS.ProcessEnv).GIT_DIFF_OPTS;
  }
  return exec('git', [
    '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=true', ...args,
  ], { cwd, env, timeout: 5000, maxBuffer: maxOutput, windowsHide: true });
}

async function filterOverrides(cwd: string): Promise<string[]> {
  let keys: string;
  try {
    const result = await git(cwd, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$']);
    keys = result.stdout;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return []; // no matching keys
    throw error;
  }
  const options: string[] = [];
  for (const key of new Set(keys.split('\0').filter(Boolean))) {
    if (/[=\x00-\x1f\x7f]/.test(key)) throw new Error('Unsupported Git filter name');
    options.push('-c', key + (key.endsWith('.required') ? '=false' : '='));
  }
  return options;
}

function normalized(p: string) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

type FileState = { mode: number; kind: 'file' | 'link' | 'directory'; bytes: Buffer };
export type TurnFiles = Map<string, FileState>;

async function readWorktreeFile(root: string, name: string, available: number): Promise<FileState | undefined> {
  const target = path.resolve(root, name);
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Git returned a path outside the working directory');
  }
  try {
    const parent = path.dirname(target);
    if (normalized(await fs.realpath(parent)) !== normalized(parent)) {
      throw new Error('Git path is inside a symbolic link');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let info;
  try { info = await fs.lstat(target); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (info.isSymbolicLink()) {
    const bytes = await fs.readlink(target, { encoding: 'buffer' });
    if (bytes.length > available) throw new Error('Worktree snapshot exceeds scope');
    return { mode: info.mode, kind: 'link', bytes };
  }
  if (info.isDirectory()) return { mode: info.mode, kind: 'directory', bytes: Buffer.alloc(0) };
  if (!info.isFile() || info.size > available) throw new Error('Worktree fingerprint exceeds scope');
  const file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.size !== info.size || opened.ino !== info.ino || opened.dev !== info.dev) {
      throw new Error('Worktree changed while reading');
    }
    const buffer = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('Worktree file was shortened while reading');
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
      throw new Error('Worktree file changed while reading');
    }
    return { mode: info.mode, kind: 'file', bytes: buffer };
  } finally {
    await file.close();
  }
}

async function fingerprint(root: string, name: string, available: number): Promise<[string, number]> {
  const file = await readWorktreeFile(root, name, available);
  if (!file) return ['missing', 0];
  return [`${file.kind}:${file.mode}:${createHash('sha256').update(file.bytes).digest('hex')}`, file.bytes.length];
}

/** Snapshot modified Git paths relative to cwd. Undefined means comparison is unavailable. */
export async function worktreeSnapshot(cwd: string): Promise<Map<string, string> | undefined> {
  try {
    const root = await fs.realpath(cwd);
    const options = await filterOverrides(root);
    const [status, staged] = await Promise.all([
      git(root, [...options, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all', '--', '.']),
      git(root, [...options, 'diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv', '--relative', '--ignore-submodules=all', '--', '.']),
    ]);
    // porcelain v1 reports repository-root-relative names even when cwd is nested.
    const { stdout: prefix } = await git(root, ['rev-parse', '--show-prefix']);
    const base = prefix.replace(/\r?\n$/, '');
    const index = new Map<string, string>();
    const raw = staged.stdout.split('\0');
    for (let i = 0; i + 1 < raw.length && raw[i]; i += 2) index.set(raw[i + 1], raw[i]);

    const entries = status.stdout.split('\0').filter(Boolean);
    if (entries.length > maxPaths) return undefined;
    const result = new Map<string, string>();
    let available = maxBytes;
    for (const entry of entries) {
      const filename = entry.slice(3);
      if (!filename.startsWith(base) || filename.includes('\uFFFD')) return undefined;
      const name = filename.slice(base.length);
      const [disk, bytes] = await fingerprint(root, name, available);
      available -= bytes;
      result.set(name, JSON.stringify([entry.slice(0, 2), index.get(name), disk]));
    }
    return result;
  } catch {
    return undefined;
  }
}

export async function worktreeDiff(cwd: string): Promise<string> {
  const args = ['--no-ext-diff', '--no-textconv', '--no-color', '--relative', '--ignore-submodules=all', '--', '.'];
  try {
    const options = await filterOverrides(cwd);
    const [staged, unstaged, untracked] = await Promise.all([
      git(cwd, [...options, 'diff', '--cached', ...args]),
      git(cwd, [...options, 'diff', ...args]),
      git(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.']),
    ]);
    return [
      staged.stdout && `스테이징된 변경\n${staged.stdout.trimEnd()}`,
      unstaged.stdout && `스테이징되지 않은 변경\n${unstaged.stdout.trimEnd()}`,
      untracked.stdout && `미추적 파일 (내용 제외)\n${untracked.stdout.trimEnd()}`,
    ].filter(Boolean).join('\n\n') || '현재 Git 변경이 없어요.';
  } catch {
    return 'Git diff를 읽을 수 없어요. Git 작업 폴더인지 확인해 주세요. 출력이 크면 Git에서 직접 확인할 수 있어요.';
  }
}

/** Record actual working bytes independently of Git index/HEAD changes during a turn. */
export async function captureTurnFiles(cwd: string): Promise<TurnFiles | undefined> {
  try {
    const root = await fs.realpath(cwd);
    const { stdout } = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']);
    const names = new Set(stdout.split('\0').filter(Boolean).map(name => name.replace(/\/$/, '')));
    if (names.size > maxPaths) return undefined;
    const files: TurnFiles = new Map();
    let remaining = maxBytes;
    for (const name of names) {
      if (name.includes('\uFFFD')) return undefined;
      const file = await readWorktreeFile(root, name, remaining);
      if (!file) continue;
      remaining -= file.bytes.length;
      files.set(name, file);
    }
    return files;
  } catch {
    return undefined;
  }
}

function sameFile(a: FileState | undefined, b: FileState | undefined) {
  return a?.mode === b?.mode && a?.kind === b?.kind && !!a && !!b && a.bytes.equals(b.bytes);
}

function isText(file: FileState | undefined) {
  if (!file) return true;
  return file.kind !== 'directory' && !file.bytes.includes(0) && !file.bytes.toString('utf8').includes('\uFFFD');
}

async function renderFilePatch(directory: string, filename: string, before?: FileState, after?: FileState) {
  await Promise.all([
    fs.writeFile(path.join(directory, 'before'), before?.bytes ?? ''),
    fs.writeFile(path.join(directory, 'after'), after?.bytes ?? ''),
  ]);
  let diff = '';
  try {
    ({ stdout: diff } = await git(directory, [
      '-c', 'diff.algorithm=myers', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color',
      '--', 'before', 'after',
    ], true));
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    if (failure.code !== 1 || typeof failure.stdout !== 'string') throw error;
    diff = failure.stdout;
  }
  const header = [
    `--- ${before ? JSON.stringify('a/' + filename) : '/dev/null'}`,
    `+++ ${after ? JSON.stringify('b/' + filename) : '/dev/null'}`,
  ].join('\n');
  const hunkStart = diff.indexOf('\n@@ ');
  if (hunkStart === -1) return header + '\n(내용 차이 없음, 파일 유형 또는 권한 변경)\n';
  return header + diff.slice(hunkStart);
}

/** Render a bounded local patch using isolated temporary files. */
export async function compareTurnFiles(before: TurnFiles, after: TurnFiles): Promise<{ paths: string[]; patch: string; limited: boolean }> {
  const paths = [...new Set([...before.keys(), ...after.keys()])]
    .filter(filename => !sameFile(before.get(filename), after.get(filename))).sort();
  if (!paths.length) return { paths, patch: '', limited: false };
  let directory: string | undefined;
  const patches: string[] = [];
  let remaining = 120 * 1024;
  const deadline = Date.now() + 5000;
  let limited = false;
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cvp-turn-patch-'));
    for (const filename of paths) {
      if (patches.length >= 40 || Date.now() >= deadline) { limited = true; break; }
      const oldFile = before.get(filename);
      const newFile = after.get(filename);
      let patch: string;
      if (!isText(oldFile) || !isText(newFile) || (oldFile?.bytes.length ?? 0) + (newFile?.bytes.length ?? 0) > maxOutput) {
        limited = true;
        patch = `${JSON.stringify(filename)} · 바이너리, 디렉터리 또는 큰 파일의 패치는 생략했어요.\n`;
      } else {
        try {
          patch = await renderFilePatch(directory, filename, oldFile, newFile);
        } catch {
          limited = true;
          patch = `${JSON.stringify(filename)} · 패치를 만들 수 없어요.\n`;
        }
      }
      remaining -= Buffer.byteLength(patch);
      if (remaining < 0) { limited = true; break; }
      patches.push(patch);
    }
  } catch {
    limited = true;
  } finally {
    if (directory) {
      // Only two known files are created under this newly allocated directory.
      await Promise.allSettled(['before', 'after'].map(name => fs.unlink(path.join(directory!, name))));
      await fs.rmdir(directory).catch(() => undefined);
    }
  }
  return { paths, patch: patches.join('\n'), limited };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 셸 명령의 정적 분류.
 * - safe      : 구조를 끝까지 읽었고, 파괴적 동작이나 작업 폴더 밖 변경이 보이지 않음
 * - review    : 안전을 확인할 수 없음(읽을 수 없는 구문, 인라인 코드, 폴더 밖 경로, 민감 파일)
 * - dangerous : 되돌리기 어려운 동작으로 확인됨
 * 판단할 수 없으면 safe가 아니라 review로 분류한다. 자동 승인은 safe에만 적용된다.
 * 이 분류는 실행 격리가 아니다. 승인된 프로그램이 내부에서 하는 일은 막지 못한다.
 */
export type ShellRisk = 'safe' | 'review' | 'dangerous';
/** 분석 중 확인한 실제 실행 프로그램과 정적 인자. dynamic 인자는 null. wrapper는 뒤 프로그램을 실행하는 래퍼·셸 실행기. */
export interface ShellInvocation { name: string; args: (string | null)[]; wrapper: boolean }
/** writes: 출력 리디렉션 대상(정적으로 알 수 없으면 null). /dev/null 같은 무해한 대상은 제외 */
export interface ShellVerdict { risk: ShellRisk; reasons: string[]; invocations?: ShellInvocation[]; writes?: (string | null)[] }
export interface ShellContext { cwd: string; allows: (target: string) => boolean; protectedDirs?: string[] }
type Dialect = 'sh' | 'ps';

interface Word { text: string; dynamic: boolean; quoted: boolean }
interface Command { words: Word[]; redirects: Word[]; piped: boolean }

const RANK: Record<ShellRisk, number> = { safe: 0, review: 1, dangerous: 2 };

class Verdict {
  risk: ShellRisk = 'safe';
  private seen = new Set<string>();
  readonly invocations: ShellInvocation[] = [];
  readonly writes: (string | null)[] = [];
  add(risk: ShellRisk, reason: string) {
    if (RANK[risk] > RANK[this.risk]) this.risk = risk;
    this.seen.add(reason);
  }
  get reasons() { return [...this.seen].slice(0, 5); }
}

const SH_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in', 'select', 'function', 'time', '!', '{', '}', '[[', ']]']);
const PS_KEYWORDS = new Set(['if', 'else', 'elseif', 'foreach', 'for', 'while', 'do', 'until', 'switch', 'try', 'catch', 'finally', 'function', 'filter', 'return', 'param', 'begin', 'process', 'end', 'in']);
const PRIVILEGE = new Set(['sudo', 'su', 'doas', 'pkexec', 'runas', 'gsudo']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash']);
const POWERSHELLS = new Set(['powershell', 'pwsh']);
/** Flags that carry inline source for each interpreter. */
const INLINE_CODE: Record<string, RegExp> = {
  python: /^-[a-zA-Z]*c$/, python3: /^-[a-zA-Z]*c$/, py: /^-[a-zA-Z]*c$/,
  node: /^(-e|-p|-pe|--eval|--print)$/, nodejs: /^(-e|-p|--eval|--print)$/, bun: /^(-e|--eval)$/, deno: /^eval$/,
  perl: /^-[a-zA-Z]*[eE]$/, ruby: /^-[a-zA-Z]*e$/, php: /^-r$/, lua: /^-e$/, osascript: /^-e$/, tclsh: /^-c$/,
};
const INTERPRETERS = new Set([...SHELLS, ...POWERSHELLS, ...Object.keys(INLINE_CODE), 'cmd', 'iex', 'invoke-expression', 'source', '.', 'eval']);
const DOWNLOADERS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'fetch', 'aria2c', 'nc', 'ncat', 'start-bitstransfer', 'certutil', 'bitsadmin']);
const DESTRUCTIVE = new Set(['mkfs', 'fdisk', 'parted', 'diskpart', 'format', 'dd', 'shred', 'wipefs', 'shutdown', 'reboot', 'halt', 'poweroff',
  'stop-computer', 'restart-computer', 'format-volume', 'clear-disk', 'remove-partition', 'initialize-disk', 'bcdedit', 'vssadmin', 'cipher']);
const REMOVERS = new Set(['rm', 'unlink', 'rmdir', 'del', 'erase', 'rd', 'ri', 'remove-item']);
const MUTATORS = new Set(['mv', 'cp', 'mkdir', 'touch', 'ln', 'tee', 'install', 'rsync', 'scp', 'sed', 'truncate', 'tar', 'unzip', 'chmod', 'chown', 'chgrp', 'patch',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'move-item', 'mi', 'move', 'copy-item', 'cpi', 'copy', 'xcopy', 'robocopy', 'rename-item', 'rni', 'ren',
  'clear-content', 'clc', 'expand-archive', 'compress-archive', 'set-acl', 'icacls', 'takeown', 'attrib', 'mklink']);
const CHANGE_DIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl']);
const PROCESS_KILLERS = new Set(['kill', 'pkill', 'killall', 'taskkill', 'stop-process', 'spps']);
const PUBLISHERS: Record<string, string[]> = { npm: ['publish', 'unpublish'], yarn: ['publish'], pnpm: ['publish'], bun: ['publish'], cargo: ['publish', 'yank'], gem: ['push', 'yank'], twine: ['upload'] };
/** Wrappers that run the command that follows; value = options that take an argument. */
const WRAPPERS: Record<string, string[]> = {
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], command: [], builtin: [], exec: ['-a'], nohup: [], nice: ['-n', '--adjustment'], time: [], timeout: ['-s', '--signal', '-k', '--kill-after'],
  stdbuf: ['-i', '-o', '-e'], setsid: [], ionice: ['-c', '-n', '-p'], winpty: [], busybox: [], xargs: ['-I', '-n', '-P', '-d', '-E', '-L', '-s', '-a'], 'start-process': [], start: [],
};
const HARMLESS_TARGETS = /^(\/dev\/(null|stdout|stderr|tty|fd\/\d+)|nul|\$null|&\d+|-)$/i;
const RAW_DEVICE = /^(\/dev\/(sd|hd|nvme|vd|xvd|disk|rdisk|mmcblk|mapper\/)|\\\\\.\\(physicaldrive|[a-z]:))/i;
const SENSITIVE_NAME = /^(\.env(\..*)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.pgpass|credentials(\.json)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|pfx|p12|keystore|jks)|secrets?\.(json|ya?ml|toml))$/i;
const HOME_VARIABLE = /\$\{?(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP|env:[a-z_]+)\b|%[A-Za-z_]+%/i;

/** 파일 이름만으로 자격 증명·비밀 값을 담을 가능성이 높은 경로인지 판단한다. */
export function isSensitivePath(target: string): boolean {
  const base = target.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  return SENSITIVE_NAME.test(base) && !/\.(example|sample|template|dist)$/i.test(base);
}

function nameOf(word: Word, dialect: Dialect): string {
  const base = word.text.replace(/^\\/, '').split(/[\\/]/).pop() ?? '';
  const name = base.replace(/\.(exe|cmd|bat|com|ps1)$/i, '');
  return dialect === 'ps' || process.platform === 'win32' ? name.toLowerCase() : name;
}

/** Splits a command line into simple commands. Nested command text is analyzed recursively into the same verdict. */
function parse(source: string, dialect: Dialect, verdict: Verdict, ctx: ShellContext, depth: number): Command[] {
  const commands: Command[] = [];
  let current: Command = { words: [], redirects: [], piped: false };
  let word: Word | undefined;
  let redirect = false;
  let i = 0;
  const escape = dialect === 'sh' ? '\\' : '`';
  const touch = () => (word ??= { text: '', dynamic: false, quoted: false });
  const endWord = () => {
    if (!word) return;
    if (redirect) current.redirects.push(word); else current.words.push(word);
    redirect = false; word = undefined;
  };
  const endCommand = (piped = false) => {
    endWord();
    if (current.words.length || current.redirects.length) commands.push(current);
    current = { words: [], redirects: [], piped };
  };
  // Returns the index after the matching close, analyzing the enclosed command text.
  const nested = (open: number, opener: string, closer: string): number => {
    let level = 1, j = open, quote = '';
    for (; j < source.length; j++) {
      const c = source[j];
      if (quote) { if (c === escape && quote === '"') j++; else if (c === quote) quote = ''; continue; }
      if (c === escape) { j++; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === opener) level++;
      else if (c === closer && --level === 0) break;
    }
    if (level !== 0) { verdict.add('review', '닫히지 않은 괄호가 있어 명령을 끝까지 읽을 수 없음'); return source.length; }
    analyzeInto(source.slice(open, j), dialect, verdict, ctx, depth + 1);
    return j + 1;
  };
  const expansion = (): boolean => {
    // Called with source[i] === '$'. Consumes one expansion and marks the word dynamic.
    const next = source[i + 1];
    if (next === '(') { touch().dynamic = true; i = nested(i + 2, '(', ')'); return true; }
    if (next === '{') {
      const close = source.indexOf('}', i);
      if (close < 0) { verdict.add('review', '닫히지 않은 변수 확장'); i = source.length; return true; }
      const w = touch(); w.dynamic = true; w.text += source.slice(i, close + 1); i = close + 1; return true;
    }
    const match = /^\$(?:env:)?[A-Za-z_?@*#!$0-9][A-Za-z0-9_:]*/.exec(source.slice(i));
    if (!match) return false;
    const w = touch(); w.dynamic = true; w.text += match[0]; i += match[0].length;
    return true;
  };

  while (i < source.length) {
    const c = source[i];
    if (c === escape) {
      if (source[i + 1] === '\n') { i += 2; continue; }
      if (source[i + 1] === '\r' && source[i + 2] === '\n') { i += 3; continue; }
      touch().text += source[i + 1] ?? ''; i += 2; continue;
    }
    if (c === "'") {
      const w = touch(); w.quoted = true;
      for (i++; ; i++) {
        if (i >= source.length) { verdict.add('review', '닫히지 않은 따옴표가 있어 명령을 끝까지 읽을 수 없음'); break; }
        if (source[i] === "'") { if (dialect === 'ps' && source[i + 1] === "'") { w.text += "'"; i++; continue; } i++; break; }
        w.text += source[i];
      }
      continue;
    }
    if (c === '"') {
      touch().quoted = true;
      for (i++; ; ) {
        if (i >= source.length) { verdict.add('review', '닫히지 않은 따옴표가 있어 명령을 끝까지 읽을 수 없음'); break; }
        const d = source[i];
        if (d === '"') { i++; break; }
        if (d === escape) { touch().text += source[i + 1] ?? ''; i += 2; continue; }
        if (d === '$' && expansion()) continue;
        if (d === '`' && dialect === 'sh') { touch().dynamic = true; const close = source.indexOf('`', i + 1); if (close < 0) { verdict.add('review', '닫히지 않은 명령 치환'); i = source.length; break; } analyzeInto(source.slice(i + 1, close), dialect, verdict, ctx, depth + 1); i = close + 1; continue; }
        touch().text += d; i++;
      }
      continue;
    }
    if (c === '$') {
      if (dialect === 'sh' && source[i + 1] === "'") { touch().dynamic = true; i++; continue; }
      if (expansion()) continue;
      touch().text += c; i++; continue;
    }
    if (c === '`' && dialect === 'sh') {
      touch().dynamic = true;
      const close = source.indexOf('`', i + 1);
      if (close < 0) { verdict.add('review', '닫히지 않은 명령 치환'); break; }
      analyzeInto(source.slice(i + 1, close), dialect, verdict, ctx, depth + 1); i = close + 1; continue;
    }
    if ((c === '<' || c === '>') && source[i + 1] === '(' && dialect === 'sh') { touch().dynamic = true; i = nested(i + 2, '(', ')'); continue; }
    if (c === '@' && source[i + 1] === '(' && dialect === 'ps') { touch().dynamic = true; i = nested(i + 2, '(', ')'); continue; }
    if (c === '#' && !word) { const end = source.indexOf('\n', i); i = end < 0 ? source.length : end; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '\n' || c === ';') { endCommand(); i++; continue; }
    if (c === '|') { if (source[i + 1] === '|') { endCommand(); i += 2; } else { endCommand(true); i += source[i + 1] === '&' ? 2 : 1; } continue; }
    if (c === '&') {
      if (source[i + 1] === '&') { endCommand(); i += 2; continue; }
      if (source[i + 1] === '>') { endWord(); redirect = true; i += source[i + 2] === '>' ? 3 : 2; continue; }
      if (dialect === 'ps' && !word && !current.words.length) { current.words.push({ text: '&', dynamic: false, quoted: false }); i++; continue; } // call operator
      endCommand(); i++; continue;
    }
    // In sh, braces group commands only as standalone words at the start of a command; `{}` is an ordinary argument.
    const shellBrace = (c === '{' || c === '}') && dialect === 'sh' && !word && !current.words.length && /^(\s|;|$)/.test(source.slice(i + 1, i + 2));
    if (c === '(' || c === ')' || ((c === '{' || c === '}') && dialect === 'ps') || shellBrace) { endCommand(); i++; continue; }
    if (c === '>' || c === '<') {
      // A leading fd number (2>) belongs to the operator, not to the command.
      if (word && !word.quoted && /^[0-9*]+$/.test(word.text)) word = undefined;
      endWord();
      if (c === '<' && source[i + 1] === '<' && dialect === 'sh') {
        if (source[i + 2] === '<') { i += 3; continue; }
        verdict.add('review', 'heredoc 본문은 정적으로 구분할 수 없음'); i += 2; continue;
      }
      let j = i + 1;
      if (source[j] === '>' || source[j] === '|') j++;
      if (source[j] === '&') { j++; while (/[0-9-]/.test(source[j] ?? '')) j++; i = j; continue; }
      redirect = c === '>'; i = j;
      if (c === '<') { redirect = false; }
      continue;
    }
    touch().text += c; i++;
  }
  endCommand();
  return commands;
}

function resolveTarget(text: string, ctx: ShellContext): string {
  let value = text;
  if (/^~(?=$|[\\/])/.test(value)) value = os.homedir() + value.slice(1);
  // Git Bash drive paths: /c/Users -> C:\Users
  if (process.platform === 'win32' && /^\/[a-zA-Z](\/|$)/.test(value)) value = `${value[1]}:${value.slice(2) || '/'}`;
  return path.resolve(ctx.cwd, value);
}

function looksLikePath(text: string): boolean {
  if (!text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false;
  return /^(~|\.\.?)([\\/]|$)/.test(text) || /[\\/]/.test(text) || /^[a-zA-Z]:/.test(text);
}

/** How an argument relates to the allowed folders. */
function pathState(word: Word, ctx: ShellContext): 'inside' | 'outside' | 'unknown' | 'protected' {
  if (word.dynamic) return HOME_VARIABLE.test(word.text) || looksLikePath(word.text) ? 'unknown' : 'inside';
  const target = resolveTarget(word.text, ctx);
  if (ctx.protectedDirs?.some(dir => isWithin(target, dir))) return 'protected';
  return ctx.allows(target) ? 'inside' : 'outside';
}

function isWithin(target: string, dir: string): boolean {
  const norm = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const rel = path.relative(norm(path.resolve(dir)), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const isFlag = (word: Word, dialect: Dialect) => !word.quoted && (word.text.startsWith('-') || (dialect === 'ps' && /^\/[a-zA-Z?]{1,2}$/.test(word.text)));
const hasShortFlag = (args: Word[], letters: string) => args.some(arg => !arg.quoted && /^-[a-zA-Z]+$/.test(arg.text) && [...letters].some(letter => arg.text.includes(letter)));
const hasLongFlag = (args: Word[], ...flags: string[]) => args.some(arg => !arg.quoted && flags.some(flag => arg.text === flag || arg.text.startsWith(flag + '=')));
/** PowerShell accepts any unambiguous parameter prefix: -Recurse, -Rec, -r. */
const hasPsParameter = (args: Word[], name: string, min: number) => args.some(arg => {
  const match = /^-([a-zA-Z]+)(:|$)/.exec(arg.text);
  return !!match && match[1].length >= min && name.startsWith(match[1].toLowerCase());
});

function classifyGit(args: Word[], verdict: Verdict, ctx: ShellContext) {
  let i = 0;
  for (; i < args.length && args[i].text.startsWith('-'); i++) {
    const option = args[i].text;
    if (option === '-c' || option.startsWith('--config-env') || option.startsWith('--exec-path=')) { verdict.add('review', 'git -c 설정은 임의 명령을 실행할 수 있음'); i++; }
    else if (option === '-C' || option === '--git-dir' || option === '--work-tree' || option === '--namespace') {
      const target = args[++i];
      if (target && pathState(target, ctx) !== 'inside') verdict.add('review', 'git이 작업 폴더 밖 저장소를 대상으로 함');
    } else if (/^--(git-dir|work-tree)=/.test(option)) {
      if (pathState({ text: option.slice(option.indexOf('=') + 1), dynamic: args[i].dynamic, quoted: false }, ctx) !== 'inside') verdict.add('review', 'git이 작업 폴더 밖 저장소를 대상으로 함');
    }
  }
  const sub = args[i]?.text;
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (args[i].dynamic) { verdict.add('review', 'git 하위 명령을 정적으로 알 수 없음'); return; }
  const danger = (reason: string) => verdict.add('dangerous', reason);
  switch (sub) {
    case 'push':
      if (hasLongFlag(rest, '--force', '--force-with-lease', '--force-if-includes', '--mirror', '--delete', '--prune') || hasShortFlag(rest, 'fd') ||
          rest.some(arg => !arg.text.startsWith('-') && /^[+:]/.test(arg.text))) danger('원격 기록을 덮어쓰거나 삭제하는 git push');
      break;
    case 'reset': if (hasLongFlag(rest, '--hard', '--merge', '--keep')) danger('작업 내용을 버리는 git reset'); break;
    case 'clean': if (hasLongFlag(rest, '--force') || hasShortFlag(rest, 'f')) danger('추적되지 않은 파일을 삭제하는 git clean'); break;
    case 'checkout': case 'switch':
      if (hasLongFlag(rest, '--force', '--discard-changes') || hasShortFlag(rest, 'f')) danger('작업 내용을 버리는 git checkout'); break;
    case 'branch': if (hasShortFlag(rest, 'D') || (hasLongFlag(rest, '--delete') && hasLongFlag(rest, '--force'))) danger('병합되지 않은 브랜치 삭제'); break;
    case 'stash': if (['drop', 'clear'].includes(rest[0]?.text)) danger('stash 삭제'); break;
    case 'filter-branch': case 'filter-repo': danger('저장소 기록 재작성'); break;
    case 'update-ref': if (hasShortFlag(rest, 'd') || hasLongFlag(rest, '--delete')) danger('참조 삭제'); break;
    case 'reflog': if (['expire', 'delete'].includes(rest[0]?.text)) danger('reflog 삭제'); break;
    case 'gc': if (hasLongFlag(rest, '--prune', '--aggressive')) danger('복구용 객체 정리'); break;
    case 'config': if (hasLongFlag(rest, '--global', '--system') || rest.some(arg => /^(alias\.|core\.(sshcommand|pager|editor|fsmonitor|hookspath)|credential\.)/i.test(arg.text))) verdict.add('review', '명령 실행이나 전역 설정에 영향을 주는 git config'); break;
  }
}

function classify(command: Command, dialect: Dialect, verdict: Verdict, ctx: ShellContext, depth: number): string | undefined {
  for (const target of command.redirects) {
    if (HARMLESS_TARGETS.test(target.text)) continue;
    if (verdict.writes.length < 64) verdict.writes.push(target.dynamic ? null : target.text);
    if (RAW_DEVICE.test(target.text)) { verdict.add('dangerous', '디스크 장치에 직접 쓰기'); continue; }
    const state = pathState(target, ctx);
    if (target.dynamic || state === 'unknown') verdict.add('review', '출력 대상 경로를 정적으로 알 수 없음');
    else if (state === 'protected') verdict.add('dangerous', 'CVP 설정 폴더에 쓰기');
    else if (state === 'outside') verdict.add('review', `작업 폴더 밖에 쓰기: ${target.text}`);
    else if (isSensitivePath(target.text) || /(^|[\\/])\.git([\\/]|$)/.test(target.text)) verdict.add('review', `민감한 파일에 쓰기: ${target.text}`);
  }

  let words = command.words;
  const keywords = dialect === 'sh' ? SH_KEYWORDS : PS_KEYWORDS;
  // Leading keywords and VAR=value assignments do not name the program.
  while (words.length && !words[0].quoted && (keywords.has(dialect === 'ps' ? words[0].text.toLowerCase() : words[0].text) ||
      (dialect === 'sh' && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[0].text)))) words = words.slice(1);
  if (!words.length) return;
  const head = words[0];
  if (dialect === 'ps' && head.dynamic) {
    // `$x = <command>` runs the right-hand side; any other leading variable is an expression, not a program.
    return /^[-+*/]?=$/.test(words[1]?.text ?? '') ? classify({ ...command, words: words.slice(2), redirects: [] }, dialect, verdict, ctx, depth) : undefined;
  }
  if (head.dynamic) { verdict.add('review', '실행할 프로그램을 정적으로 알 수 없음'); return; }
  if (dialect === 'ps' && !head.quoted && head.text === '&') {
    if (!words[1] || words[1].dynamic) { verdict.add('review', '호출 연산자로 실행할 대상을 정적으로 알 수 없음'); return; }
    return classify({ ...command, words: words.slice(1), redirects: [] }, dialect, verdict, ctx, depth);
  }
  const name = nameOf(head, dialect);
  const args = words.slice(1);
  const lower = (word?: Word) => word?.text.toLowerCase() ?? '';
  const invocation: ShellInvocation = { name, args: args.map(arg => (arg.dynamic ? null : arg.text)), wrapper: false };
  if (verdict.invocations.length < 64) verdict.invocations.push(invocation);

  for (const arg of args) {
    if (arg.dynamic || !looksLikePath(arg.text) && !isSensitivePath(arg.text)) continue;
    if (isSensitivePath(arg.text)) verdict.add('review', `자격 증명이 들어 있을 수 있는 파일: ${arg.text}`);
    if (ctx.protectedDirs?.some(dir => isWithin(resolveTarget(arg.text, ctx), dir))) verdict.add('review', 'CVP 설정 폴더 접근');
  }

  if (PRIVILEGE.has(name)) { verdict.add('dangerous', `권한 상승(${name})`); return name; }
  if (Object.hasOwn(WRAPPERS, name)) {
    if (name === 'command' && hasShortFlag(args, 'vV')) return name;
    invocation.wrapper = true;
    const takesValue = WRAPPERS[name];
    let i = 0;
    for (; i < args.length; i++) {
      const text = args[i].text;
      if (takesValue.includes(text)) { i++; continue; }
      if (text.startsWith('-') || (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) || (name === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(text) && !args.slice(0, i).some(arg => /^\d/.test(arg.text)))) continue;
      break;
    }
    if (name === 'start' || name === 'start-process') verdict.add('review', `${name}는 분리된 프로그램을 실행함`);
    const inner = classify({ words: args.slice(i), redirects: [], piped: command.piped }, dialect, verdict, ctx, depth);
    if (name === 'xargs' && inner && (REMOVERS.has(inner) || MUTATORS.has(inner))) verdict.add('review', 'xargs가 입력으로 받은 경로를 변경함');
    return inner ?? name;
  }
  if (SHELLS.has(name) || POWERSHELLS.has(name) || name === 'cmd') {
    const ps = POWERSHELLS.has(name);
    let index = -1;
    let bare = false;
    if (name === 'cmd') index = args.findIndex(arg => /^\/[ck]$/i.test(arg.text));
    else if (ps) {
      if (args.some(arg => /^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i.test(arg.text))) { verdict.add('dangerous', '인코딩된 PowerShell 명령은 내용을 확인할 수 없음'); return name; }
      index = args.findIndex(arg => /^-(c|co|com|comm|comma|comman|command)$/i.test(arg.text));
      // A bare trailing string is also run as a command.
      if (index < 0 && args.length && !args.some(arg => /^-(f|fi|fil|file)$/i.test(arg.text)) && !args.at(-1)!.text.startsWith('-')) { index = args.length - 2; bare = true; }
    } else index = args.findIndex(arg => !arg.quoted && /^-[a-zA-Z]*c$/.test(arg.text));
    if ((index >= 0 || bare) && args[index + 1]) {
      invocation.wrapper = true;
      const script = args.slice(index + 1);
      if (script.some(part => part.dynamic)) verdict.add('review', `${name}에 전달하는 스크립트를 정적으로 알 수 없음`);
      if (depth > 6) verdict.add('review', '명령 중첩이 너무 깊음');
      else analyzeInto(script.map(part => part.text).join(' '), ps ? 'ps' : 'sh', verdict, ctx, depth + 1);
      if (name === 'cmd') verdict.add('review', 'cmd /c 스크립트는 다른 문법으로 해석됨');
    } else if (command.piped) verdict.add('review', `${name}가 표준 입력으로 받은 스크립트를 실행함`);
    return name;
  }
  if (Object.hasOwn(INLINE_CODE, name) && args.some(arg => !arg.quoted && INLINE_CODE[name].test(arg.text))) { verdict.add('review', `${name} 인라인 코드는 정적으로 검사할 수 없음`); return name; }
  if (Object.hasOwn(INLINE_CODE, name) && command.piped && !args.some(arg => !arg.text.startsWith('-'))) { verdict.add('review', `${name}가 표준 입력으로 받은 코드를 실행함`); return name; }
  if (['eval', 'source', '.', 'iex', 'invoke-expression', 'invoke-command', 'icm'].includes(name)) { verdict.add('review', `${name}는 문자열이나 다른 파일을 명령으로 실행함`); return name; }
  if (name === 'git') { classifyGit(args, verdict, ctx); return name; }

  if (REMOVERS.has(name)) {
    const windowsStyle = args.some(arg => /^\/[sq]$/i.test(arg.text));
    const forced = name === 'remove-item' || name === 'ri' || dialect === 'ps'
      ? hasPsParameter(args, 'recurse', 1) || hasPsParameter(args, 'force', 2) || hasShortFlag(args, 'rRf') || windowsStyle
      : hasShortFlag(args, 'rRf') || hasLongFlag(args, '--recursive', '--force', '--no-preserve-root') || windowsStyle;
    if (forced) { verdict.add('dangerous', '하위 폴더까지 또는 확인 없이 삭제'); return name; }
    for (const arg of args.filter(arg => !isFlag(arg, dialect))) {
      const state = pathState(arg, ctx);
      if (state === 'outside' || state === 'protected') verdict.add('dangerous', `작업 폴더 밖 삭제: ${arg.text}`);
      else if (state === 'unknown' || arg.dynamic) verdict.add('review', '삭제 대상을 정적으로 알 수 없음');
      else if (/(^|[\\/])\.git([\\/]|$)/.test(arg.text)) verdict.add('dangerous', '.git 삭제');
    }
    return name;
  }
  if (DESTRUCTIVE.has(name) || /^mkfs\./.test(name)) {
    if (name === 'dd' && !args.some(arg => /^(if|of)=/.test(arg.text))) return name;
    if (name === 'format' && dialect === 'ps' && !args.length) return name;
    if (name === 'cipher' && !args.some(arg => /^\/w/i.test(arg.text))) return name;
    verdict.add('dangerous', `시스템·디스크에 영향을 주는 명령(${name})`); return name;
  }
  if (Object.hasOwn(PUBLISHERS, name) && PUBLISHERS[name].includes(args.find(arg => !arg.text.startsWith('-'))?.text ?? '')) { verdict.add('dangerous', `외부 레지스트리에 게시(${name})`); return name; }
  if (name === 'find') {
    if (args.some(arg => arg.text === '-delete')) verdict.add('dangerous', 'find -delete');
    const exec = args.findIndex(arg => /^-(exec|execdir|ok|okdir)$/.test(arg.text));
    if (exec >= 0) {
      const inner = classify({ words: args.slice(exec + 1).filter(arg => arg.text !== '{}' && arg.text !== '+'), redirects: [], piped: false }, dialect, verdict, ctx, depth);
      if (inner && REMOVERS.has(inner)) verdict.add('dangerous', 'find 결과를 삭제');
      else if (inner && MUTATORS.has(inner)) verdict.add('review', 'find 결과를 변경');
    }
    return name;
  }
  if (name === 'reg' && ['delete', 'add', 'import', 'restore', 'load'].includes(lower(args[0]))) { verdict.add(lower(args[0]) === 'delete' ? 'dangerous' : 'review', '레지스트리 변경'); return name; }
  if (PROCESS_KILLERS.has(name)) { verdict.add('review', '프로세스 종료'); return name; }
  if (['chmod', 'chown', 'chgrp'].includes(name) && (hasShortFlag(args, 'R') || hasLongFlag(args, '--recursive'))) verdict.add('dangerous', `재귀 권한 변경(${name})`);
  if (CHANGE_DIR.has(name)) {
    const target = args.find(arg => !isFlag(arg, dialect));
    if (target && (target.dynamic || pathState(target, ctx) !== 'inside')) verdict.add('review', '작업 폴더 밖으로 이동한 뒤의 경로는 확인할 수 없음');
    return name;
  }

  const mutator = MUTATORS.has(name) && !(name === 'sed' && !hasShortFlag(args, 'i') && !hasLongFlag(args, '--in-place')) &&
    !(name === 'tar' && !args.some(arg => /^-?[a-zA-Z]*[xc]/.test(arg.text) || hasLongFlag([arg], '--extract', '--create')));
  for (const arg of args) {
    if (isFlag(arg, dialect)) {
      // --output=/abs/path style values still name a path.
      const value = /^--?[A-Za-z-]+=(.+)$/.exec(arg.text)?.[1];
      if (!value || !looksLikePath(value)) continue;
      const state = pathState({ ...arg, text: value }, ctx);
      if (state === 'protected' || (state === 'outside' && (mutator || fs.existsSync(resolveTarget(value, ctx))))) verdict.add('review', `작업 폴더 밖 경로: ${value}`);
      continue;
    }
    if (arg.dynamic) { if (mutator && pathState(arg, ctx) === 'unknown') verdict.add('review', '변경 대상 경로를 정적으로 알 수 없음'); else if (HOME_VARIABLE.test(arg.text) && /[\\/]/.test(arg.text)) verdict.add('review', '홈·임시 폴더 아래 경로 참조'); continue; }
    if (!looksLikePath(arg.text)) continue;
    const state = pathState(arg, ctx);
    if (state === 'protected') verdict.add(mutator ? 'dangerous' : 'review', 'CVP 설정 폴더 접근');
    // Flags such as /s resolve to a nonexistent path; only real outside paths matter to readers.
    else if (state === 'outside' && (mutator || fs.existsSync(resolveTarget(arg.text, ctx)))) verdict.add('review', `작업 폴더 밖 경로: ${arg.text}`);
    else if (mutator && /(^|[\\/])\.git[\\/]/.test(arg.text)) verdict.add('review', '.git 내부 변경');
  }
  return name;
}

function analyzeInto(source: string, dialect: Dialect, verdict: Verdict, ctx: ShellContext, depth: number) {
  if (depth > 8) { verdict.add('review', '명령 중첩이 너무 깊음'); return; }
  const commands = parse(source, dialect, verdict, ctx, depth);
  let downloaded = false;
  for (const command of commands) {
    if (!command.piped) downloaded = false;
    const name = classify(command, dialect, verdict, ctx, depth);
    if (!name) continue;
    if (downloaded && INTERPRETERS.has(name)) verdict.add('dangerous', '내려받은 내용을 곧바로 실행');
    if (DOWNLOADERS.has(name)) downloaded = true;
  }
  // bash -c "$(curl …)", iex (iwr …), source <(curl …): a download feeding an interpreter anywhere in one line.
  if (depth === 0 && new RegExp(`(^|[^\\w-])(${[...DOWNLOADERS].join('|')})(\\.exe)?\\s`, 'i').test(source) && commands.some(command => {
    const name = nameOf(command.words.find(word => word.text !== '&') ?? { text: '', dynamic: false, quoted: false }, dialect);
    return ['iex', 'invoke-expression', 'eval', 'source', '.'].includes(name) || (INTERPRETERS.has(name) && command.words.some(word => word.dynamic));
  })) verdict.add('dangerous', '내려받은 내용을 곧바로 실행');
}

export function analyzeShell(command: string, tool: 'Bash' | 'PowerShell', ctx: ShellContext): ShellVerdict {
  const verdict = new Verdict();
  if (command.length > 20000) verdict.add('review', '명령이 너무 길어 검사 범위를 넘음');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(command)) verdict.add('review', '보이지 않는 제어 문자가 포함됨');
  try {
    analyzeInto(command, tool === 'PowerShell' ? 'ps' : 'sh', verdict, ctx, 0);
  } catch {
    verdict.add('review', '명령을 분석하지 못함');
  }
  return { risk: verdict.risk, reasons: verdict.reasons, invocations: verdict.invocations, writes: verdict.writes };
}

#!/usr/bin/env node
import fs from 'node:fs';
import { runMcpCommand } from './mcp.js';
import { loadProfile, saveProfile, listProfiles, deleteProfile, type ExecutionProfile } from './profiles.js';
import { parseArgs } from 'node:util';
import chalk from 'chalk';
import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { AgentSession } from './agent.js';
import { checkApiKey, loginGcp, openAgentFederation, resolveAuthMode, resolveWifAuth, type AuthContext, type AuthMode } from './auth.js';
import {
  agentConfigDir,
  configPath,
  loadDotEnv,
  DOTENV_ALLOWED,
  loadFileConfig,
  resolveConfig,
  setConfigValue,
  unsetConfigValue,
  type ResolvedConfig,
} from './config.js';
import { BudgetExceededError, CostTracker, loadLedger } from './cost.js';
import { apiClient, checkKeyOnline, listModels, probeModel, retrieveModel } from './models.js';
import { newPermissionState, PathGuard } from './permissions.js';
import { ContextualPermissions } from './context-permissions.js';
import { SdkPermissionInterpreter } from './permission-interpreter.js';
import { ui } from './render.js';

const VERSION = '0.1.0';

const USAGE = `
${chalk.bold('CVP CLI')} ${VERSION} — Claude Agent SDK 기반 터미널 에이전트

${chalk.bold('사용법')}
  cvp                              대화형 모드
  cvp -p "프롬프트"                단일 프롬프트 실행 후 종료
  cvp models [--verify]            조회 가능한 모델 목록 (--verify: 실제 호출로 권한 검증)
  cvp verify [model-id]            API 키·조직·모델 접근 검증
  cvp auth login | refresh | status | verify [model-id]
  cvp sessions                     저장된 세션 목록
  cvp remote-control [--relay <url>] [--pair] [--grant view,control,approve[,admin]]
                                   원격 제어 호스트 실행(헤드리스, 터미널을 닫아도 세션 유지)
  cvp remote devices | revoke <id> | audit [verify]   원격 기기·감사 로그 관리
  cvp remote login [--relay <url>] | logout          Relay에 NS Account로 로그인(호스트 토큰 자동 갱신)
  cvp relay serve [--port N] [--host H] [--data dir] | relay dev-token <account>
  cvp profile save <name>           현재 실행 설정 저장 (같은 이름은 갱신)
  cvp profile list | show <name> | delete <name>
  cvp profile run <name>            저장 설정으로 실행 (명령행 옵션으로 덮어쓰기)
  cvp mcp add|list|remove|header-env 외부 MCP 서버 관리
  cvp config set <key> <value>     설정 저장 (effort, model, maxSessionCostUsd, permissionMode, sandbox, additionalDirectories, expectedOrgId, enterAction, ctrlEnterAction, shiftEnterAction, slashEnterSubmit, steerEnabled, interruptKey, keymap, turnDetails, promptHistory, subagentMaxTurns, subagentIdleSeconds, permissionClassifierModel)
  cvp config get [key] | unset <key> | path

${chalk.bold('옵션')}
  -m, --model <id>       사용할 모델 (CVP_MODEL / config 보다 우선)
      --auth <mode>     api-key | wif (CVP_AUTH_MODE / config authMode)
      --subagent-tools  spawn_agent/send_message/wait_agent 제공 (결과에 남은 세션 예산 표시)
      --effort <level>  추론 노력: low | medium | high | xhigh | max (CVP_EFFORT / config 보다 우선)
  -r, --resume <id>      세션 재개
  -c, --continue         이 디렉터리의 가장 최근 세션 이어가기
  -b, --budget <usd>     세션 예상 비용 한도 (CVP_MAX_SESSION_COST_USD 보다 우선)
      --permission-mode <m> 권한 모드: default | acceptEdits | plan | bypass | fullbypass | auto (CVP_PERMISSION_MODE)
      --supervised      fullbypass 실행 시 24시간 감독 중임을 명시적으로 확인
      --cwd <dir>        작업 디렉터리
      --remote           대화형 세션을 원격 제어에 연결(/remote start 와 같음, --relay <url>)
      --raw              Markdown 렌더링 없이 원문 스트리밍
      --json             (-p) 결과를 JSON 으로 출력
  -y, --yes              (models --verify) 확인 질문 생략
  -v, --version / -h, --help

서브에이전트: explorer(코드 탐색), reviewer(코드 검토) — 프롬프트에서 이름으로 요청

${chalk.bold('환경변수')}
  ANTHROPIC_API_KEY  CVP_MODEL  CVP_EFFORT  CVP_MAX_SESSION_COST_USD  CVP_PERMISSION_MODE  CVP_EXPECTED_ORG_ID  CVP_HOME  CVP_DEBUG
`;

function fail(msg: string, code = 1): never {
  process.stderr.write(ui.err(`✖ ${msg}\n`));
  process.exit(code);
}

function requireKey(): string {
  const key = process.env.ANTHROPIC_API_KEY;
  const c = checkApiKey(key);
  if (!c.ok) fail(c.message, 3);
  if (c.kind === 'unknown-format') process.stderr.write(ui.warn(`⚠ ${c.message}\n`));
  return key!.trim();
}

function requireModel(cfg: ResolvedConfig): string {
  if (!cfg.model) {
    fail(
      '사용할 모델이 설정되지 않았습니다. 모델 ID는 하드코딩하지 않습니다.\n' +
        '  1) cvp models 로 조회 가능한 모델 확인\n' +
        '  2) cvp verify <model-id> 로 실제 접근 권한 확인\n' +
        '  3) CVP_MODEL 환경변수, --model, 또는 cvp config set model <id> 로 지정',
      2,
    );
  }
  return cfg.model;
}

function requireAuth(mode: AuthMode, expectedOrgId?: string): AuthContext {
  if (mode === 'api-key') return { mode, apiKey: requireKey() };
  const auth = resolveWifAuth();
  if (expectedOrgId && expectedOrgId.toLowerCase() !== auth.organizationId.toLowerCase()) {
    fail('설정한 WIF 조직이 CVP 기대 조직과 다릅니다.', 4);
  }
  return auth;
}

function wifStatus(auth: Extract<AuthContext, { mode: 'wif' }>): string {
  return `WIF config | provider=${auth.identity.provider} | org=${auth.organizationId} | rule=${auth.federationRuleId} | workspace=${auth.workspaceId ?? '-'}`;
}

async function cmdModels(verify: boolean, yes: boolean, cfg: ResolvedConfig, mode: AuthMode): Promise<void> {
  const client = apiClient(requireAuth(mode, cfg.expectedOrgId));
  let models;
  try {
    models = await listModels(client);
  } catch (err) {
    if (mode === 'wif') fail('WIF 모델 목록 조회에 실패했습니다. JWT를 갱신하고 federation 설정을 확인하세요.', 3);
    const { classifyApiError } = await import('./errors.js');
    const e = classifyApiError(err);
    fail(`모델 목록 조회 실패 [${e.category}]: ${e.message}\n  → ${e.hint}`);
  }
  process.stdout.write(chalk.bold(`조회 가능한 모델 ${models.length}개 (GET /v1/models)\n`));
  process.stdout.write(ui.dim('  ※ 목록에 보인다고 호출 권한이 있는 것은 아닙니다. CVP 승인이 모든 모델 접근을 보장하지 않습니다.\n'));
  if (!verify) {
    for (const m of models) {
      process.stdout.write(`  ${m.id === cfg.model ? chalk.green('*') : ' '} ${m.id.padEnd(30)} ${ui.dim(m.displayName)}\n`);
    }
    process.stdout.write(ui.dim('\n  권한 검증: cvp models --verify  또는  cvp verify <model-id>\n'));
    return;
  }
  if (!yes && process.stdin.isTTY) {
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    const a = await rl.question(`${models.length}개 모델에 각각 실제 요청(최대 64 출력 토큰)을 보냅니다. 소량 과금됩니다. 계속할까요? [y/N] `);
    rl.close();
    if (a.trim().toLowerCase() !== 'y') return;
  }
  for (const m of models) {
    const r = await probeModel(client, m.id);
    const status = r.ok ? ui.ok('✔ 사용 가능') : ui.err(`✖ ${r.error!.category}${r.error!.status ? ` (${r.error!.status})` : ''}`);
    process.stdout.write(`  ${m.id.padEnd(30)} ${status}${r.ok || mode === 'wif' ? '' : ui.dim(`  ${r.error!.message.slice(0, 100)}`)}\n`);
  }
}

async function cmdVerify(modelArg: string | undefined, cfg: ResolvedConfig, mode: AuthMode, probe = true): Promise<void> {
  if (mode === 'wif') {
    const auth = resolveWifAuth();
    process.stdout.write(wifStatus(auth) + '\n');
    if (cfg.expectedOrgId && cfg.expectedOrgId.toLowerCase() !== auth.organizationId.toLowerCase()) {
      fail('설정한 WIF 조직이 CVP 기대 조직과 다릅니다.', 4);
    }
    const client = apiClient(auth);
    const online = await checkKeyOnline(client);
    if (!online.ok) {
      const guidance = auth.identity.provider === 'gcp'
        ? 'cvp auth login으로 다시 로그인하거나 GCP IAM 권한과 Anthropic federation 설정을 확인하세요.'
        : 'JWT를 갱신하고 federation 설정을 확인하세요.';
      fail(`WIF 인증 확인에 실패했습니다. ${guidance}`, 3);
    }
    if (online.organizationId && online.organizationId.toLowerCase() !== auth.organizationId.toLowerCase()) {
      fail('Claude API 응답의 조직이 설정한 WIF 조직과 다릅니다.', 4);
    }
    process.stdout.write(`WIF 인증 확인. 조회 가능 모델 ${online.modelCount}개\n`);
    const model = modelArg ?? cfg.model;
    if (probe && model) {
      const result = await probeModel(client, model);
      if (!result.ok) fail(`WIF 모델 호출 실패 [${result.error?.category}]`, 5);
      process.stdout.write(`${model} 호출 성공\n`);
    }
    return;
  }
  const key = process.env.ANTHROPIC_API_KEY;
  const c = checkApiKey(key);
  process.stdout.write(chalk.bold('1) API 키 형식\n'));
  process.stdout.write(`   ${c.ok ? ui.ok('✔') : ui.err('✖')} ${c.masked ?? ''} ${c.message}\n`);
  if (!c.ok) process.exit(3);
  const client = apiClient(key!.trim());

  process.stdout.write(chalk.bold('2) 키 유효성 / 조직 (GET /v1/models, 과금 없음)\n'));
  const online = await checkKeyOnline(client);
  if (!online.ok) {
    process.stdout.write(`   ${ui.err('✖')} [${online.error.category}] ${online.error.message}\n   → ${online.error.hint}\n`);
    process.exit(3);
  }
  process.stdout.write(`   ${ui.ok('✔')} 유효한 키. 조회 가능 모델 ${online.modelCount}개\n`);
  const org = online.organizationId;
  process.stdout.write(`   조직 ID: ${org ?? ui.warn('(응답 헤더에 없음)')}\n`);

  process.stdout.write(chalk.bold('3) CVP 조직 확인\n'));
  if (cfg.expectedOrgId) {
    if (org && org === cfg.expectedOrgId) process.stdout.write(`   ${ui.ok('✔')} 기대 조직 ID(CVP_EXPECTED_ORG_ID)와 일치\n`);
    else {
      process.stdout.write(`   ${ui.err('✖')} 기대 조직 ID ${cfg.expectedOrgId} 와 다릅니다(${org ?? '알 수 없음'}). CVP 조직의 키가 아닐 수 있습니다.\n`);
      process.exitCode = 4;
    }
  } else {
    process.stdout.write(
      `   ${ui.warn('!')} CVP 승인 여부를 직접 조회하는 공식 API는 없습니다. Console에서 CVP 조직 ID를 확인해\n` +
        `     CVP_EXPECTED_ORG_ID 로 지정하면 위 조직 ID와 대조합니다. 아래 모델 접근 검증이 실질적인 확인입니다.\n`,
    );
  }

  const model = modelArg ?? cfg.model;
  process.stdout.write(chalk.bold('4) 모델 접근 (실제 Messages API 호출, 소량 과금)\n'));
  if (!model) {
    process.stdout.write(`   ${ui.warn('!')} 검증할 모델이 없습니다. cvp verify <model-id> 또는 CVP_MODEL 지정\n`);
    return;
  }
  const listed = await retrieveModel(client, model);
  process.stdout.write(
    `   목록 조회(GET /v1/models/${model}): ${listed.ok ? ui.ok('보임') : ui.warn(`보이지 않음 [${listed.error.category}]`)}\n`,
  );
  const r = await probeModel(client, model);
  if (r.ok) {
    process.stdout.write(
      `   ${ui.ok('✔')} ${model} 호출 성공 (stop_reason=${r.stopReason}, in ${r.inputTokens}/out ${r.outputTokens} 토큰${r.requestId ? `, request-id ${r.requestId}` : ''})\n`,
    );
  } else {
    process.stdout.write(
      `   ${ui.err('✖')} ${model} 사용 불가 [${r.error!.category}${r.error!.status ? ` ${r.error!.status}` : ''}]: ${r.error!.message}\n   → ${r.error!.hint}\n`,
    );
    process.exitCode = 5;
  }
}

async function cmdSessions(cfg: ResolvedConfig): Promise<void> {
  const list = await listSessions({ dir: cfg.cwd, limit: 30 });
  if (!list.length) {
    process.stdout.write('이 디렉터리에 저장된 세션이 없습니다.\n');
    return;
  }
  for (const s of list) {
    const cost = loadLedger(s.sessionId)?.costUsd;
    process.stdout.write(
      `${s.sessionId}  ${new Date(s.lastModified).toLocaleString()}  ${cost !== undefined ? `$${cost.toFixed(4)}` : ''}\n  ${ui.dim((s.customTitle ?? s.summary ?? '').slice(0, 90))}\n`,
    );
  }
}

function cmdConfig(args: string[]): void {
  const [sub, key, ...rest] = args;
  switch (sub) {
    case 'set':
      if (!key || !rest.length) fail('사용법: cvp config set <key> <value>');
      try {
        const r = setConfigValue(key, rest.join(' '));
        process.stdout.write(ui.ok(`✔ ${r.key} = ${JSON.stringify(r.value)} (${configPath()})\n`));
        if (r.key === 'model') process.stdout.write(ui.dim(`  접근 권한 확인: cvp verify ${r.value}\n`));
      } catch (err) {
        fail((err as Error).message);
      }
      return;
    case 'unset':
      if (!key) fail('사용법: cvp config unset <key>');
      process.stdout.write(ui.ok(`✔ ${unsetConfigValue(key)} 삭제\n`));
      return;
    case 'get':
    case 'list':
    case undefined: {
      const cfg = loadFileConfig() as Record<string, unknown>;
      process.stdout.write(JSON.stringify(key ? cfg[key] ?? null : cfg, null, 2) + '\n');
      return;
    }
    case 'path':
      process.stdout.write(configPath() + '\n');
      return;
    default:
      fail(`알 수 없는 config 하위 명령: ${sub}`);
  }
}

async function cmdPrint(prompt: string, cfg: ResolvedConfig, opts: { resume?: string; continueLast?: boolean; raw: boolean; json: boolean }) {
  const apiKey = requireKey();
  const model = requireModel(cfg);
  const tracker = new CostTracker(opts.resume, cfg.maxSessionCostUsd, cfg.pricing);
  let ask: ((q: string, signal?: AbortSignal) => Promise<string>) | undefined;
  let rl: import('node:readline/promises').Interface | undefined;
  if (process.stdin.isTTY) {
    rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    ask = async (q, signal) => {
      try { return await rl!.question(q, { signal }); }
      catch (err) { if (signal?.aborted) return 'n'; throw err; }
    };
  }
  const permState = newPermissionState(cfg.permissionMode, cfg.supervised);
  if (cfg.permissionMode === 'auto') {
    // -p에서는 프롬프트 자체가 사용자 입력이다. 거기서 허용한 범위만 자동 승인하고, 나머지 ASK는 비대화형이라 거부된다.
    permState.contextual = new ContextualPermissions({
      cwd: cfg.cwd, sessionId: opts.resume, secret: apiKey,
      notice: (text) => { if (!opts.json) process.stderr.write(ui.dim(`${text}\n`)); },
      interpreter: new SdkPermissionInterpreter({ apiKey, cwd: cfg.cwd, tracker: () => tracker, model: () => cfg.permissionClassifierModel ?? session.activeModel }),
    });
  }
  const session = new AgentSession({
    apiKey,
    model,
    effort: cfg.effort,
    subagentTools: cfg.subagentTools,
    subagentMaxTurns: cfg.subagentMaxTurns,
    subagentIdleSeconds: cfg.subagentIdleSeconds,
    cwd: cfg.cwd,
    resume: opts.resume,
    continueLast: opts.continueLast,
    tracker,
    guard: new PathGuard(cfg.cwd, cfg.additionalDirectories),
    permState,
    ask,
    sandbox: cfg.sandbox,
    raw: opts.raw || !process.stdout.isTTY,
    quiet: opts.json,
    out: opts.json ? () => undefined : undefined,
  });
  const onSig = () => void session.interrupt();
  process.on('SIGINT', onSig);
  rl?.on('SIGINT', onSig);
  let code = 0;
  try {
    const costBefore=tracker.sessionCost;
    const o = await session.send(prompt);
    await permState.contextual?.settled();
    await session.close();
    const finalTurnCost=tracker.sessionCost-costBefore;
    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            session_id: session.sessionId,
            model: session.activeModel,
            result: o.result?.subtype === 'success' ? o.result.result : undefined,
            error: o.error,
            turn_cost_usd: finalTurnCost,
            session_cost_usd: tracker.sessionCost,
            remaining_budget_usd: tracker.remainingUsd,
            usage_complete: !tracker.ledger.usageIncomplete,
            usage: tracker.ledger.byModel,
            runtime_status: session.runtimeStatus.snapshot(),
            todos: session.todos.snapshot(),
            background_tasks: session.listTasks(),
            ...(permState.contextual ? { contextual_permissions: {
              grants: permState.contextual.allGrants(),
              prohibitions: permState.contextual.allProhibitions(),
              decisions: permState.contextual.history(100),
              classifier_cost_usd: tracker.ledger.classifier?.costUsd ?? 0,
              classifier_calls: tracker.ledger.classifier?.calls ?? 0,
            } } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      if (o.error) process.stderr.write(ui.err(`\n✖ ${o.error}\n`));
      process.stderr.write(
        ui.dim(`\n─ 예상 비용 $${finalTurnCost.toFixed(5)} · 세션 ${session.sessionId ?? '-'} (cvp --resume 로 이어가기)\n${session.runtimeStatus.lines().join('\n')}\n`),
      );
    }
    if (o.error) code = o.result?.subtype === 'error_max_budget_usd' ? 6 : 1;
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      process.stderr.write(ui.err(`✖ ${err.message}\n`) + ui.dim('  한도 변경: --budget <USD> (이번 실행) 또는 cvp config set budget <USD> (기본값)\n'));
      code = 6;
    } else throw err;
  } finally {
    process.off('SIGINT', onSig);
    rl?.close();
    await session.close();
  }
  process.exit(code);
}

async function main(): Promise<void> {
  if (process.argv[2] === 'mcp') {
    try { return runMcpCommand(process.argv.slice(3)); }
    catch (err) { fail((err as Error).message); }
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      auth: { type: 'string' },
      remote: { type: 'boolean' },
      relay: { type: 'string' },
      pair: { type: 'boolean' },
      grant: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      data: { type: 'string' },
      print: { type: 'string', short: 'p' },
      model: { type: 'string', short: 'm' },
      effort: { type: 'string' },
      'subagent-tools': { type: 'boolean' },
      resume: { type: 'string', short: 'r' },
      continue: { type: 'boolean', short: 'c' },
      budget: { type: 'string', short: 'b' },
      'permission-mode': { type: 'string' },
      supervised: { type: 'boolean' },
      cwd: { type: 'string' },
      raw: { type: 'boolean' },
      json: { type: 'boolean' },
      verify: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return void process.stdout.write(USAGE);
  if (values.version) return void process.stdout.write(`cvp ${VERSION}\n`);

  let profile: ExecutionProfile | undefined;
  const runningProfile = positionals[0] === 'profile' && positionals[1] === 'run';
  if (runningProfile) {
    if (positionals.length !== 3) fail('사용법: cvp profile run <name>');
    try { profile = loadProfile(positionals[2]); } catch (err) { fail((err as Error).message); }
  }
  const cwd = values.cwd ?? profile?.cwd;
  if (cwd) {
    try { if (!fs.statSync(cwd).isDirectory()) fail(`작업 디렉터리가 아닙니다: ${cwd}`); }
    catch { fail(`작업 디렉터리가 없습니다: ${cwd}`); }
    process.chdir(cwd);
  }
  const dotenv = loadDotEnv(process.cwd());
  if (dotenv.ignored.length) {
    process.stderr.write(ui.warn(`⚠ 작업 폴더 .env의 다음 항목은 보안상 적용하지 않았습니다: ${dotenv.ignored.slice(0, 12).map(name => name.replace(/[^\w.-]/g, '?')).join(', ')}${dotenv.ignored.length > 12 ? ' …' : ''}\n`) +
      ui.dim(`  .env에서는 ${DOTENV_ALLOWED.join(', ')}만 읽습니다. 나머지는 셸 환경변수나 cvp config로 설정하세요.\n`));
  }
  let budget: number | undefined;
  if (values.budget !== undefined) {
    budget = Number(values.budget);
    if (!Number.isFinite(budget) || budget < 0) fail(`--budget 값이 올바르지 않습니다: ${values.budget}`);
  }
  // Allow repairing invalid input settings without first resolving them.
  if (positionals[0] === 'config') return cmdConfig(positionals.slice(1));
  // The relay and offline device administration never touch model credentials.
  if (positionals[0] === 'relay' || positionals[0] === 'remote') {
    const remoteCli = await import('./remote/cli.js');
    try {
      if (positionals[0] === 'relay') return await remoteCli.runRelayCommand(positionals.slice(1), { port: values.port, host: values.host, data: values.data });
      return await remoteCli.runRemoteAdmin(positionals.slice(1), { relay: values.relay });
    } catch (err) { fail((err as Error).message, 2); }
  }
  let cfg: ResolvedConfig;
  try {
    cfg = resolveConfig({ supervised: values.supervised, subagentTools: values['subagent-tools'], model: values.model, effort: values.effort, budget, permissionMode: values['permission-mode'], cwd: process.cwd() }, profile);
  } catch (err) {
    fail((err as Error).message);
  }

  const mode = resolveAuthMode(values.auth, loadFileConfig().authMode);
  // Agent SDK session functions must use the directory for the selected authentication mode.
  process.env.CLAUDE_CONFIG_DIR = agentConfigDir(mode === 'wif');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const [cmd, ...rest] = runningProfile ? [] : positionals;
  switch (cmd) {
    case 'models':
      return cmdModels(!!values.verify, !!values.yes, cfg, mode);
    case 'verify':
      return cmdVerify(rest[0], cfg, mode);
    case 'auth':
      if (rest[0] === 'verify' && rest.length <= 2) return cmdVerify(rest[1], cfg, mode);
      if ((rest[0] === 'login' || rest[0] === 'refresh') && rest.length === 1) {
        const auth = requireAuth('wif', cfg.expectedOrgId);
        if (auth.mode !== 'wif' || auth.identity.provider !== 'gcp') {
          fail('이 명령은 CVP_WIF_PROVIDER=gcp에서 사용할 수 있습니다.', 2);
        }
        if (rest[0] === 'login') await loginGcp();
        return cmdVerify(undefined, cfg, 'wif', false);
      }
      if (rest[0] === 'status' && rest.length === 1) {
        process.stdout.write(mode === 'wif' ? wifStatus(resolveWifAuth()) + '\n' : `api-key | ${checkApiKey(process.env.ANTHROPIC_API_KEY).kind}\n`);
        return;
      }
      fail('사용법: cvp auth login | refresh | status | verify [model-id]', 2);
    case 'sessions':
      return cmdSessions(cfg);
    case 'profile': {
      const [action, name, ...extra] = rest;
      if (extra.length || (action !== 'list' && !name) || (action === 'list' && name)) fail('사용법: cvp profile save|show|delete|run <name> 또는 cvp profile list');
      if (action === 'save') { saveProfile(name, cfg); process.stdout.write(ui.ok(`✔ 프로필 저장: ${name}\n`)); }
      else if (action === 'show') process.stdout.write(JSON.stringify(loadProfile(name), null, 2) + '\n');
      else if (action === 'list') process.stdout.write(listProfiles().join('\n') + '\n');
      else if (action === 'delete') { deleteProfile(name); process.stdout.write(ui.ok(`✔ 프로필 삭제: ${name}\n`)); }
      else fail('사용법: cvp profile save|show|delete|run <name> 또는 cvp profile list');
      return;
    }
    case undefined:
      break;
    case 'remote-control':
      if (rest.length) fail('사용법: cvp remote-control [--relay <url>] [--pair] [--grant view,control,approve,admin]');
      break;
    default:
      if (values.print === undefined) fail(`알 수 없는 명령: ${cmd}\n${USAGE}`);
  }

  if (cfg.permissionMode === 'fullbypass' && !cfg.supervised) fail('fullbypass는 24시간 감독 확인이 필요합니다. --supervised를 명시하세요.');

  if (values.remote && (values.print !== undefined || cmd === 'remote-control')) fail('--remote는 대화형 세션에서 사용합니다. 헤드리스 호스트는 cvp remote-control 을 사용하세요.', 2);
  if (values.print !== undefined) {
    if (mode === 'wif') fail('WIF는 대화형 세션에서 사용할 수 있습니다.', 3);
    let prompt = values.print;
    if (!prompt.trim() && !process.stdin.isTTY) prompt = fs.readFileSync(0, 'utf8');
    if (!prompt.trim()) fail('프롬프트가 비어 있습니다.');
    return cmdPrint(prompt, cfg, { resume: values.resume, continueLast: values.continue, raw: !!values.raw, json: !!values.json });
  }

  const auth = requireAuth(mode, cfg.expectedOrgId);
  const model = requireModel(cfg);
  if (cmd === 'remote-control') {
    const { runRemoteControl } = await import('./remote/cli.js');
    const base = { cfg, model, relay: values.relay, pair: !!values.pair, grant: values.grant };
    try {
      if (auth.mode === 'wif') {
        if (auth.identity.provider !== 'gcp') fail('원격 제어 WIF는 CVP_WIF_PROVIDER=gcp에서 사용할 수 있습니다.', 3);
        const federation = await openAgentFederation(auth, message => process.stderr.write(ui.warn(`\n${message}\n`)));
        try { await runRemoteControl({ ...base, auth: { federation: federation.env }, authMode: 'wif', federationStatus: federation.status }); }
        finally { await federation.close(); }
      } else {
        await runRemoteControl({ ...base, auth: { apiKey: auth.apiKey }, authMode: 'api-key' });
      }
    } catch (err) { fail((err as Error).message, 2); }
    return;
  }
  const { runRepl } = await import('./repl.js');
  const options = { cfg, model, resume: values.resume, continueLast: values.continue, raw: !!values.raw, remote: values.remote ? { relay: values.relay } : undefined };
  if (auth.mode === 'wif') {
    if (auth.identity.provider !== 'gcp') fail('대화형 WIF는 CVP_WIF_PROVIDER=gcp에서 사용할 수 있습니다.', 3);
    const federation = await openAgentFederation(auth, message => process.stderr.write(ui.warn(`\n${message}\n`)));
    try {
      await runRepl({ ...options, wif: auth, federation: federation.env, federationStatus: federation.status });
    } finally {
      await federation.close();
    }
  } else {
    await runRepl({ ...options, apiKey: auth.apiKey });
  }
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(ui.err(`✖ ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`));
  process.exit(1);
});


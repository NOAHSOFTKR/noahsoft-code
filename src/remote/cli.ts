// CLI entry points for Remote Control: `cvp remote-control`, `cvp relay …`, `cvp remote …`.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import chalk from 'chalk';
import type { ResolvedConfig } from '../config.js';
import { loadFileConfig } from '../config.js';
import { ui } from '../render.js';
import { createRelayVerifier, DevAccountAuth, relayEnvironment } from './account.js';
import { AuditLog } from './audit.js';
import { relayHttpBase } from './host/connector.js';
import { DeviceStore, parseGrant } from './host/devices.js';
import { RemoteHost, type FederationStatus } from './host/index.js';
import { remoteHome } from './host/manager.js';
import { RelayServer, scrubProviderSecrets } from './relay.js';
import { createRelayAuth } from './ns-link.js';
import { loginWithRelay, logoutFromRelay } from './host/account-session.js';

export function resolveRelayUrl(flag?: string): string {
  const value = flag ?? process.env.CVP_REMOTE_RELAY_URL?.trim() ?? loadFileConfig().remoteRelayUrl;
  if (!value) throw new Error('Relay 주소가 필요합니다. --relay <url>, CVP_REMOTE_RELAY_URL 또는 cvp config set remoteRelayUrl <url>로 지정하세요.');
  return relayHttpBase(value);
}

export function approvalTimeoutMs(): number {
  const seconds = loadFileConfig().remoteApprovalTimeoutSeconds;
  return typeof seconds === 'number' && seconds >= 30 ? Math.min(seconds, 24 * 3600) * 1000 : 15 * 60_000;
}

export function printPairing(write: (s: string) => void, url: string, expiresAt: number, fingerprint: string) {
  write(chalk.bold('\n기기 페어링 링크') + ui.dim(` (1회용, ${new Date(expiresAt).toLocaleTimeString()}까지)\n`));
  write(`  ${url}\n`);
  write(ui.dim(`  호스트 지문: ${fingerprint}\n  링크는 비밀번호처럼 다루세요. 받은 기기는 이 호스트를 원격 제어할 수 있습니다.\n`));
}

export interface RemoteControlArgs {
  cfg: ResolvedConfig;
  model: string;
  auth: { apiKey?: string; federation?: Record<string, string> };
  authMode: 'api-key' | 'wif';
  federationStatus?: FederationStatus;
  relay?: string;
  pair?: boolean;
  grant?: string;
}

/** Foreground headless host. Sessions keep running when every client disconnects. */
export async function runRemoteControl(a: RemoteControlArgs): Promise<void> {
  const relayUrl = resolveRelayUrl(a.relay);
  const write = (s: string) => process.stdout.write(s);
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const host = await RemoteHost.start({
    cfg: a.cfg, auth: a.auth, authMode: a.authMode, federationStatus: a.federationStatus, model: a.model, relayUrl, persist: true,
    approvalTimeoutMs: approvalTimeoutMs(),
    log: line => write(ui.dim(`${new Date().toLocaleTimeString()} ${line}\n`)),
    confirmPairing: rl ? info => new Promise(resolve => rl.question(chalk.yellow(`\n새 기기 "${info.name}" (지문 ${info.fingerprint}) 를 등록할까요? [y/N] `), answer => resolve(answer.trim().toLowerCase() === 'y'))) : undefined,
  });
  const restored = host.manager.restore();
  if (!host.manager.list().length) host.manager.create({ title: path.basename(a.cfg.cwd) || 'session', by: 'host' });
  write(`${chalk.bold.cyan('CVP Remote Control')} · 호스트 ${host.identity.hostName} (${host.identity.hostId})\n` +
    `Relay: ${relayUrl}\nAuthentication: ${a.authMode === 'wif' ? 'GCP WIF' : 'API Key'} · 모델 ${a.model} · 권한 상한 ${host.manager.ceiling}\n` +
    `작업 폴더: ${a.cfg.cwd}\n` + (restored ? ui.warn(`복구한 세션 ${restored}개 · 실행 중이던 요청은 다시 실행하지 않았습니다.\n`) : '') +
    ui.dim('명령: pair · status · devices · revoke <deviceId> · estop · quit\n'));
  const active = host.devices.list().filter(d => !d.revokedAt).length;
  if (a.pair || !active) {
    if (!await host.waitOnline()) write(ui.warn(`Relay에 아직 연결되지 않았어요(${host.connector.lastError ?? host.connector.state}). 연결된 뒤에 링크를 쓸 수 있어요.\n`));
    const offer = await host.pair(parseGrant(a.grant));
    printPairing(write, offer.url, offer.expiresAt, host.identity.fingerprint);
  }
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    write(ui.dim('\n호스트를 종료합니다. 실행 중인 요청은 중단되고 다음 시작 때 다시 실행되지 않습니다.\n'));
    rl?.close();
    await host.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  if (!rl) { await new Promise(() => undefined); return; }
  rl.on('line', async line => {
    const [cmd, arg] = line.trim().split(/\s+/);
    try {
      switch (cmd) {
        case '': return;
        case 'pair': { const offer = await host.pair(parseGrant(arg)); printPairing(write, offer.url, offer.expiresAt, host.identity.fingerprint); return; }
        case 'status': write(JSON.stringify(host.status(), null, 2) + '\n'); return;
        case 'devices': write(JSON.stringify(host.devices.list(), null, 2) + '\n'); return;
        case 'revoke': if (!arg) throw new Error('사용법: revoke <deviceId>'); await host.connector.revokeDevice(arg, 'host-terminal'); write(ui.ok('기기를 폐기했습니다.\n')); return;
        case 'estop': await host.manager.emergencyStop('host-terminal', 'local'); write(ui.warn('모든 세션을 비상 중단했습니다. 대기열은 일시 정지됩니다.\n')); return;
        case 'quit': case 'exit': await stop(); return;
        default: write(ui.err(`알 수 없는 명령: ${cmd}\n`));
      }
    } catch (error) { write(ui.err(`${(error as Error).message}\n`)); }
  });
  rl.on('close', () => void stop());
  await new Promise(() => undefined);
}

/** `cvp relay serve | dev-token` */
export async function runRelayCommand(args: string[], flags: { port?: string; host?: string; data?: string }): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === 'dev-token') {
    if (rest.length !== 1) throw new Error('사용법: cvp relay dev-token <accountId>');
    const auth = new DevAccountAuth(process.env.CVP_RELAY_DEV_SECRET);
    process.stdout.write(auth.mint(rest[0], 'cli', 30 * 24 * 3600) + '\n');
    return;
  }
  if (sub !== 'serve' || rest.length) throw new Error('사용법: cvp relay serve [--port N] [--host 127.0.0.1] [--data <dir>] | cvp relay dev-token <accountId>');
  const removed = scrubProviderSecrets();
  if (removed.length) process.stderr.write(ui.warn(`⚠ Relay는 공급자 자격 증명을 사용하지 않습니다. 프로세스 환경에서 제거함: ${removed.join(', ')}\n`));
  const env = relayEnvironment();
  const hostname = flags.host ?? '127.0.0.1';
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(hostname);
  if (env === 'development' && !loopback && process.env.CVP_RELAY_DEV_ALLOW_LAN !== '1') {
    throw new Error('개발용 Relay는 루프백 주소에서만 실행합니다. 같은 네트워크 테스트가 필요하면 CVP_RELAY_DEV_ALLOW_LAN=1을 명시하세요.');
  }
  const port = flags.port === undefined ? 8787 : Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port 값이 올바르지 않습니다.');
  const dataDir = path.resolve(flags.data ?? process.env.CVP_RELAY_DATA_DIR ?? path.join(remoteHome(), 'relay'));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const { verifier, endpoints } = await createRelayAuth(process.env, dataDir, createRelayVerifier);
  const origins = process.env.CVP_RELAY_ALLOWED_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean);
  const pendingCap = process.env.CVP_RELAY_MAX_PENDING_PER_ADDRESS?.trim();
  const maxPendingPerAddress = pendingCap ? Number(pendingCap) : undefined;
  if (maxPendingPerAddress !== undefined && (!Number.isInteger(maxPendingPerAddress) || maxPendingPerAddress < 1)) throw new Error('CVP_RELAY_MAX_PENDING_PER_ADDRESS에는 1 이상의 정수가 필요합니다.');
  const relay = new RelayServer({ verifier, auth: endpoints, dataDir, allowedOrigins: origins, maxPendingPerAddress });
  const { url } = await relay.listen(port, hostname);
  process.stdout.write(`${chalk.bold.cyan('CVP Remote Relay')} ${url}  (${env === 'development' ? ui.warn('개발용 인증 — 운영 사용 금지') : endpoints ? `NS Account 계정 연결 · 콜백 ${endpoints.callbackUrl}` : 'NS Account 인증'})\n` +
    ui.dim(`데이터: ${dataDir}\nRelay는 암호화된 프레임만 중계하며 세션 내용과 공급자 자격 증명을 볼 수 없습니다.\n`));
  const stop = async () => { await relay.close(); process.exit(0); };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  await new Promise(() => undefined);
}

/** `cvp remote devices | revoke <id> | audit [verify] | login | logout` — offline host administration. */
export async function runRemoteAdmin(args: string[], flags: { relay?: string } = {}): Promise<void> {
  const [sub, arg] = args;
  const dir = remoteHome();
  const store = new DeviceStore(dir);
  switch (sub) {
    case 'devices':
      for (const d of store.list()) {
        process.stdout.write(`${d.deviceId}  ${d.name.padEnd(20)} ${d.fingerprint}  ${d.grant.capabilities.join(',')}  ${d.revokedAt ? ui.err('폐기됨 ' + d.revokedAt) : ui.ok('활성')}\n`);
      }
      if (!store.list().length) process.stdout.write('등록된 기기가 없습니다.\n');
      return;
    case 'revoke':
      if (!arg) throw new Error('사용법: cvp remote revoke <deviceId>');
      store.revoke(arg);
      new AuditLog(path.join(dir, 'audit.log')).record('device.revoked', { device: arg, by: 'cli' });
      process.stdout.write(ui.ok('기기를 폐기했습니다. 실행 중인 호스트가 있다면 다음 Relay 연결 시 Relay에도 반영됩니다. 즉시 끊으려면 호스트에서 revoke 명령을 사용하세요.\n'));
      return;
    case 'audit': {
      const file = path.join(dir, 'audit.log');
      if (!fs.existsSync(file)) { process.stdout.write('감사 로그가 없습니다.\n'); return; }
      if (arg === 'verify') {
        const broken = AuditLog.verify(file);
        if (broken) { process.stdout.write(ui.err(`감사 로그 ${broken}번째 줄부터 연쇄 해시가 맞지 않습니다.\n`)); process.exitCode = 1; }
        else process.stdout.write(ui.ok('감사 로그 해시 연쇄가 온전합니다.\n'));
        return;
      }
      process.stdout.write(fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-50).join('\n') + '\n');
      return;
    }
    case 'login': {
      if (arg) throw new Error('사용법: cvp remote login [--relay <url>]');
      const { accountId } = await loginWithRelay(resolveRelayUrl(flags.relay), dir, s => process.stdout.write(s));
      process.stdout.write(ui.ok(`NS Account로 로그인했습니다(계정 ${accountId}). 이제 cvp remote-control 또는 --remote를 실행하세요.\n`));
      return;
    }
    case 'logout':
      if (arg) throw new Error('사용법: cvp remote logout');
      process.stdout.write(await logoutFromRelay(dir) ? ui.ok('Relay 로그인을 해제했습니다.\n') : '로그인되어 있지 않습니다.\n');
      return;
    default:
      throw new Error('사용법: cvp remote devices | revoke <deviceId> | audit [verify] | login [--relay <url>] | logout');
  }
}

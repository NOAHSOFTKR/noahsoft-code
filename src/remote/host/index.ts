// Assembles the host side of Remote Control: identity, device store, session manager and
// relay connector. Used by `cvp remote-control` (headless) and by the REPL (`--remote`, `/remote`).
import type { ResolvedConfig } from '../../config.js';
import { createHostTokenSource, hasExplicitHostToken, type AccountTokenSource } from '../account.js';
import { RelaySessionTokenSource } from './account-session.js';
import type { AuthStatusView, SessionEventEnvelope } from '../shared/protocol.js';
import { RemoteConnector, type PairingOffer } from './connector.js';
import { DeviceStore, HostIdentity, type DeviceGrant } from './devices.js';
import { remoteHome, SessionManager } from './manager.js';
import type { SessionAuth } from './session.js';

export type FederationStatus = () => { expiresAt?: number; lastFailureAt?: number };

/** Host authentication state shown to remote clients. Never includes the credential itself. */
export class AuthMonitor {
  private authErrorAt?: number;
  private authErrorDetail?: string;
  constructor(private readonly mode: 'api-key' | 'wif', private readonly federation?: FederationStatus) {}

  observe(e: SessionEventEnvelope) {
    if (e.event.kind === 'error' && /\[auth\]/.test(e.event.message)) { this.authErrorAt = Date.now(); this.authErrorDetail = '모델 API 인증이 거부되었습니다.'; }
    if (e.event.kind === 'turn_end' && e.event.ok) { this.authErrorAt = undefined; this.authErrorDetail = undefined; }
  }

  status(): AuthStatusView {
    const now = Date.now();
    if (this.mode === 'wif') {
      const f = this.federation?.() ?? {};
      if (f.expiresAt && f.expiresAt <= now) return { mode: 'wif', state: 'expired', detail: 'WIF ID 토큰이 만료되었습니다. 호스트에서 cvp auth login 후 재시작하세요.', expiresAt: f.expiresAt, checkedAt: now };
      if (f.lastFailureAt) return { mode: 'wif', state: 'refresh_failed', detail: 'WIF ID 토큰 갱신에 실패했습니다. 만료 전까지는 계속 동작합니다.', expiresAt: f.expiresAt, checkedAt: now };
      if (this.authErrorAt) return { mode: 'wif', state: 'error', detail: this.authErrorDetail, expiresAt: f.expiresAt, checkedAt: now };
      return { mode: 'wif', state: f.expiresAt ? 'ok' : 'unknown', expiresAt: f.expiresAt, checkedAt: now };
    }
    if (this.authErrorAt) return { mode: 'api-key', state: 'error', detail: this.authErrorDetail, checkedAt: now };
    return { mode: 'api-key', state: 'ok', checkedAt: now };
  }
}

export interface RemoteHostOptions {
  cfg: ResolvedConfig;
  auth: SessionAuth;
  authMode: 'api-key' | 'wif';
  federationStatus?: FederationStatus;
  model: string;
  relayUrl: string;
  tokens?: AccountTokenSource;
  /** Persist and recover headless sessions (remote-control). */
  persist: boolean;
  stateDir?: string;
  approvalTimeoutMs?: number;
  confirmPairing?: (info: { name: string; fingerprint: string }) => Promise<boolean>;
  log?: (line: string) => void;
  createAgent?: ConstructorParameters<typeof SessionManager>[0]['createAgent'];
}

export class RemoteHost {
  private constructor(
    readonly identity: HostIdentity,
    readonly devices: DeviceStore,
    readonly manager: SessionManager,
    readonly connector: RemoteConnector,
    readonly authMonitor: AuthMonitor,
  ) {}

  static async start(o: RemoteHostOptions): Promise<RemoteHost> {
    const dir = o.stateDir ?? remoteHome();
    const tokens = o.tokens
      ?? (hasExplicitHostToken() ? undefined : RelaySessionTokenSource.load(dir, o.relayUrl))
      ?? await createHostTokenSource();
    const identity = await HostIdentity.load(dir);
    const devices = new DeviceStore(dir);
    const monitor = new AuthMonitor(o.authMode, o.federationStatus);
    const manager = new SessionManager({
      cfg: o.cfg, auth: o.auth, model: o.model, authStatus: () => monitor.status(), stateDir: dir, approvalTimeoutMs: o.approvalTimeoutMs,
      persist: o.persist, createAgent: o.createAgent, log: o.log, onSessionEvent: e => monitor.observe(e),
    });
    const connector = new RemoteConnector({ relayUrl: o.relayUrl, tokens, identity, devices, manager, confirmPairing: o.confirmPairing, log: o.log });
    manager.audit.record('host.start', { host: identity.hostId, persist: o.persist, ceiling: manager.ceiling, auth: o.authMode, account: tokens.kind });
    connector.start();
    return new RemoteHost(identity, devices, manager, connector, monitor);
  }

  pair(grant?: DeviceGrant, ttlMs?: number): Promise<PairingOffer> { return this.connector.createPairingOffer({ grant, ttlMs }); }

  /** Waits until the relay accepted this host, so a pairing link printed next is immediately usable. */
  async waitOnline(timeoutMs = 10_000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (this.connector.state !== 'online') {
      if (this.connector.state === 'stopped' || this.connector.state === 'rejected' || Date.now() >= end) return false;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return true;
  }

  status() {
    return { ...this.connector.status(), hostName: this.identity.hostName, sessions: this.manager.list(), auth: this.manager.authStatus(),
      devices: this.devices.list().filter(d => !d.revokedAt).length, pendingApprovals: this.manager.approvals().length };
  }

  async stop(): Promise<void> {
    this.manager.audit.record('host.stop', {});
    await this.connector.stop();
    await this.manager.close();
  }
}

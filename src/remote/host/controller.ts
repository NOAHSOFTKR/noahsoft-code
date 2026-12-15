// Host Session Controller: validates, authorizes and executes requests from one
// authenticated device, deduplicates retried request IDs, and streams subscribed events.
import { parsePermissionMode } from '../../permissions.js';
import {
  AppRequest, METHODS, PROTOCOL_MIN_VERSION, PROTOCOL_VERSION,
  type AppMessage, type AppResponse, type Capability, type HostInfoView, type MethodName, type SessionEventEnvelope,
} from '../shared/protocol.js';
import type { DeviceRecord, DeviceStore } from './devices.js';
import type { SessionManager } from './manager.js';
import { RemoteError } from './session.js';

export const VERSION = '0.1.0';
const DEDUPE_TTL_MS = 10 * 60_000;
const REQUEST_SKEW_MS = 10 * 60_000;
/** Largest plaintext message; its ciphertext (base64) must stay under the relay frame limit. */
const MAX_MESSAGE_BYTES = 1_000_000;

/** Request results shared by every connection of one device, so a retry after reconnect is not re-executed. */
/** Request IDs answered recently, kept per device so one device cannot evict another's entries. */
export class RequestCache {
  private devices = new Map<string, Map<string, { at: number; result: Promise<AppResponse> }>>();
  private static readonly PER_DEVICE = 2000;

  private bucket(key: string, create: boolean) {
    const deviceId = key.slice(0, key.indexOf(':'));
    let entries = this.devices.get(deviceId);
    if (!entries && create) { entries = new Map(); this.devices.set(deviceId, entries); }
    return entries;
  }

  get(key: string): Promise<AppResponse> | undefined {
    const entries = this.bucket(key, false);
    if (!entries) return undefined;
    const now = Date.now();
    for (const [k, v] of entries) { if (now - v.at > DEDUPE_TTL_MS) entries.delete(k); else break; }
    return entries.get(key)?.result;
  }

  set(key: string, result: Promise<AppResponse>) {
    const entries = this.bucket(key, true)!;
    entries.set(key, { at: Date.now(), result });
    while (entries.size > RequestCache.PER_DEVICE) entries.delete(entries.keys().next().value!);
  }

  /** Forget a revoked device. */
  drop(deviceId: string) { this.devices.delete(deviceId); }
}

export interface ControllerDeps {
  manager: SessionManager;
  devices: DeviceStore;
  hostId: string;
  hostName: string;
  cache: RequestCache;
  revokeDevice: (deviceId: string, by: string) => Promise<void>;
}

export class DeviceConnection {
  private readonly subscriptions = new Map<string, () => void>();
  private readonly offHost: () => void;
  private helloDone = false;

  constructor(private readonly deviceId: string, private readonly deps: ControllerDeps, private readonly rawSend: (m: AppMessage) => void) {
    this.offHost = deps.manager.onHostEvent(event => {
      const device = this.device();
      if (!device) return;
      if (event.kind === 'sessions') {
        this.send({ type: 'event', scope: 'host', ts: Date.now(), event: { kind: 'sessions', sessions: event.sessions.filter(s => this.canSee(device, s.sessionId)) } });
      } else if (event.kind === 'device_revoked') {
        // Other devices' ids are visible only to administrators with access to the whole host.
        if (event.deviceId === device.deviceId || this.isHostAdmin(device)) this.send({ type: 'event', scope: 'host', ts: Date.now(), event });
      } else if (event.kind === 'emergency_stop' && !this.isHostAdmin(device)) {
        // Who stopped the host is shown only to host-wide administrators.
        this.send({ type: 'event', scope: 'host', ts: Date.now(), event: { ...event, by: '다른 기기 또는 호스트' } });
      } else this.send({ type: 'event', scope: 'host', ts: Date.now(), event });
    });
  }

  /**
   * Every message must fit one relay frame after encryption (base64 adds a third). A response that
   * does not fit becomes an error; a session event that does not fit keeps its seq as a short notice,
   * so the client's ordering stays intact.
   */
  private send(m: AppMessage) {
    if (Buffer.byteLength(JSON.stringify(m)) <= MAX_MESSAGE_BYTES) { this.rawSend(m); return; }
    if (m.type === 'res') this.rawSend({ type: 'res', id: m.id, ok: false, error: { code: 'busy', message: '응답이 너무 커서 보낼 수 없습니다. 범위를 줄여 다시 요청하세요.' } });
    else if (m.scope === 'session') this.rawSend({ ...m, event: { kind: 'notice', text: '(이벤트가 너무 커서 생략했어요. 호스트 터미널에서 확인하세요.)' } });
  }

  private isHostAdmin(device: DeviceRecord) { return device.grant.sessions === '*' && device.grant.capabilities.includes('admin'); }

  private device(): DeviceRecord | undefined { return this.deps.devices.get(this.deviceId); }
  private by(device: DeviceRecord) { return `device:${device.name}(${device.deviceId.slice(0, 8)})`; }
  private canSee(device: DeviceRecord, sessionId: string) { return device.grant.sessions === '*' || device.grant.sessions.includes(sessionId); }

  close() {
    this.offHost();
    for (const off of this.subscriptions.values()) off();
    this.subscriptions.clear();
  }

  async handle(raw: unknown): Promise<void> {
    const parsed = AppRequest.safeParse(raw);
    if (!parsed.success) {
      const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : '00000000-0000-0000-0000-000000000000';
      this.send({ type: 'res', id, ok: false, error: { code: 'bad_request', message: '요청 형식이 올바르지 않습니다.' } });
      return;
    }
    const req = parsed.data;
    const key = `${this.deviceId}:${req.id}`;
    const cached = this.deps.cache.get(key);
    if (cached) {
      // Idempotent retry: same answer, nothing executed again.
      this.send({ ...(await cached), duplicate: true });
      return;
    }
    const after: (() => void)[] = [];
    const result = this.execute(req, after);
    this.deps.cache.set(key, result);
    this.send(await result);
    for (const run of after) run();
  }

  private async execute(req: AppRequest, after: (() => void)[]): Promise<AppResponse> {
    const fail = (code: import('../shared/protocol.js').ErrorCode, message: string): AppResponse => ({ type: 'res', id: req.id, ok: false, error: { code, message } });
    const device = this.device();
    if (!device) return fail('forbidden', '폐기되었거나 등록되지 않은 기기입니다.');
    if (Math.abs(Date.now() - req.ts) > REQUEST_SKEW_MS) return fail('expired', '요청 시각이 허용 범위를 벗어났습니다.');
    if (!Object.hasOwn(METHODS, req.method)) return fail('unknown_method', `알 수 없는 메서드: ${req.method}`);
    const method = req.method as MethodName;
    if (!this.helloDone && method !== 'hello') return fail('bad_request', 'hello로 프로토콜 버전을 먼저 확인하세요.');
    const spec = METHODS[method];
    const params = spec.params.safeParse(req.params ?? {});
    if (!params.success) return fail('bad_request', '요청 인자가 올바르지 않습니다.');
    if (!device.grant.capabilities.includes(spec.cap as Capability)) {
      this.deps.manager.audit.record('remote.forbidden', { device: device.deviceId, method });
      return fail('forbidden', `이 기기에는 ${spec.cap} 권한이 없습니다.`);
    }
    const p = params.data as Record<string, unknown>;
    if (typeof p.sessionId === 'string' && !this.canSee(device, p.sessionId)) {
      this.deps.manager.audit.record('remote.forbidden', { device: device.deviceId, method, session: p.sessionId });
      return fail('forbidden', '이 세션에 대한 접근 권한이 없습니다.');
    }
    try {
      const result = await this.dispatch(method, p, device, after);
      if (!['hello', 'host.info', 'sessions.list', 'session.state', 'session.queue.list', 'session.approvals', 'session.tasks', 'session.task', 'session.usage', 'session.diff', 'session.turns', 'devices.list', 'audit.tail', 'session.subscribe', 'session.unsubscribe'].includes(method)) {
        this.deps.manager.audit.record('remote.request', { device: device.deviceId, method, session: p.sessionId, request: req.id });
      }
      return { type: 'res', id: req.id, ok: true, result };
    } catch (error) {
      if (error instanceof RemoteError) return fail(error.code, error.message);
      return fail('internal', error instanceof Error ? error.message.slice(0, 300) : '처리 중 오류가 발생했습니다.');
    }
  }

  private info(device: DeviceRecord): HostInfoView {
    const m = this.deps.manager;
    return {
      hostId: this.deps.hostId, hostName: this.deps.hostName, protocol: PROTOCOL_VERSION, version: VERSION, auth: m.authStatus(),
      sessions: m.list().filter(s => this.canSee(device, s.sessionId)),
      device: { deviceId: device.deviceId, name: device.name, capabilities: device.grant.capabilities, sessions: device.grant.sessions },
    };
  }

  private async dispatch(method: MethodName, p: Record<string, any>, device: DeviceRecord, after: (() => void)[]): Promise<unknown> {
    const m = this.deps.manager;
    const by = this.by(device);
    switch (method) {
      case 'hello': {
        if (p.protocol < PROTOCOL_MIN_VERSION || p.minProtocol > PROTOCOL_VERSION) {
          throw new RemoteError('unsupported_version', `프로토콜 버전이 호환되지 않습니다(호스트 ${PROTOCOL_MIN_VERSION}~${PROTOCOL_VERSION}, 클라이언트 ${p.minProtocol}~${p.protocol}).`);
        }
        this.helloDone = true;
        this.deps.devices.touch(device.deviceId);
        return { ...this.info(device), protocol: Math.min(PROTOCOL_VERSION, p.protocol) };
      }
      case 'host.info': return this.info(device);
      case 'host.emergencyStop': {
        if (device.grant.sessions !== '*') throw new RemoteError('forbidden', '전체 비상 중단에는 모든 세션 권한이 필요합니다.');
        await m.emergencyStop(by, p.reason);
        return { stopped: true };
      }
      case 'sessions.list': return m.list().filter(s => this.canSee(device, s.sessionId));
      case 'sessions.create': {
        if (device.grant.sessions !== '*') throw new RemoteError('forbidden', '세션 생성에는 모든 세션 권한이 필요합니다.');
        return m.create({ title: p.title, mode: p.mode && parsePermissionMode(p.mode), model: p.model, resume: p.resume, by }).view();
      }
      case 'sessions.close': await m.closeSession(p.sessionId, by); return { closed: true };
      case 'session.subscribe': {
        const s = m.get(p.sessionId);
        this.subscriptions.get(s.id)?.();
        // Register before computing the replay so no event falls between the two.
        const live: SessionEventEnvelope[] = [];
        let replaying = true;
        const off = s.log.subscribe(e => {
          if (!this.device() || !this.canSee(this.device()!, s.id)) return;
          if (replaying) live.push(e); else this.send(e);
        });
        this.subscriptions.set(s.id, off);
        const replay = s.log.since(p.epoch, p.afterSeq);
        const last = replay.events.at(-1)?.seq ?? (p.epoch === replay.epoch ? p.afterSeq ?? 0 : 0);
        // Live events reach the client only after the replay response, in seq order.
        after.push(() => {
          replaying = false;
          for (const e of live) if (e.seq > last) this.send(e);
        });
        return { ...replay, session: s.view(), approvals: s.approvals(), queue: s.queueList() };
      }
      case 'session.unsubscribe': this.subscriptions.get(p.sessionId)?.(); this.subscriptions.delete(p.sessionId); return { ok: true };
      case 'session.state': return m.get(p.sessionId).view();
      case 'session.prompt': return m.get(p.sessionId).prompt(p.text, by);
      case 'session.steer': return m.get(p.sessionId).steer(p.text, by);
      case 'session.interrupt': await m.get(p.sessionId).interrupt(by); return { ok: true };
      case 'session.mode': m.get(p.sessionId).setMode(parsePermissionMode(p.mode), by); return m.get(p.sessionId).view();
      case 'session.queue.list': return m.get(p.sessionId).queueList();
      case 'session.queue.remove': m.get(p.sessionId).queueRemove(p.entryId); return m.get(p.sessionId).queueList();
      case 'session.queue.move': m.get(p.sessionId).queueMove(p.entryId, p.index); return m.get(p.sessionId).queueList();
      case 'session.queue.clear': m.get(p.sessionId).queueClear(); return m.get(p.sessionId).queueList();
      case 'session.queue.pause': m.get(p.sessionId).queuePause(true); return m.get(p.sessionId).queueList();
      case 'session.queue.resume': m.get(p.sessionId).queuePause(false); return m.get(p.sessionId).queueList();
      case 'session.approvals': return m.get(p.sessionId).approvals();
      case 'approval.respond': {
        m.get(p.sessionId);
        const r = m.broker.respond(p.sessionId, p.approvalId, p.nonce, p.decision, by);
        if (!r.ok) throw new RemoteError(r.code, r.message);
        return { resolved: true, decision: p.decision };
      }
      case 'session.tasks': return m.get(p.sessionId).tasks();
      case 'session.task': return m.get(p.sessionId).task(p.taskId);
      case 'session.task.stop': return m.get(p.sessionId).stopTask(p.taskId);
      case 'session.usage': return m.get(p.sessionId).usage();
      case 'session.diff': return m.get(p.sessionId).diff();
      case 'session.turns': return m.get(p.sessionId).turns();
      case 'devices.list':
        if (!this.isHostAdmin(device)) throw new RemoteError('forbidden', '기기 관리는 모든 세션 권한이 있는 관리 기기만 할 수 있습니다.');
        return this.deps.devices.list().map(d => ({ deviceId: d.deviceId, name: d.name, fingerprint: d.fingerprint, grant: d.grant, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt, revokedAt: d.revokedAt, current: d.deviceId === device.deviceId }));
      case 'devices.revoke':
        if (!this.isHostAdmin(device)) throw new RemoteError('forbidden', '기기 관리는 모든 세션 권한이 있는 관리 기기만 할 수 있습니다.');
        await this.deps.revokeDevice(p.deviceId, by); return { revoked: true };
      case 'audit.tail':
        // The audit log covers every session: only a host-wide administrator may read it.
        if (!this.isHostAdmin(device)) throw new RemoteError('forbidden', '감사 로그는 모든 세션 권한이 있는 관리 기기만 볼 수 있습니다.');
        return m.audit.tail(p.limit ?? 100);
    }
  }
}

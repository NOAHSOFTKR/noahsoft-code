// Remote Control protocol: relay envelope (visible to the relay) and application messages
// (end-to-end encrypted between a paired device and the host). See docs/remote-control/PROTOCOL.md.
import { z } from 'zod';

/** Application protocol version carried inside the encrypted channel. */
export const PROTOCOL_VERSION = 1;
/** Oldest application protocol version this build still accepts. */
export const PROTOCOL_MIN_VERSION = 1;
/** Relay envelope version. A relay rejects any other value. */
export const RELAY_VERSION = 1;

export const MAX_FRAME_CHARS = 1_500_000;
export const MAX_PROMPT_CHARS = 100_000;

const id = z.string().uuid();
const b64 = (max: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).max(max);
const label = (max: number) => z.string().min(1).max(max).regex(/^[^\x00-\x1f\x7f]*$/);

// ---------------------------------------------------------------------------
// Relay envelope (plaintext to the relay; never carries provider credentials)
// ---------------------------------------------------------------------------

export const RelayAuth = z.strictObject({
  t: z.literal('auth'),
  v: z.literal(RELAY_VERSION),
  role: z.enum(['host', 'device', 'pairing']),
  token: z.string().min(1).max(8192),
  hostId: id,
  deviceId: id.optional(),
  hostName: label(100).optional(),
});
export type RelayAuth = z.infer<typeof RelayAuth>;

export const RelayChallengeResponse = z.strictObject({ t: z.literal('challenge_response'), sig: b64(200) });

export const RelayFromPeer = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('frame'), data: z.string().max(MAX_FRAME_CHARS) }),
]);

export const RelayFromHost = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('frame'), to: id, data: z.string().max(MAX_FRAME_CHARS) }),
  z.strictObject({ t: z.literal('register_device'), deviceId: id, publicKey: b64(200), name: label(100) }),
  z.strictObject({ t: z.literal('revoke_device'), deviceId: id }),
  z.strictObject({ t: z.literal('disconnect'), to: id }),
]);

export type RelayToClient =
  | { t: 'challenge'; nonce: string }
  | { t: 'ready'; connId: string; accountId: string; hostOnline?: boolean }
  | { t: 'error'; code: string; message: string }
  | { t: 'frame'; from: string; role: 'device' | 'pairing'; deviceId?: string; data: string }
  | { t: 'frame'; data: string }
  | { t: 'peer_closed'; connId: string }
  | { t: 'host_status'; online: boolean }
  | { t: 'revoked' };

// ---------------------------------------------------------------------------
// Channel frames (inside relay `data`)
// ---------------------------------------------------------------------------

export const ChannelFrame = z.discriminatedUnion('k', [
  z.strictObject({ k: z.literal('hs1'), v: z.number().int(), deviceId: id, eph: b64(100), nonce: b64(64), ts: z.number().int(), sig: b64(200) }),
  z.strictObject({ k: z.literal('hs2'), v: z.number().int(), hostId: id, eph: b64(100), nonce: b64(64), sig: b64(200) }),
  z.strictObject({ k: z.literal('pair1'), v: z.number().int(), hostId: id, devicePub: b64(100), eph: b64(100), nonce: b64(64), ts: z.number().int(), name: label(100), mac: b64(100), sig: b64(200) }),
  z.strictObject({ k: z.literal('pair2'), v: z.number().int(), hostId: id, hostPub: b64(100), eph: b64(100), nonce: b64(64), sig: b64(200) }),
  z.strictObject({ k: z.literal('msg'), n: z.number().int().nonnegative(), ct: z.string().max(MAX_FRAME_CHARS) }),
  z.strictObject({ k: z.literal('err'), code: z.string().max(64) }),
]);
export type ChannelFrame = z.infer<typeof ChannelFrame>;

// ---------------------------------------------------------------------------
// Application messages (decrypted)
// ---------------------------------------------------------------------------

export const Capability = z.enum(['view', 'control', 'approve', 'admin']);
export type Capability = z.infer<typeof Capability>;

export const PermissionModeName = z.enum(['default', 'acceptEdits', 'plan', 'bypass', 'fullbypass']);

const sessionId = id;
// Control characters (except tab/newline) are refused: terminal input sanitizing must not turn a prompt into a command.
const text = z.string().min(1).max(MAX_PROMPT_CHARS).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]*$/, '제어 문자는 보낼 수 없습니다.');

/** Every remote method, its parameters and the capability it needs. */
export const METHODS = {
  hello: { cap: 'view', params: z.strictObject({ protocol: z.number().int(), minProtocol: z.number().int(), client: label(100) }) },
  'host.info': { cap: 'view', params: z.strictObject({}) },
  'host.emergencyStop': { cap: 'control', params: z.strictObject({ reason: z.string().max(500).optional() }) },
  'sessions.list': { cap: 'view', params: z.strictObject({}) },
  'sessions.create': { cap: 'control', params: z.strictObject({ model: label(200).optional(), mode: PermissionModeName.optional(), resume: label(200).optional(), title: label(100).optional() }) },
  'sessions.close': { cap: 'control', params: z.strictObject({ sessionId }) },
  'session.subscribe': { cap: 'view', params: z.strictObject({ sessionId, epoch: id.optional(), afterSeq: z.number().int().nonnegative().optional() }) },
  'session.unsubscribe': { cap: 'view', params: z.strictObject({ sessionId }) },
  'session.state': { cap: 'view', params: z.strictObject({ sessionId }) },
  'session.prompt': { cap: 'control', params: z.strictObject({ sessionId, text }) },
  'session.steer': { cap: 'control', params: z.strictObject({ sessionId, text }) },
  'session.interrupt': { cap: 'control', params: z.strictObject({ sessionId }) },
  'session.mode': { cap: 'control', params: z.strictObject({ sessionId, mode: PermissionModeName }) },
  'session.queue.list': { cap: 'view', params: z.strictObject({ sessionId }) },
  'session.queue.remove': { cap: 'control', params: z.strictObject({ sessionId, entryId: id }) },
  'session.queue.move': { cap: 'control', params: z.strictObject({ sessionId, entryId: id, index: z.number().int().min(0).max(1000) }) },
  'session.queue.clear': { cap: 'control', params: z.strictObject({ sessionId }) },
  'session.queue.pause': { cap: 'control', params: z.strictObject({ sessionId }) },
  'session.queue.resume': { cap: 'control', params: z.strictObject({ sessionId }) },
  'session.approvals': { cap: 'view', params: z.strictObject({ sessionId }) },
  'approval.respond': { cap: 'approve', params: z.strictObject({ sessionId, approvalId: id, nonce: b64(64), decision: z.enum(['allow', 'deny']) }) },
  'session.tasks': { cap: 'view', params: z.strictObject({ sessionId }) },
  'session.task': { cap: 'view', params: z.strictObject({ sessionId, taskId: z.string().min(1).max(200) }) },
  'session.task.stop': { cap: 'control', params: z.strictObject({ sessionId, taskId: z.string().min(1).max(200) }) },
  'session.usage': { cap: 'view', params: z.strictObject({ sessionId }) },
  'session.diff': { cap: 'view', params: z.strictObject({ sessionId }) },
  'session.turns': { cap: 'view', params: z.strictObject({ sessionId }) },
  'devices.list': { cap: 'admin', params: z.strictObject({}) },
  'devices.revoke': { cap: 'admin', params: z.strictObject({ deviceId: id }) },
  'audit.tail': { cap: 'admin', params: z.strictObject({ limit: z.number().int().min(1).max(500).optional() }) },
} as const satisfies Record<string, { cap: Capability; params: z.ZodType }>;

export type MethodName = keyof typeof METHODS;
export type MethodParams<M extends MethodName> = z.infer<(typeof METHODS)[M]['params']>;

export const AppRequest = z.strictObject({
  type: z.literal('req'),
  id,
  ts: z.number().int(),
  method: z.string().max(64),
  params: z.unknown(),
});
export type AppRequest = z.infer<typeof AppRequest>;

export interface AppError { code: ErrorCode; message: string }
export type ErrorCode =
  | 'bad_request' | 'unknown_method' | 'forbidden' | 'not_found' | 'conflict' | 'expired'
  | 'already_resolved' | 'budget_exceeded' | 'busy' | 'unsupported_version' | 'internal' | 'policy';

export type AppResponse =
  | { type: 'res'; id: string; ok: true; result: unknown; duplicate?: boolean }
  | { type: 'res'; id: string; ok: false; error: AppError; duplicate?: boolean };

export interface SessionEventEnvelope { type: 'event'; scope: 'session'; sessionId: string; epoch: string; seq: number; ts: number; event: SessionEvent }
export interface HostEventEnvelope { type: 'event'; scope: 'host'; ts: number; event: HostEvent }
export type AppMessage = AppResponse | SessionEventEnvelope | HostEventEnvelope;

// ---------------------------------------------------------------------------
// Views and events (host → device)
// ---------------------------------------------------------------------------

/**
 * Permission decision shown to the user. `engine` names who decided: the existing
 * policy (`policy`), a person (`user`), or a future automatic engine (`auto`).
 * The remote client only displays these; it never computes or relaxes them.
 */
export interface PermissionDecisionView {
  decision: 'ALLOW' | 'ASK' | 'DENY';
  engine: 'policy' | 'user' | 'auto' | string;
  reasons: string[];
  /** Free-form rationale from the deciding engine (e.g. a future auto mode). */
  rationale?: string;
}

export interface ApprovalView {
  approvalId: string;
  nonce: string;
  sessionId: string;
  toolName: string;
  title: string;
  description: string;
  dangerous: boolean;
  sensitive: boolean;
  fromSubagent: boolean;
  reasons: string[];
  decision: PermissionDecisionView;
  createdAt: number;
  expiresAt: number;
}

export interface QueueEntryView { id: string; text: string; source: 'local' | 'remote'; by?: string; at: number }

export interface AuthStatusView {
  mode: 'api-key' | 'wif';
  state: 'ok' | 'refresh_failed' | 'expired' | 'error' | 'unknown';
  detail?: string;
  expiresAt?: number;
  checkedAt: number;
}

export interface UsageView {
  sessionCostUsd: number;
  limitUsd: number;
  remainingUsd: number;
  usageIncomplete: boolean;
  turns: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  byModel: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }>;
  budgetExceeded: boolean;
}

export type SessionStatus = 'idle' | 'running' | 'waiting_approval' | 'interrupted' | 'stopped' | 'dead' | 'budget_exceeded';

export interface SessionView {
  sessionId: string;
  kind: 'headless' | 'attached';
  title: string;
  status: SessionStatus;
  sdkSessionId?: string;
  model: string;
  permissionMode: string;
  permissionCeiling: string;
  cwd: string;
  queueLength: number;
  queuePaused: boolean;
  pendingApprovals: number;
  runningTasks: number;
  createdAt: number;
  lastActivityAt: number;
  recovered?: boolean;
  recoveryNote?: string;
  costUsd: number;
  epoch: string;
  seq: number;
}

export interface HostInfoView {
  hostId: string;
  hostName: string;
  protocol: number;
  version: string;
  auth: AuthStatusView;
  sessions: SessionView[];
  device: { deviceId: string; name: string; capabilities: Capability[]; sessions: '*' | string[] };
}

export type SessionEvent =
  | { kind: 'turn_start'; turnId: string; text: string; source: 'local' | 'remote'; by?: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; toolId: string; name: string; summary: string }
  | { kind: 'tool_result'; toolId: string; isError: boolean; preview: string }
  | { kind: 'turn_end'; turnId: string; ok: boolean; error?: string; turnCostUsd: number; durationMs?: number; turnNumber?: number; commands?: number; failedCommands?: number; changedFiles?: number }
  | { kind: 'notice'; text: string }
  | { kind: 'permission'; tool: string; decision: PermissionDecisionView }
  | { kind: 'approval_requested'; approval: ApprovalView }
  | { kind: 'approval_resolved'; approvalId: string; decision: 'allow' | 'deny'; by: string; reason: string }
  | { kind: 'queue'; queue: QueueEntryView[]; paused: boolean }
  | { kind: 'state'; session: SessionView }
  | { kind: 'steer'; steerId: string; status: string }
  | { kind: 'budget_exceeded'; spentUsd: number; limitUsd: number }
  | { kind: 'error'; message: string };

export type HostEvent =
  | { kind: 'sessions'; sessions: SessionView[] }
  | { kind: 'auth'; auth: AuthStatusView }
  | { kind: 'emergency_stop'; by: string; reason?: string }
  | { kind: 'device_revoked'; deviceId: string };

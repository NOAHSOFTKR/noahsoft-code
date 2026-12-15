// Remote Control: host ↔ relay ↔ remote client integration and security tests.
// The agent is a small stand-in that goes through the real permission policy (makeCanUseTool),
// so approvals, mode ceilings and path checks are the production code paths.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-remote-home-'));
process.env.CVP_HOME = tmpHome;
process.env.CVP_RELAY_ENV = 'development';
delete process.env.NODE_ENV;

const { RelayServer } = await import('../dist/remote/relay.js');
const { DevAccountAuth, NsAccountVerifier, NsAccountTokenProvider, createRelayVerifier, createHostTokenSource, assertDevelopmentAllowed } = await import('../dist/remote/account.js');
const { RemoteHost, AuthMonitor } = await import('../dist/remote/host/index.js');
const { ApprovalBroker } = await import('../dist/remote/host/approvals.js');
const { remotePromptText } = await import('../dist/remote/host/session.js');
const { RemoteClient, pairDevice, parsePairingLink } = await import('../dist/remote/shared/client.js');
const { generateIdentity, aesKey } = await import('../dist/remote/shared/crypto.js');
const { SecureChannel } = await import('../dist/remote/shared/channel.js');
const { AuditLog } = await import('../dist/remote/audit.js');
const { makeCanUseTool } = await import('../dist/permissions.js');
const { resolveConfig } = await import('../dist/config.js');
const { RelaySessions, NsAccountLinkEndpoints, nsAccountExchange, createRelayAuth, nsAccountLinkConfig } = await import('../dist/remote/ns-link.js');
const { loginWithRelay, logoutFromRelay, RelaySessionTokenSource, accountSessionFile } = await import('../dist/remote/host/account-session.js');
const { AccountReauthRequired } = await import('../dist/remote/account.js');
const http = await import('node:http');

const SECRET = 'test-dev-secret-0123456789abcdef0123456789abcdef';
const API_KEY = 'sk-ant-api03-REMOTE-TEST-SECRET-KEY-000000000000';
const socket = (url) => new WebSocket(url);
const env = { CVP_RELAY_ENV: 'development' };

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c().catch(() => undefined); });

async function waitFor(pred, ms = 5000, label = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

/** Stand-in AgentSession: no model calls, but tool use goes through the real permission policy. */
function fakeAgents(calls) {
  return (opts) => {
    const canUse = makeCanUseTool({ guard: opts.guard, state: opts.permState, ask: opts.ask, write: () => undefined });
    let running = false;
    let abort;
    return {
      sessionId: `sdk-${randomUUID()}`, dead: false, activeModel: opts.model,
      listTasks: () => [], taskStatus: async () => ({}), stopTask: async () => ({}),
      steerUnavailableReason: () => (running ? undefined : '실행 중인 요청이 없어요.'),
      steer: (_t, cb) => { cb('steer-1', 'same-turn'); return true; },
      interrupt: async () => { abort?.abort(); },
      close: async () => undefined,
      async send(text) {
        calls.push(text);
        running = true;
        abort = new AbortController();
        try {
          opts.onEvent?.({ type: 'text', text: `echo:${text}` });
          if (text.startsWith('WRITE ')) {
            const file = path.join(opts.cwd, text.slice(6));
            opts.onEvent?.({ type: 'tool_use', id: 'tool-1', name: 'Write', summary: file });
            const r = await canUse('Write', { file_path: file, content: 'remote\n' }, { signal: abort.signal, toolUseID: 'tool-1' });
            if (r.behavior === 'allow') fs.writeFileSync(file, 'remote\n');
            opts.onEvent?.({ type: 'tool_result', id: 'tool-1', isError: r.behavior !== 'allow', preview: r.behavior });
            return { turnCostUsd: 0, error: r.behavior === 'allow' ? undefined : 'denied' };
          }
          if (text === 'SLOW') {
            await new Promise(res => { const t = setTimeout(res, 3000); abort.signal.addEventListener('abort', () => { clearTimeout(t); res(); }); });
          }
          if (text === 'SPEND') opts.tracker.ledger.costUsd += 5;
          if (text === 'AUTHFAIL') { opts.onEvent?.({ type: 'api_error', category: 'auth', message: 'invalid x-api-key' }); return { turnCostUsd: 0, error: 'auth' }; }
          for (let i = 0; i < 3; i++) opts.onEvent?.({ type: 'text', text: ` part${i}` });
          return { turnCostUsd: 0.001 };
        } finally { running = false; }
      },
    };
  };
}

async function startRelay(o = {}) {
  const verifier = new DevAccountAuth(SECRET, { env });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-relay-'));
  const relay = new RelayServer({ verifier, dataDir, ...o });
  const observed = [];
  relay.observed = (d) => observed.push(d);
  const { url } = await relay.listen(0);
  cleanups.push(() => relay.close());
  return { relay, url, observed, dataDir, verifier };
}

async function startHost(relayUrl, o = {}) {
  const work = o.work ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-remote-work-'));
  const stateDir = o.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-remote-state-'));
  const prev = process.env.CVP_PERMISSION_MODE;
  if (o.mode) process.env.CVP_PERMISSION_MODE = o.mode; else delete process.env.CVP_PERMISSION_MODE;
  const cfg = { ...resolveConfig({ cwd: work, model: 'claude-sonnet-5-5', budget: o.budget }), sandbox: false };
  if (prev === undefined) delete process.env.CVP_PERMISSION_MODE; else process.env.CVP_PERMISSION_MODE = prev;
  const calls = [];
  const host = await RemoteHost.start({
    cfg, auth: { apiKey: API_KEY }, authMode: o.authMode ?? 'api-key', federationStatus: o.federationStatus, model: 'claude-sonnet-5-5', relayUrl,
    tokens: o.tokens ?? new DevAccountAuth(SECRET, { accountId: o.account ?? 'acct-1', env }), persist: o.persist ?? false, stateDir,
    approvalTimeoutMs: o.approvalTimeoutMs ?? 60_000, createAgent: fakeAgents(calls),
  });
  cleanups.push(() => host.stop());
  if (!o.noWait) await waitFor(() => host.connector.state === 'online', 5000, 'host online');
  return { host, work, stateDir, calls, cfg };
}

async function pairAndConnect(host, o = {}) {
  const offer = await host.pair(o.grant);
  const identity = await generateIdentity(false);
  const creds = await pairDevice({ link: parsePairingLink(offer.url), identity, name: o.name ?? 'test-device', socket });
  const events = [];
  const hostEvents = [];
  const states = [];
  const gaps = [];
  const client = new RemoteClient({
    creds, identity, socket, clientName: 'test', requestTimeoutMs: 5000,
    onSessionEvent: (e) => events.push(e), onHostEvent: (e) => hostEvents.push(e), onState: (s) => states.push(s), onGap: (id) => gaps.push(id),
  });
  const info = await client.connect();
  cleanups.push(async () => client.close());
  return { client, creds, identity, info, events, hostEvents, states, gaps, offer };
}

const texts = (events, sessionId) => events.filter(e => e.sessionId === sessionId && e.event.kind === 'text').map(e => e.event.text).join('');

test('원격 제어 통합: 페어링 → 세션 목록 → 프롬프트 스트리밍 → 원격 승인 후 파일 기록', async () => {
  const { url, observed } = await startRelay();
  const { host, work, calls } = await startHost(url);
  const s = host.manager.create({ title: 'main', by: 'host' });
  const { client, info, events } = await pairAndConnect(host);
  assert.equal(info.protocol, 1);
  assert.deepEqual(info.sessions.map(x => x.sessionId), [s.id]);
  assert.equal(info.auth.mode, 'api-key');

  await client.subscribe(s.id);
  await client.request('session.prompt', { sessionId: s.id, text: 'hello there' });
  await waitFor(() => events.some(e => e.event.kind === 'turn_end'), 5000, 'turn end');
  assert.match(texts(events, s.id), /echo:hello there part0 part1 part2/);
  assert.deepEqual(calls, ['hello there']);

  // Tool approval through the existing policy, answered remotely.
  await client.request('session.prompt', { sessionId: s.id, text: 'WRITE out.txt' });
  const req = await waitFor(() => events.find(e => e.event.kind === 'approval_requested')?.event.approval, 5000, 'approval');
  assert.equal(req.toolName, 'Write');
  assert.equal(req.decision.decision, 'ASK');
  assert.equal(req.decision.engine, 'policy');
  assert.equal(fs.existsSync(path.join(work, 'out.txt')), false, '승인 전에는 기록되지 않음');
  await client.request('approval.respond', { sessionId: s.id, approvalId: req.approvalId, nonce: req.nonce, decision: 'allow' });
  await waitFor(() => fs.existsSync(path.join(work, 'out.txt')), 5000, 'file written');
  // One-time: a second answer is refused.
  await assert.rejects(client.request('approval.respond', { sessionId: s.id, approvalId: req.approvalId, nonce: req.nonce, decision: 'deny' }), (e) => e.code === 'already_resolved');

  // Usage, turns and diff are available remotely.
  const usage = await client.request('session.usage', { sessionId: s.id });
  assert.equal(typeof usage.sessionCostUsd, 'number');
  assert.ok(Array.isArray(await client.request('session.turns', { sessionId: s.id })));

  // The relay only ever saw ciphertext: no prompt text, no API key, no file content.
  const all = observed.join('\n');
  assert.ok(observed.length > 5);
  assert.ok(!all.includes('hello there'));
  assert.ok(!all.includes('WRITE out.txt'));
  assert.ok(!all.includes(API_KEY));
  assert.ok(!all.includes('echo:'));
});

test('재연결: 끊긴 동안의 이벤트 복구, 같은 요청 ID는 한 번만 실행', async () => {
  const { url } = await startRelay();
  const { host, calls } = await startHost(url);
  const s = host.manager.create({ title: 'r', by: 'host' });
  const { client, events, states } = await pairAndConnect(host);
  await client.subscribe(s.id);

  client.dropConnection();
  await waitFor(() => states.includes('reconnecting'), 3000, 'reconnecting');
  // Work continues on the host while the client is away.
  s.prompt('while away', 'host-terminal');
  await waitFor(() => client.state === 'online', 8000, 'back online');
  await waitFor(() => events.some(e => e.event.kind === 'turn_end'), 5000, 'missed events replayed');
  assert.match(texts(events, s.id), /echo:while away/);
  const seqs = events.filter(e => e.sessionId === s.id).map(e => e.seq);
  for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1, '빠짐·중복 없는 순서');

  // Same request id twice: executed once, second answer marked duplicate.
  const id = randomUUID();
  const first = await client.requestRaw('session.prompt', { sessionId: s.id, text: 'once only' }, id);
  const second = await client.requestRaw('session.prompt', { sessionId: s.id, text: 'once only' }, id);
  assert.equal(first.id, second.id);
  await waitFor(() => calls.filter(c => c === 'once only').length === 1, 5000, 'executed');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(calls.filter(c => c === 'once only').length, 1);

  // A request in flight during a drop is resent with the same id and still runs once.
  const id2 = randomUUID();
  const pending = client.requestRaw('session.prompt', { sessionId: s.id, text: 'in flight' }, id2);
  client.dropConnection();
  await pending;
  await waitFor(() => calls.includes('in flight'), 8000, 'in flight executed');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(calls.filter(c => c === 'in flight').length, 1);
});

test('암호 채널: 재전송·변조된 프레임 거부', async () => {
  const k1 = await aesKey(crypto.getRandomValues(new Uint8Array(32)));
  const k2 = await aesKey(crypto.getRandomValues(new Uint8Array(32)));
  const a = new SecureChannel(k1, k2, 'd2h', 'bind');
  const b = new SecureChannel(k2, k1, 'h2d', 'bind');
  let frame;
  await a.seal({ hello: 1 }, f => { frame = f; });
  const parsed = JSON.parse(frame);
  assert.deepEqual(await b.open(parsed), { hello: 1 });
  await assert.rejects(b.open(parsed), (e) => e.code === 'replay');
  const c = new SecureChannel(k2, k1, 'h2d', 'bind');
  await c.open(parsed);
  await a.seal({ hello: 2 }, f => { frame = f; });
  const tampered = JSON.parse(frame);
  tampered.ct = tampered.ct.slice(0, -2) + (tampered.ct.endsWith('A') ? 'BB' : 'AA');
  await assert.rejects(c.open(tampered));
});

test('보안: 잘못된 토큰·미등록/폐기 기기·타 계정·위조 서명·페어링 코드 재사용', async () => {
  const { url, verifier } = await startRelay();
  const { host } = await startHost(url, { account: 'acct-A' });
  const { creds, identity, client } = await pairAndConnect(host);

  const tryConnect = async (c, id = identity) => {
    const rc = new RemoteClient({ creds: c, identity: id, socket, clientName: 'attacker', reconnect: false, requestTimeoutMs: 3000 });
    try { await rc.connect(); return 'connected'; } catch (e) { return e.code ?? e.message; } finally { rc.close(); }
  };
  assert.notEqual(await tryConnect({ ...creds, token: 'cvpdev.bogus.token' }), 'connected', '잘못된 토큰');
  assert.notEqual(await tryConnect({ ...creds, deviceId: randomUUID() }), 'connected', '미등록 기기');
  assert.notEqual(await tryConnect(creds, await generateIdentity(false)), 'connected', '다른 키로 서명 위조');
  assert.notEqual(await tryConnect({ ...creds, token: verifier.mint('acct-B', 'evil') }), 'connected', '다른 계정 토큰으로 호스트 접근');
  assert.notEqual(await tryConnect({ ...creds, hostPub: (await generateIdentity(true)).publicRaw }), 'connected', '호스트 키 불일치(가짜 호스트)');

  // Pairing code is one-time and must match.
  const offer = await host.pair();
  const link = parsePairingLink(offer.url);
  await pairDevice({ link, identity: await generateIdentity(false), name: 'first', socket });
  await assert.rejects(pairDevice({ link, identity: await generateIdentity(false), name: 'second', socket, timeoutMs: 3000 }));
  const offer2 = await host.pair();
  const bad = { ...parsePairingLink(offer2.url), c: 'A'.repeat(22) };
  await assert.rejects(pairDevice({ link: bad, identity: await generateIdentity(false), name: 'guess', socket, timeoutMs: 3000 }));
  const offer3 = await host.pair(undefined, 1);
  await new Promise(r => setTimeout(r, 10));
  assert.throws(() => parsePairingLink(offer3.url), /만료/);

  // Revocation cuts the live connection and blocks reconnects.
  await host.connector.revokeDevice(creds.deviceId, 'test');
  await waitFor(() => client.state === 'revoked' || client.state === 'reconnecting', 3000, 'revoked');
  assert.notEqual(await tryConnect(creds), 'connected', '폐기된 기기');
});

test('권한: 기기 권한 범위·세션 범위, 권한 상한 우회 불가, 슬래시 명령 차단', async () => {
  const { url } = await startRelay();
  const { host } = await startHost(url, { mode: 'default' });
  const s1 = host.manager.create({ title: 'one', by: 'host' });
  const s2 = host.manager.create({ title: 'two', by: 'host' });

  const viewer = await pairAndConnect(host, { grant: { capabilities: ['view'], sessions: [s1.id] }, name: 'viewer' });
  assert.deepEqual(viewer.info.sessions.map(s => s.sessionId), [s1.id], '허용된 세션만 보임');
  await assert.rejects(viewer.client.request('session.prompt', { sessionId: s1.id, text: 'x' }), (e) => e.code === 'forbidden');
  await assert.rejects(viewer.client.request('session.subscribe', { sessionId: s2.id }), (e) => e.code === 'forbidden' || e.code === 'not_found');
  await assert.rejects(viewer.client.request('devices.list', {}), (e) => e.code === 'forbidden');
  await assert.rejects(viewer.client.request('host.emergencyStop', {}), (e) => e.code === 'forbidden');

  const ctl = await pairAndConnect(host, { name: 'ctl' });
  await assert.rejects(ctl.client.request('session.mode', { sessionId: s1.id, mode: 'bypass' }), (e) => e.code === 'policy');
  await assert.rejects(ctl.client.request('sessions.create', { mode: 'fullbypass' }), (e) => e.code === 'policy');
  await assert.rejects(ctl.client.request('sessions.create', { model: 'claude-other' }), (e) => e.code === 'policy' || e.code === 'bad_request');
  const lowered = await ctl.client.request('session.mode', { sessionId: s1.id, mode: 'plan' });
  assert.equal(lowered.permissionMode, 'plan');
  await assert.rejects(ctl.client.request('session.prompt', { sessionId: s1.id, text: '/mode bypass' }), (e) => e.code === 'policy');
  await assert.rejects(ctl.client.requestRaw('session.prompt', { sessionId: s1.id, text: 'x', extra: 1 }), (e) => e.code === 'bad_request');
  await assert.rejects(ctl.client.requestRaw('shell.exec', { cmd: 'id' }), (e) => e.code === 'unknown_method');
  // A remote approval cannot be "always": only allow/deny exist in the schema.
  await assert.rejects(ctl.client.requestRaw('approval.respond', { sessionId: s1.id, approvalId: randomUUID(), nonce: 'abc', decision: 'always' }), (e) => e.code === 'bad_request');
});

test('승인 경쟁: 터미널과 원격 동시 응답은 먼저 온 것만, 만료는 거부, 연결 끊김은 자동 승인 없음', async () => {
  const resolved = [];
  const broker = new ApprovalBroker({ timeoutMs: 300, onRequested: () => undefined, onResolved: (v, a) => resolved.push(a) });
  const ctx = { toolName: 'Bash', title: 'Bash', description: 'rm x', dangerous: true, sensitive: false, fromSubagent: false, reasons: [], allowAlways: false };

  // Local answers first; the remote answer then gets already_resolved.
  let localResolve;
  const p = broker.request('s', ctx, undefined, () => new Promise(r => { localResolve = r; }));
  const [view] = broker.list('s');
  localResolve('n');
  assert.equal(await p, 'n');
  assert.equal(broker.respond('s', view.approvalId, view.nonce, 'allow', 'remote').code, 'already_resolved');

  // Remote answers first; the local prompt is cancelled and the terminal learns who answered.
  let localSignal;
  const seen = [];
  const p2 = broker.request('s', ctx, undefined, (signal) => { localSignal = signal; return new Promise(() => undefined); }, a => seen.push(a.source));
  const [v2] = broker.list('s');
  assert.equal(broker.respond('s', v2.approvalId, 'wrong-nonce', 'allow', 'remote').code, 'forbidden');
  assert.equal(broker.respond('other', v2.approvalId, v2.nonce, 'allow', 'remote').code, 'not_found');
  assert.equal(broker.respond('s', v2.approvalId, v2.nonce, 'allow', 'remote').ok, true);
  assert.equal(await p2, 'y');
  assert.equal(localSignal.aborted, true);
  assert.deepEqual(seen, ['remote']);

  // Many simultaneous answers: exactly one wins.
  const p3 = broker.request('s', ctx, undefined);
  const [v3] = broker.list('s');
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => broker.respond('s', v3.approvalId, v3.nonce, i % 2 ? 'allow' : 'deny', `d${i}`))));
  assert.equal(answers.filter(a => a.ok).length, 1);
  await p3;

  // Headless expiry denies; nobody answering never approves.
  const t0 = Date.now();
  assert.equal(await broker.request('s', ctx, undefined), 'n');
  assert.ok(Date.now() - t0 >= 250);
  assert.equal(resolved.at(-1).reason, 'expired');

  // With a terminal prompt, only the remote side expires; the terminal can still answer.
  let late;
  const p4 = broker.request('s', ctx, undefined, () => new Promise(r => { late = r; }));
  const [v4] = broker.list('s');
  await new Promise(r => setTimeout(r, 350));
  assert.equal(broker.respond('s', v4.approvalId, v4.nonce, 'allow', 'remote').code, 'expired');
  late('y');
  assert.equal(await p4, 'y');
});

test('연결 끊김 중 대기 승인은 자동 허용되지 않음(호스트 통합)', async () => {
  const { url } = await startRelay();
  const { host, work } = await startHost(url, { approvalTimeoutMs: 1500 });
  const s = host.manager.create({ title: 'a', by: 'host' });
  const { client, events } = await pairAndConnect(host);
  await client.subscribe(s.id);
  await client.request('session.prompt', { sessionId: s.id, text: 'WRITE never.txt' });
  await waitFor(() => events.some(e => e.event.kind === 'approval_requested'), 5000, 'approval');
  client.close();
  const end = await waitFor(() => s.log.since(undefined, 0, 1000).events.find(e => e.event.kind === 'approval_resolved')?.event, 5000, 'expiry');
  assert.equal(end.decision, 'deny');
  assert.equal(end.reason, 'expired');
  await waitFor(() => s.view().status === 'idle', 3000, 'idle');
  assert.equal(fs.existsSync(path.join(work, 'never.txt')), false);
});

test('긴급 중지: 모든 세션 중단, 대기 승인 거부, 대기열 정지', async () => {
  const { url } = await startRelay();
  const { host, work } = await startHost(url);
  const s1 = host.manager.create({ title: 'a', by: 'host' });
  const s2 = host.manager.create({ title: 'b', by: 'host' });
  const { client, hostEvents } = await pairAndConnect(host);
  await client.request('session.prompt', { sessionId: s1.id, text: 'SLOW' });
  await client.request('session.prompt', { sessionId: s1.id, text: 'queued after slow' });
  await client.request('session.prompt', { sessionId: s2.id, text: 'WRITE stop.txt' });
  await waitFor(() => host.manager.approvals().length === 1, 5000, 'approval pending');
  await client.request('host.emergencyStop', { reason: 'test' });
  await waitFor(() => hostEvents.some(e => e.kind === 'emergency_stop'), 3000, 'estop event');
  await waitFor(() => s1.view().status !== 'running' && s2.view().status !== 'running' && s2.view().status !== 'waiting_approval', 5000, 'stopped');
  assert.equal(host.manager.approvals().length, 0);
  assert.equal(fs.existsSync(path.join(work, 'stop.txt')), false);
  assert.equal(s1.queueList().paused, true);
  assert.equal(s1.queueList().queue.length, 1, '대기 중이던 프롬프트는 실행되지 않고 보존');
});

test('예산 초과: 대기열 정지, 프롬프트 보존, 모델 호출 없음', async () => {
  const { url } = await startRelay();
  const { host, calls } = await startHost(url, { budget: 1 });
  const s = host.manager.create({ title: 'b', by: 'host' });
  const { client, events } = await pairAndConnect(host);
  await client.subscribe(s.id);
  await client.request('session.prompt', { sessionId: s.id, text: 'SPEND' });
  await waitFor(() => events.some(e => e.event.kind === 'budget_exceeded'), 5000, 'budget event');
  await client.request('session.prompt', { sessionId: s.id, text: 'after budget' });
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(calls, ['SPEND']);
  const q = await client.request('session.queue.list', { sessionId: s.id });
  assert.equal(q.paused, true);
  assert.equal(q.queue[0].text, 'after budget');
  const usage = await client.request('session.usage', { sessionId: s.id });
  assert.equal(usage.budgetExceeded, true);
  // Resuming does not bypass the budget: the prompt stays queued and never reaches the agent.
  await assert.rejects(client.request('session.queue.resume', { sessionId: s.id }), (e) => e.code === 'budget_exceeded');
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(calls, ['SPEND']);
});

test('인증 상태: WIF 만료·갱신 실패, API 키 인증 오류를 원격에 표시', async () => {
  const now = Date.now();
  assert.equal(new AuthMonitor('wif', () => ({ expiresAt: now - 1000 })).status().state, 'expired');
  assert.equal(new AuthMonitor('wif', () => ({ expiresAt: now + 60_000, lastFailureAt: now })).status().state, 'refresh_failed');
  assert.equal(new AuthMonitor('wif', () => ({ expiresAt: now + 60_000 })).status().state, 'ok');

  const { url } = await startRelay();
  let status = { expiresAt: Date.now() + 60_000 };
  const { host } = await startHost(url, { authMode: 'wif', federationStatus: () => status });
  const s = host.manager.create({ title: 'w', by: 'host' });
  const { client, info, hostEvents } = await pairAndConnect(host);
  assert.equal(info.auth.mode, 'wif');
  assert.equal(info.auth.state, 'ok');
  status = { expiresAt: Date.now() - 1 };
  const fresh = await client.request('host.info', {});
  assert.equal(fresh.auth.state, 'expired');
  assert.ok(!JSON.stringify(fresh).includes(API_KEY));
  await client.subscribe(s.id);
  void hostEvents;

  const { host: h2 } = await startHost(url);
  const s2 = h2.manager.create({ title: 'k', by: 'host' });
  s2.prompt('AUTHFAIL', 'host');
  await waitFor(() => h2.manager.authStatus().state === 'error', 3000, 'auth error');
});

test('재시작 복구: 실행 중이던 요청은 다시 실행하지 않고 대기열은 정지 상태로 보존', async () => {
  const { url } = await startRelay();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-remote-persist-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-remote-work-'));
  const first = await startHost(url, { persist: true, stateDir, work });
  const s = first.host.manager.create({ title: 'p', by: 'host' });
  s.prompt('SLOW', 'host');
  s.prompt('next one', 'host');
  await waitFor(() => first.calls.includes('SLOW'), 3000, 'running');
  first.host.manager.saveNow(); // Simulated crash: state saved while a turn was running.
  await first.host.connector.stop();

  const second = await startHost(url, { persist: true, stateDir, work });
  assert.equal(second.host.manager.restore(), 1);
  const r = second.host.manager.get(s.id);
  const view = r.view();
  assert.equal(view.recovered ?? true, true);
  assert.match(view.recoveryNote, /다시 실행하지 않았습니다/);
  assert.equal(r.queueList().paused, true);
  assert.deepEqual(r.queueList().queue.map(q => q.text), ['next one']);
  await new Promise(r2 => setTimeout(r2, 300));
  assert.deepEqual(second.calls, [], '복구 후 아무것도 자동 실행되지 않음');
});

test('개발용 인증은 운영 환경에서 동작하지 않음, 운영 검증기는 개발 토큰 거부', async () => {
  assert.throws(() => new DevAccountAuth(SECRET, { env: {} }), /개발용 인증/);
  assert.throws(() => new DevAccountAuth(SECRET, { env: { CVP_RELAY_ENV: 'production' } }), /개발용 인증/);
  assert.throws(() => new DevAccountAuth(SECRET, { env: { CVP_RELAY_ENV: 'development', NODE_ENV: 'production' } }), /개발용 인증/);
  assert.throws(() => assertDevelopmentAllowed({}));
  assert.throws(() => new DevAccountAuth('short', { env }), /32바이트/);
  await assert.rejects(createRelayVerifier({}), /NS Account/);
  const dev = new DevAccountAuth(SECRET, { env });
  const ns = new NsAccountVerifier(async () => ({ accountId: 'a', subject: 's' }));
  await assert.rejects(ns.verify(dev.mint('acct-1')), /개발용 토큰/);
  assert.equal((await ns.verify('opaque-ns-token')).development, false);
  await assert.rejects(new NsAccountVerifier(async () => ({ accountId: '../x' })).verify('t'));
  await assert.rejects(new NsAccountVerifier(async () => { throw new Error('down'); }).verify('t'));
  // Tampered and expired development tokens.
  const t = dev.mint('acct-1');
  await assert.rejects(dev.verify(t.slice(0, -2) + 'xx'));
  await assert.rejects(dev.verify(dev.mint('acct-1', 'u', -10)), /만료/);
});

test('감사 로그: 해시 체인 검증과 변조 탐지, 비밀값 미기록', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-audit-')), 'audit.log');
  const log = new AuditLog(file);
  log.record('a', { x: 1 });
  log.record('b', { token: API_KEY, text: `key ${API_KEY}` });
  assert.equal(AuditLog.verify(file), 0);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(API_KEY));
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const tampered = JSON.parse(lines[0]); tampered.x = 2;
  fs.writeFileSync(file, [JSON.stringify(tampered), ...lines.slice(1)].join('\n') + '\n');
  assert.equal(AuditLog.verify(file), 1);
});

test('Relay: 공급자 자격 증명 환경 변수 제거, 다른 Origin의 웹소켓 거부', async () => {
  const { scrubProviderSecrets } = await import('../dist/remote/relay.js');
  const e = { ANTHROPIC_API_KEY: 'x', GOOGLE_APPLICATION_CREDENTIALS: '/k.json', PATH: '/bin' };
  const removed = scrubProviderSecrets(e);
  assert.ok(removed.includes('ANTHROPIC_API_KEY'));
  assert.ok(removed.includes('GOOGLE_APPLICATION_CREDENTIALS'));
  assert.equal(e.ANTHROPIC_API_KEY, undefined);
  assert.equal(e.PATH, '/bin');

  const { url } = await startRelay();
  const wsUrl = url.replace('http', 'ws') + '/v1/connect';
  const status = await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } });
    ws.on('open', () => { resolve('open'); ws.close(); });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
  });
  assert.equal(status, 403);
  const res = await fetch(`${url}/healthz`);
  assert.equal(res.status, 200);
});

test('보안 리뷰 회귀: 제어 문자 슬래시 우회, 동시 페어링, 관리 권한 범위', async () => {
  // Terminal sanitizing removes control characters; the check must see the same text.
  for (const t of ['\x01/mode bypass', '\u001b[0m/budget 99', '\x7f/config', '  \t/remote stop']) {
    assert.throws(() => remotePromptText(t), (e) => e.code === 'policy' || e.code === 'bad_request', JSON.stringify(t));
  }
  assert.equal(remotePromptText('line one\n/not a command at start'), 'line one\n/not a command at start');

  const { url } = await startRelay();
  const { host } = await startHost(url);
  const s1 = host.manager.create({ title: 'one', by: 'host' });
  const ctl = await pairAndConnect(host);
  await assert.rejects(ctl.client.request('session.prompt', { sessionId: s1.id, text: '\x01/mode bypass' }), (e) => e.code === 'bad_request');
  const steer = await ctl.client.request('session.steer', { sessionId: s1.id, text: '/mode bypass' });
  assert.equal(steer.accepted, false);

  // The same one-time link used twice at once pairs exactly one device.
  const offer = await host.pair();
  const link = parsePairingLink(offer.url);
  const results = await Promise.allSettled([1, 2, 3].map(async () => pairDevice({ link, identity: await generateIdentity(false), name: 'race', socket, timeoutMs: 5000 })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);

  // An admin limited to some sessions cannot read the host-wide audit log or manage devices.
  const limited = await pairAndConnect(host, { grant: { capabilities: ['view', 'admin'], sessions: [s1.id] }, name: 'limited-admin' });
  await assert.rejects(limited.client.request('audit.tail', {}), (e) => e.code === 'forbidden');
  await assert.rejects(limited.client.request('devices.list', {}), (e) => e.code === 'forbidden');
  // Other devices' revocations are not announced to it.
  await host.connector.revokeDevice(ctl.creds.deviceId, 'test');
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!limited.hostEvents.some(e => e.kind === 'device_revoked'));
});

test('큰 이벤트 기록은 프레임 한도 안에서 나눠 받고, 너무 큰 응답은 연결을 끊지 않음', async () => {
  const { url } = await startRelay();
  const { host } = await startHost(url);
  const s = host.manager.create({ title: 'big', by: 'host' });
  for (let i = 0; i < 150; i++) s.log.push({ kind: 'notice', text: `n${i} ${'x'.repeat(10_000)}` });
  const { client, events } = await pairAndConnect(host);
  await client.subscribe(s.id);
  await waitFor(() => events.filter(e => e.event.kind === 'notice').length >= 150, 8000, 'all pages');
  const seqs = events.filter(e => e.sessionId === s.id).map(e => e.seq);
  for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1);

  // Reconnect after more large events: the missing ones arrive in pages too.
  client.dropConnection();
  for (let i = 0; i < 100; i++) s.log.push({ kind: 'notice', text: `m${i} ${'y'.repeat(10_000)}` });
  await waitFor(() => events.filter(e => e.event.kind === 'notice').length >= 250, 10_000, 'missed pages');
  assert.equal(client.state, 'online');
});

test('NS Account 토큰 공급 모듈: 캐시·만료 전 갱신·동시 호출 1회·잘못된 결과 거부', async () => {
  let n = 0;
  let exp = Date.now() + 10 * 60_000;
  const p = new NsAccountTokenProvider(async () => { n++; await new Promise(r => setTimeout(r, 20)); return { token: `ns-${n}`, expiresAt: exp }; });
  const [a, b] = await Promise.all([p.getToken(), p.getToken()]);
  assert.equal(a, 'ns-1'); assert.equal(b, 'ns-1'); assert.equal(n, 1, '동시 호출은 공급 모듈을 한 번만 부름');
  assert.equal(await p.getToken(), 'ns-1', '만료 전에는 캐시 사용');
  exp = Date.now() + 30_000; p.invalidate();
  assert.equal(await p.getToken(), 'ns-2');
  assert.equal(await p.getToken(), 'ns-3', '만료 60초 이내면 새로 받음');
  p.invalidate();
  assert.equal(p.expiresAt, undefined);
  // A plain string without expiry is reused until the relay refuses it.
  let m = 0;
  const plain = new NsAccountTokenProvider(async () => `plain-${++m}`);
  assert.equal(await plain.getToken(), 'plain-1'); assert.equal(await plain.getToken(), 'plain-1');
  plain.invalidate(); assert.equal(await plain.getToken(), 'plain-2');
  // Invalid provider results; the provider's own error text never surfaces.
  const dev = new DevAccountAuth(SECRET, { env });
  for (const bad of ['', '  ', 'a b', 'x\ny', dev.mint('acct-1'), { token: 'ok', expiresAt: Date.now() - 1 }, { token: 'ok', extra: 1 }, 42, null, 'x'.repeat(20_000)]) {
    await assert.rejects(new NsAccountTokenProvider(async () => bad).getToken(), (e) => e.name === 'Error' && /NS Account/.test(e.message), JSON.stringify(bad)?.slice(0, 40));
  }
  await assert.rejects(new NsAccountTokenProvider(async () => { throw new Error('secret-endpoint-detail'); }).getToken(), (e) => !/secret-endpoint-detail/.test(e.message));
  await assert.rejects(new NsAccountTokenProvider(() => new Promise(() => undefined), { timeoutMs: 50 }).getToken(), /받지 못했습니다/);
  // Module loading and configuration.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-ns-provider-'));
  const mod = path.join(dir, 'provider.mjs');
  fs.writeFileSync(mod, "export async function getAccountToken() { return { token: 'from-module', expiresAt: Date.now() + 3600_000 }; }\n");
  const src = await createHostTokenSource({ CVP_NS_ACCOUNT_TOKEN_PROVIDER: mod });
  assert.equal(src.kind, 'ns-account'); assert.equal(await src.getToken(), 'from-module'); assert.equal(typeof src.invalidate, 'function');
  await assert.rejects(createHostTokenSource({ CVP_NS_ACCOUNT_TOKEN_PROVIDER: mod, CVP_REMOTE_ACCOUNT_TOKEN: 't' }), /함께 설정할 수 없습니다/);
  await assert.rejects(createHostTokenSource({ CVP_NS_ACCOUNT_TOKEN_PROVIDER: 'relative.mjs' }), /절대 경로/);
  const empty = path.join(dir, 'empty.mjs'); fs.writeFileSync(empty, 'export const x = 1;\n');
  await assert.rejects(createHostTokenSource({ CVP_NS_ACCOUNT_TOKEN_PROVIDER: empty }), /getAccountToken/);
});

test('호스트: Relay가 토큰을 거부하면 새 NS Account 토큰으로 재연결, 계속 거부되면 중단', async () => {
  const valid = new Set(['ns-good']);
  const verifier = { kind: 'ns-account', verify: async (t) => { if (!valid.has(t)) throw new Error('bad'); return { accountId: 'acct-ns', subject: 'host', development: false }; } };
  const relay = new RelayServer({ verifier, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-relay-ns-')) });
  const { url } = await relay.listen(0);
  cleanups.push(() => relay.close());
  const issued = ['ns-stale', 'ns-good'];
  let calls = 0;
  const tokens = new NsAccountTokenProvider(async () => issued[Math.min(calls++, issued.length - 1)]);
  const { host } = await startHost(url, { tokens, noWait: true });
  await waitFor(() => host.connector.state === 'online', 8000, 'host online after refresh');
  assert.equal(calls, 2, '거부된 토큰을 버리고 한 번 더 받음');
  await host.stop();

  // A provider that keeps returning refused tokens stops after a bounded number of attempts.
  let refused = 0;
  const always = new NsAccountTokenProvider(async () => `ns-refused-${++refused}`);
  const second = await startHost(url, { tokens: always, noWait: true });
  await waitFor(() => second.host.connector.state === 'rejected', 15_000, 'host rejected');
  assert.equal(refused, 3);
  assert.doesNotMatch(String(second.host.connector.status().lastError), /ns-refused/);
});

test('기기: 계정 토큰 거부 시 refreshToken으로 한 번 갱신 후 재연결, 갱신 실패면 다시 로그인 요구', async () => {
  const { url, verifier } = await startRelay();
  const { host } = await startHost(url);
  const offer = await host.pair();
  const identity = await generateIdentity(false);
  const creds = await pairDevice({ link: parsePairingLink(offer.url), identity, name: 'refresh-device', socket });
  const saved = [];
  let asked = 0;
  const client = new RemoteClient({
    creds, identity, socket, clientName: 'test', requestTimeoutMs: 5000,
    refreshToken: async () => { asked++; return verifier.mint('acct-1', 'device', 3600); },
    onTokenRefreshed: (t) => { saved.push(t); },
  });
  cleanups.push(async () => client.close());
  await client.connect();
  creds.token = 'cvpdev.invalid.token';
  client.dropConnection();
  await waitFor(() => client.state === 'online' && saved.length === 1, 10_000, 'client refreshed');
  assert.equal(asked, 1);
  assert.equal((await verifier.verify(saved[0])).accountId, 'acct-1');

  // Cold start with an expired stored token: connect() refreshes once instead of failing.
  const cold = [];
  const coldClient = new RemoteClient({
    creds: { ...creds, token: 'cvpdev.expired.token' }, identity, socket, clientName: 'test', requestTimeoutMs: 5000,
    refreshToken: async () => verifier.mint('acct-1', 'device', 3600), onTokenRefreshed: (t) => { cold.push(t); },
  });
  cleanups.push(async () => coldClient.close());
  await coldClient.connect();
  assert.equal(coldClient.state, 'online');
  assert.equal(cold.length, 1);
  coldClient.close();
  const noRefresh = new RemoteClient({ creds: { ...creds, token: 'cvpdev.expired.token' }, identity, socket, clientName: 'test', requestTimeoutMs: 5000, refreshToken: async () => undefined });
  await assert.rejects(noRefresh.connect(), (e) => e.code === 'unauthorized');

  const failing = new RemoteClient({ creds: { ...creds, token: saved[0] }, identity, socket, clientName: 'test', requestTimeoutMs: 5000, refreshToken: async () => undefined });
  cleanups.push(async () => failing.close());
  client.close();
  await failing.connect();
  failing.o.creds.token = 'cvpdev.invalid.token';
  failing.dropConnection();
  await waitFor(() => failing.state === 'failed', 10_000, 'client failed');
});

// ---------------------------------------------------------------------------
// NS Account Service Account Linking (relay-issued sessions)
// ---------------------------------------------------------------------------

const SERVICE_KEY = 'nsk_test_service_key_0123456789';

/**
 * Stand-in for NS Account: authorize (auto-consent as `user`) and the server-side code exchange, with
 * optional confidential PKCE. Unlike the real server it does not classify PKCE on a loopback callback
 * as a public client (the relay refuses that combination in nsAccountLinkConfig).
 */
async function fakeNsAccount() {
  const codes = new Map();
  const ns = { user: 'cuser000000000000000001', deny: false, exchanges: 0, redirectUri: undefined, challenges: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://ns');
    if (req.method === 'GET' && url.pathname === '/account-links/authorize') {
      if (url.searchParams.get('service') !== 'cvp-remote' || url.searchParams.get('redirect_uri') !== ns.redirectUri) { res.writeHead(400); res.end(); return; }
      const target = new URL(ns.redirectUri);
      target.searchParams.set('state', url.searchParams.get('state'));
      const challenge = url.searchParams.get('code_challenge');
      if (challenge && url.searchParams.get('code_challenge_method') !== 'S256') { res.writeHead(400); res.end(); return; }
      if (challenge) ns.challenges++;
      if (ns.deny) target.searchParams.set('error', 'access_denied');
      else { const code = randomUUID(); codes.set(code, { user: ns.user, challenge }); target.searchParams.set('code', code); }
      res.writeHead(302, { location: target.toString() }); res.end(); return;
    }
    if (req.method === 'POST' && url.pathname === '/internal/account-links/exchange') {
      ns.exchanges++;
      let body = '';
      for await (const c of req) body += c;
      const { code, redirectUri, codeVerifier } = JSON.parse(body);
      if (req.headers['x-service-key'] !== SERVICE_KEY) { res.writeHead(401); res.end('{}'); return; }
      const entry = codes.get(code);
      codes.delete(code);
      const user = entry?.user;
      const pkceOk = entry?.challenge
        ? typeof codeVerifier === 'string' && createHash('sha256').update(codeVerifier).digest('base64url') === entry.challenge
        : codeVerifier === undefined;
      if (!user || redirectUri !== ns.redirectUri || !pkceOk) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"code":"INVALID_AUTHORIZATION_CODE"}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ userId: user })); return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => server.close(r)));
  ns.url = `http://127.0.0.1:${server.address().port}`;
  return ns;
}

async function freePort() {
  const s = http.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

async function startLinkedRelay(ns, o = {}) {
  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-relay-ns-'));
  const cfg = { accountBaseUrl: ns.url, serviceName: 'cvp-remote', serviceKey: o.serviceKey ?? SERVICE_KEY, publicUrl, sessionSecret: 'relay-session-secret-0123456789abcdef0123', pkce: o.pkce ?? true };
  const sessions = new RelaySessions(cfg.sessionSecret, { dataDir, reuseGraceMs: o.reuseGraceMs });
  const endpoints = new NsAccountLinkEndpoints(cfg, sessions, nsAccountExchange(cfg));
  ns.redirectUri = endpoints.callbackUrl;
  const relay = new RelayServer({ verifier: sessions, auth: endpoints, dataDir });
  await relay.listen(port);
  cleanups.push(() => relay.close());
  return { relay, url: publicUrl, sessions, dataDir };
}

/** A minimal browser: manual redirects and a cookie jar for one origin. */
function browser(origin) {
  const jar = new Map();
  const store = (res) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i); const value = pair.slice(i + 1);
      if (/Max-Age=0/i.test(c) || !value) jar.delete(name); else jar.set(name, value);
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    jar,
    async get(url) {
      const own = url.startsWith(origin);
      const res = await fetch(url, { redirect: 'manual', headers: own && jar.size ? { cookie: cookie() } : {} });
      if (own) store(res);
      return res;
    },
    async post(pathname, headers = {}) {
      const res = await fetch(origin + pathname, { method: 'POST', headers: { origin, 'content-type': 'application/json', ...(jar.size ? { cookie: cookie() } : {}), ...headers }, body: '{}' });
      store(res);
      return res;
    },
    /** Follows the sign-in redirects until they leave the relay → NS Account → relay loop. */
    async follow(url) {
      let res = await this.get(url);
      for (let i = 0; i < 5 && res.status === 302; i++) {
        const loc = res.headers.get('location');
        if (loc.startsWith('/#')) return loc;
        const next = new URL(loc, url).toString();
        if (!next.startsWith(origin) && !next.startsWith(this.ns)) return next;
        url = next;
        res = await this.get(url);
      }
      // The CLI confirmation page: continue to the loopback address like a user clicking "계속".
      if (res.status === 200 && /text\/html/.test(res.headers.get('content-type') ?? '')) {
        const m = /id="continue" href="([^"]+)"/.exec(await res.text());
        if (m) return m[1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
      }
      return res.headers.get('location') ?? `status:${res.status}`;
    },
  };
}

test('NS Account 계정 연결: 웹 로그인 → httpOnly 갱신 쿠키 → access 토큰, 회전·재사용 탐지·로그아웃', async () => {
  const ns = await fakeNsAccount();
  const { url, sessions } = await startLinkedRelay(ns, { reuseGraceMs: 200 });
  const b = browser(url); b.ns = ns.url;
  const login = await b.get(`${url}/v1/auth/login`);
  assert.equal(login.status, 302);
  assert.match(login.headers.getSetCookie().join(), /cvp_login_[A-Za-z0-9_-]{22}=.*HttpOnly; SameSite=Lax; Path=\/v1\/auth/);
  const authorize = new URL(login.headers.get('location'));
  assert.ok(authorize.searchParams.get('state').length <= 191, 'NS Account state 길이 제한');
  assert.match(authorize.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/, 'NS Account로 PKCE 전송');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  b.jar.clear();
  assert.equal(await b.follow(`${url}/v1/auth/login`), '/#login=ok');
  assert.match([...b.jar.keys()].join(), /cvp_refresh/);
  assert.ok(![...b.jar.keys()].some(k => k.startsWith('cvp_login')), '1회용 로그인 쿠키 삭제');

  const r1 = await b.post('/v1/auth/refresh');
  assert.equal(r1.status, 200);
  const t1 = await r1.json();
  assert.equal(t1.refreshToken, undefined, '브라우저 응답 본문에는 갱신 토큰이 없음');
  assert.equal((await sessions.verify(t1.accessToken)).accountId, `ns:${ns.user}`);
  assert.equal((await sessions.verify(t1.accessToken)).development, false);
  // A browser refresh token is not accepted through the CLI (body) channel.
  const viaBody = await fetch(`${url}/v1/auth/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: b.jar.get('cvp_refresh') }) });
  assert.equal(viaBody.status, 401);
  assert.throws(() => new DevAccountAuth(SECRET, { env }).mint(`ns:${ns.user}`), /ns:/, '개발용 인증은 ns: 계정을 만들 수 없음');
  // Cross-origin and non-relay tokens.
  assert.equal((await b.post('/v1/auth/refresh', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await b.post('/v1/auth/refresh', { origin: url.replace('http:', 'https:') })).status, 403, '스킴이 다른 Origin 거부');
  // A storage failure is a server error and keeps the sign-in (no 401, cookie untouched).
  const save = sessions.save;
  sessions.save = () => { throw new Error('disk full'); };
  const failed = await b.post('/v1/auth/refresh');
  sessions.save = save;
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.getSetCookie().length, 0);
  await assert.rejects(sessions.verify(new DevAccountAuth(SECRET, { env }).mint(ns.user)), /Relay 로그인 토큰이 아닙니다/);

  // Rotation: the previous cookie still works within the grace window (parallel tabs) and gets the same successor.
  const old = b.jar.get('cvp_refresh');
  assert.equal((await b.post('/v1/auth/refresh')).status, 200);
  assert.notEqual(b.jar.get('cvp_refresh'), old);
  const current = b.jar.get('cvp_refresh');
  const graceRes = await fetch(`${url}/v1/auth/refresh`, { method: 'POST', headers: { origin: url, cookie: `cvp_refresh=${old}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(graceRes.status, 200);
  assert.match(graceRes.headers.getSetCookie().join(), new RegExp(`cvp_refresh=${current};`));
  // After the grace window the reused token signs the whole sign-in out.
  await new Promise(r => setTimeout(r, 300));
  const reuse = await fetch(`${url}/v1/auth/refresh`, { method: 'POST', headers: { origin: url, cookie: `cvp_refresh=${old}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(reuse.status, 401);
  const after = await fetch(`${url}/v1/auth/refresh`, { method: 'POST', headers: { origin: url, cookie: `cvp_refresh=${current}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(after.status, 401, '재사용 탐지 후 같은 로그인의 최신 토큰도 무효');
  await assert.rejects(sessions.verify(t1.accessToken), /로그아웃/);

  // A new sign-in and logout.
  const b2 = browser(url); b2.ns = ns.url;
  assert.equal(await b2.follow(`${url}/v1/auth/login`), '/#login=ok');
  const t2 = await (await b2.post('/v1/auth/refresh')).json();
  assert.equal((await b2.post('/v1/auth/logout')).status, 204);
  assert.equal((await b2.post('/v1/auth/refresh')).status, 401);
  await assert.rejects(sessions.verify(t2.accessToken));
});

test('Relay 로그인 세션: 재시작 후에도 같은 다음 토큰, 클라이언트 종류별 로그인 수 제한', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-relay-sessions-'));
  const secret = 'relay-session-secret-0123456789abcdef0123';
  const a = new RelaySessions(secret, { dataDir, maxFamiliesPerAccount: 2 });
  const first = a.issue('cuser1', 'cli');
  const rotated = a.refresh(first.refreshToken, 'cli');
  // The response was lost and the relay restarted: the retry gets the same successor.
  const b = new RelaySessions(secret, { dataDir, maxFamiliesPerAccount: 2 });
  assert.equal(b.refresh(first.refreshToken, 'cli').refreshToken, rotated.refreshToken);
  assert.equal((await b.verify(b.refresh(rotated.refreshToken, 'cli').accessToken)).accountId, 'ns:cuser1');
  // Browser sign-ins never push the CLI sign-in out; the oldest of the same type goes.
  const w1 = b.issue('cuser1', 'web'); b.issue('cuser1', 'web'); b.issue('cuser1', 'web');
  assert.throws(() => b.refresh(w1.refreshToken, 'web'), /만료/);
  assert.equal(b.issue('cuser2', 'cli').accountId, 'ns:cuser2');
  assert.throws(() => b.refresh(first.refreshToken, 'web'), /만료/, '다른 클라이언트 종류로는 갱신 불가');
});

test('NS Account 계정 연결: state·쿠키 검증, 거부·교환 실패, 설정 검증', async () => {
  const ns = await fakeNsAccount();
  const { url } = await startLinkedRelay(ns);
  // The callback must arrive in the browser that started the sign-in.
  const a = browser(url); a.ns = ns.url;
  const start = await a.get(`${url}/v1/auth/login`);
  const nsRes = await fetch(start.headers.get('location'), { redirect: 'manual' });
  const callback = nsRes.headers.get('location');
  assert.equal((await fetch(callback, { redirect: 'manual' })).status, 400, '로그인 쿠키 없는 콜백 거부');
  const forged = new URL(callback); forged.searchParams.set('state', `${Date.now().toString(36)}.${'A'.repeat(22)}.${'B'.repeat(32)}`);
  assert.equal((await a.get(forged.toString())).status, 400, '서명이 맞지 않는 state 거부');
  assert.equal((await a.get(callback)).headers.get('location'), '/#login=ok');
  assert.equal((await a.get(callback)).status, 400, 'state 재사용 거부');
  // Repeated logins do not pile up login cookies in one browser.
  const many = browser(url);
  for (let i = 0; i < 6; i++) await many.get(`${url}/v1/auth/login`);
  assert.ok([...many.jar.keys()].filter(k => k.startsWith('cvp_login_')).length <= 3);
  // Denied consent and a wrong service key.
  ns.deny = true;
  const d = browser(url); d.ns = ns.url;
  assert.equal(await d.follow(`${url}/v1/auth/login`), '/#login=denied');
  ns.deny = false;
  const bad = await startLinkedRelay(ns, { serviceKey: 'nsk_wrong_key_0123456789abcdef' });
  const w = browser(bad.url); w.ns = ns.url;
  assert.equal(await w.follow(`${bad.url}/v1/auth/login`), '/#login=failed');
  assert.equal((await fetch(`${bad.url}/v1/auth/config`)).status, 200);
  // PKCE off (NS Account without confidential PKCE): no challenge, no verifier.
  const before = ns.challenges;
  const plain = await startLinkedRelay(ns, { pkce: false });
  const p = browser(plain.url); p.ns = ns.url;
  assert.equal(await p.follow(`${plain.url}/v1/auth/login`), '/#login=ok');
  assert.equal(ns.challenges, before);
  assert.equal((await fetch(`${(await startRelay()).url}/v1/auth/config`)).status, 404, '계정 연결이 없는 Relay');

  const base = { CVP_NS_ACCOUNT_SERVICE_NAME: 'cvp-remote', CVP_NS_ACCOUNT_SERVICE_KEY: SERVICE_KEY, CVP_NS_ACCOUNT_BASE_URL: 'https://account.example', CVP_RELAY_PUBLIC_URL: 'https://relay.example', CVP_RELAY_SESSION_SECRET: 'x'.repeat(32) };
  const never = async () => { throw new Error('unused'); };
  assert.ok((await createRelayAuth(base, undefined, never)).endpoints);
  await assert.rejects(createRelayAuth({ ...base, CVP_NS_ACCOUNT_SERVICE_KEY: '' }, undefined, never), /서비스 키/);
  await assert.rejects(createRelayAuth({ ...base, CVP_RELAY_SESSION_SECRET: 'short' }, undefined, never), /32바이트/);
  await assert.rejects(createRelayAuth({ ...base, CVP_RELAY_PUBLIC_URL: 'http://relay.example' }, undefined, never), /https/);
  await assert.rejects(createRelayAuth({ ...base, CVP_RELAY_PUBLIC_URL: 'https://relay.example/remote' }, undefined, never), /경로/);
  await assert.rejects(createRelayAuth({ ...base, CVP_NS_ACCOUNT_PKCE: 'yes' }, undefined, never), /CVP_NS_ACCOUNT_PKCE/);
  assert.equal(nsAccountLinkConfig({ ...base, CVP_NS_ACCOUNT_PKCE: '1' }).pkce, true);
  assert.equal(nsAccountLinkConfig(base).pkce, false);
  assert.throws(() => nsAccountLinkConfig({ ...base, CVP_RELAY_PUBLIC_URL: 'http://127.0.0.1:8787', CVP_NS_ACCOUNT_PKCE: '1' }), /https/, 'loopback http 콜백에는 PKCE를 쓰지 않음');
  // CLI redirects only to the loopback listener's /callback on an IP literal.
  const cliLogin = (redirect) => fetch(`${url}/v1/auth/login?client=cli&redirect_uri=${encodeURIComponent(redirect)}&code_challenge=${'c'.repeat(43)}&state=${'s'.repeat(16)}`, { redirect: 'manual' }).then(r => r.status);
  assert.equal(await cliLogin('http://127.0.0.1:5000/callback'), 302);
  assert.equal(await cliLogin('http://[::1]:5000/callback'), 302);
  assert.equal(await cliLogin('http://localhost:5000/callback'), 400);
  assert.equal(await cliLogin('http://127.0.0.1:5000/other'), 400);
  assert.equal(await cliLogin('http://127.0.0.1/callback'), 400);
  await assert.rejects(createRelayAuth({ ...base, CVP_NS_ACCOUNT_ADAPTER: '/x.mjs' }, undefined, never), /함께 설정할 수 없습니다/);
  await assert.rejects(createRelayAuth({ ...base, CVP_RELAY_ENV: 'development' }, undefined, never), /운영 모드/);
});

test('NS Account 계정 연결: 호스트 CLI 로그인(PKCE) → 토큰 자동 갱신 → 같은 계정 기기 페어링, 로그아웃 후 재로그인 요구', async () => {
  const ns = await fakeNsAccount();
  const { url, sessions } = await startLinkedRelay(ns);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-remote-state-'));
  const b = browser(url); b.ns = ns.url;
  let loopback;
  const login = loginWithRelay(url, stateDir, () => undefined, { input: new (await import('node:stream')).PassThrough(), onUrl: (u) => { b.follow(u).then(l => { loopback = l; return fetch(l); }); } });
  const { accountId } = await login;
  assert.equal(accountId, `ns:${ns.user}`);
  assert.match(loopback, /^http:\/\/127\.0\.0\.1:\d+\/callback\?code=/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(accountSessionFile(stateDir)).mode & 0o777, 0o600);
  // The handoff code is single-use and bound to the PKCE verifier; browsers may not redeem it.
  const handoff = new URL(loopback).searchParams.get('code');
  assert.equal((await fetch(`${url}/v1/auth/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: handoff, code_verifier: 'x'.repeat(43) }) })).status, 400);
  assert.equal((await fetch(`${url}/v1/auth/token`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify({ code: handoff, code_verifier: 'x'.repeat(43) }) })).status, 403);

  const saved = JSON.parse(fs.readFileSync(accountSessionFile(stateDir), 'utf8')).refreshToken;
  const tokens = RelaySessionTokenSource.load(stateDir, url);
  assert.ok(tokens);
  assert.equal(RelaySessionTokenSource.load(stateDir, 'https://other-relay.example'), undefined);
  const access = await tokens.getToken();
  assert.equal((await sessions.verify(access)).accountId, `ns:${ns.user}`);
  assert.notEqual(JSON.parse(fs.readFileSync(accountSessionFile(stateDir), 'utf8')).refreshToken, saved, '회전된 갱신 토큰 저장');
  assert.equal(await tokens.getToken(), access, '만료 전에는 캐시');
  // A lost refresh response: the rotated-out token gets the same successor again within the grace window.
  const rotated = JSON.parse(fs.readFileSync(accountSessionFile(stateDir), 'utf8')).refreshToken;
  const again = await fetch(`${url}/v1/auth/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: saved }) });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).refreshToken, rotated);
  // A CLI refresh token is not accepted as a browser cookie.
  assert.equal((await fetch(`${url}/v1/auth/refresh`, { method: 'POST', headers: { origin: url, cookie: `cvp_refresh=${rotated}`, 'content-type': 'application/json' }, body: '{}' })).status, 401);

  // The host signs in with it; a device of the same account (web sign-in) pairs, another account cannot.
  const { host } = await startHost(url, { tokens, stateDir });
  assert.equal((await sessions.verify(access)).accountId, `ns:${ns.user}`);
  const offer = await host.pair();
  assert.equal(await b.follow(`${url}/v1/auth/login`), '/#login=ok');
  const deviceToken = (await (await b.post('/v1/auth/refresh')).json()).accessToken;
  const identity = await generateIdentity(false);
  const creds = await pairDevice({ link: parsePairingLink(offer.url), identity, name: 'ns-device', socket, token: deviceToken });
  assert.equal(creds.token, deviceToken);
  ns.user = 'cuser000000000000000002';
  const other = browser(url); other.ns = ns.url;
  assert.equal(await other.follow(`${url}/v1/auth/login`), '/#login=ok');
  const otherToken = (await (await other.post('/v1/auth/refresh')).json()).accessToken;
  const offer2 = await host.pair();
  await assert.rejects(pairDevice({ link: parsePairingLink(offer2.url), identity: await generateIdentity(false), name: 'x', socket, token: otherToken }));

  // Logout signs the host's sign-in out; the next refresh asks for a new login.
  assert.equal(await logoutFromRelay(stateDir), true);
  assert.ok(!fs.existsSync(accountSessionFile(stateDir)));
  tokens.invalidate();
  await assert.rejects(tokens.getToken(), (e) => e instanceof AccountReauthRequired);
});

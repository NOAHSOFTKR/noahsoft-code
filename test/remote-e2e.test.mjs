// Remote Control end to end: real cvp process → Claude Agent SDK → (Mock) Messages API,
// controlled from a remote client through the relay.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startMock } from './mock-server.mjs';
import { CLI, mockEnv, tempWorkspace, TEST_KEY } from './helpers.mjs';

process.env.CVP_RELAY_ENV = 'development';
const { RelayServer } = await import('../dist/remote/relay.js');
const { DevAccountAuth } = await import('../dist/remote/account.js');
const { RemoteClient, pairDevice, parsePairingLink } = await import('../dist/remote/shared/client.js');
const { generateIdentity } = await import('../dist/remote/shared/crypto.js');

const SECRET = 'e2e-dev-secret-0123456789abcdef0123456789abcdef';
const socket = (url) => new WebSocket(url);
let mock;
let relay;
let relayUrl;
const observed = [];
const children = [];

before(async () => {
  mock = await startMock({ inputTokens: 1000, outputTokens: 50 });
  relay = new RelayServer({ verifier: new DevAccountAuth(SECRET, { env: { CVP_RELAY_ENV: 'development' } }), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cvp-e2e-relay-')) });
  relay.observed = (d) => observed.push(d);
  ({ url: relayUrl } = await relay.listen(0));
});
after(async () => {
  for (const c of children) c.kill('SIGKILL');
  await relay.close();
  mock.server.closeAllConnections();
  mock.server.close();
});

async function waitFor(pred, ms = 20_000, label = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

function startCli(args, ws) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: ws.work,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...mockEnv(mock.url, ws.home), CVP_RELAY_ENV: 'development', CVP_RELAY_DEV_SECRET: SECRET, CVP_REMOTE_DEV_ACCOUNT: 'acct-e2e', CVP_REMOTE_RELAY_URL: relayUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => (out.stdout += d));
  child.stderr.on('data', (d) => (out.stderr += d));
  return { child, out };
}

async function connect(out) {
  const url = await waitFor(() => /(\S+#pair=\S+)/.exec(out.stdout)?.[1], 30_000, `pairing link\n${out.stdout}\n${out.stderr}`);
  const identity = await generateIdentity(false);
  const creds = await pairDevice({ link: parsePairingLink(url), identity, name: 'e2e', socket });
  const events = [];
  const client = new RemoteClient({ creds, identity, socket, clientName: 'e2e', requestTimeoutMs: 20_000, onSessionEvent: (e) => events.push(e) });
  const info = await client.connect();
  return { client, info, events };
}

test('cvp --auth api-key remote-control: 원격 프롬프트 → 실제 SDK 도구 호출 → 원격 승인 → 파일 기록', async () => {
  const ws = tempWorkspace();
  const { child, out } = startCli(['--auth', 'api-key', 'remote-control'], ws);
  const { client, info, events } = await connect(out);
  try {
    assert.equal(info.sessions.length, 1);
    const sid = info.sessions[0].sessionId;
    await client.subscribe(sid);
    await client.request('session.prompt', { sessionId: sid, text: 'WRITE_FILE' });
    const approval = await waitFor(() => events.find(e => e.event.kind === 'approval_requested')?.event.approval, 60_000, 'approval');
    assert.equal(approval.toolName, 'Write');
    assert.equal(fs.existsSync(path.join(ws.work, 'cvp-out.txt')), false);
    await client.request('approval.respond', { sessionId: sid, approvalId: approval.approvalId, nonce: approval.nonce, decision: 'allow' });
    await waitFor(() => events.some(e => e.event.kind === 'turn_end'), 60_000, 'turn end');
    assert.equal(fs.readFileSync(path.join(ws.work, 'cvp-out.txt'), 'utf8'), 'written by mock\n');
    const usage = await client.request('session.usage', { sessionId: sid });
    assert.ok(usage.sessionCostUsd > 0, '비용 집계');
    // The API key went to the model API only, never through the relay.
    const relayed = observed.join('\n');
    assert.ok(!relayed.includes(TEST_KEY));
    assert.ok(!relayed.includes('WRITE_FILE'));
    assert.ok(mock.log.some(r => r.headers['x-api-key'] === TEST_KEY));
  } finally {
    client.close();
    child.kill('SIGTERM');
    await new Promise(r => child.once('close', r));
  }
  // Clean shutdown persisted the session for the next start (Windows has no graceful SIGTERM).
  if (process.platform !== 'win32') assert.ok(fs.existsSync(path.join(ws.home, 'remote', 'host-state.json')));
});

test('cvp --remote(REPL 연결 세션): 원격 프롬프트 실행과 터미널·원격 승인 경쟁', async () => {
  const ws = tempWorkspace();
  const { child, out } = startCli(['--remote'], ws);
  const { client, info, events } = await connect(out);
  try {
    const attached = info.sessions.find(s => s.kind === 'attached');
    assert.ok(attached, '터미널 세션이 원격에 보임');
    await client.subscribe(attached.sessionId);
    await client.request('session.prompt', { sessionId: attached.sessionId, text: 'WRITE_FILE' });
    const approval = await waitFor(() => events.find(e => e.event.kind === 'approval_requested')?.event.approval, 60_000, 'approval');
    // A remote prompt sent now waits in the queue: it must never answer the terminal's question (e.g. 'a' = always).
    await client.request('session.prompt', { sessionId: attached.sessionId, text: 'a' });
    await new Promise(r => setTimeout(r, 700));
    assert.ok(!events.some(e => e.event.kind === 'approval_resolved'), '원격 프롬프트가 승인 질문에 답하지 않음');
    // A control character must not turn a prompt into a terminal command after input sanitizing.
    await assert.rejects(client.request('session.prompt', { sessionId: attached.sessionId, text: '\x01/mode bypass' }), (e) => e.code === 'bad_request');
    // The terminal answers first (deny); the remote allow must then be refused.
    child.stdin.write('n\n');
    await waitFor(() => events.some(e => e.event.kind === 'approval_resolved'), 20_000, 'resolved');
    const resolved = events.find(e => e.event.kind === 'approval_resolved').event;
    assert.equal(resolved.decision, 'deny');
    assert.equal(resolved.by, 'local-terminal');
    await assert.rejects(client.request('approval.respond', { sessionId: attached.sessionId, approvalId: approval.approvalId, nonce: approval.nonce, decision: 'allow' }), (e) => e.code === 'already_resolved');
    await waitFor(() => events.some(e => e.event.kind === 'turn_end'), 60_000, 'turn end');
    assert.equal(fs.existsSync(path.join(ws.work, 'cvp-out.txt')), false);
  } finally {
    client.close();
    child.stdin.end('/exit\n');
    await Promise.race([new Promise(r => child.once('close', r)), new Promise(r => setTimeout(r, 10_000))]);
    child.kill('SIGKILL');
  }
});

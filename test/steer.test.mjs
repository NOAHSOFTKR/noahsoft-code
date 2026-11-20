import { InteractiveInput } from '../dist/interactive-ui.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { AgentSession } from '../dist/agent.js';
import { CostTracker } from '../dist/cost.js';
import { PathGuard, newPermissionState } from '../dist/permissions.js';
import { mockEnv, tempWorkspace, TEST_KEY } from './helpers.mjs';
import { startMock } from './mock-server.mjs';

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const withTool of [true, false]) {
  test(`SDK Steer ${withTool ? 'folds between tool rounds' : 'settles in a follow-up turn when the first reply has no tools'}`, { timeout: 35_000 }, async () => {
    const started = gate();
    const release = gate();
    const mock = await startMock({
      beforeNoToolResponse: async () => {
        started.resolve();
        await release.promise;
      },
    });
    const ws = tempWorkspace();
    const env = { ...process.env };
    Object.assign(process.env, mockEnv(mock.url, ws.home));
    let output = '';
    const session = new AgentSession({
      apiKey: TEST_KEY,
      cwd: ws.work,
      model: 'claude-sonnet-5-5',
      tracker: new CostTracker(undefined, 5),
      guard: new PathGuard(ws.work),
      permState: newPermissionState('default'),
      sandbox: false,
      raw: true,
      out: text => { output += text; },
      ask: async () => {
        started.resolve();
        await release.promise;
        return 'y';
      },
    });
    try {
      assert.equal(session.steer('before startup'), false);
      const done = session.send(withTool ? 'WRITE_FILE' : 'STEER_NO_TOOL_ROOT');
      await Promise.race([started.promise, done.then(() => { throw new Error('first turn finished before the test gate'); })]);
      assert.equal(session.steer('/compact'), false);
      const ui = new InteractiveInput();
      ui.busy = () => session.busy;
      const receipts = [];
      ui.onSteer = (text, onReceipt) => session.steer(text, (id, status) => {
        receipts.push({ id, status });
        onReceipt(id, status);
      });
      let interrupted = false;
      ui.onInterruptPrompt = () => { interrupted = true; };
      ui.insert('STEER_TEST_INPUT');
      ui.key('', {return:true, ctrl:true});
      assert.equal(ui.draft, '');
      assert.deepEqual(ui.queue, []);
      assert.equal(interrupted, false);
      assert.equal(session.busy, true);
      assert.match(ui.transcript, /\[현재 턴 반영 대기\] STEER_TEST_INPUT/);
      await assert.rejects(session.send('not ready'), /아직 실행 중/);
      // Keep the initial operation in flight while the child reads the Steer message.
      await new Promise(resolve => setTimeout(resolve, 250));
      release.resolve();
      const outcome = await done;
      assert.equal(outcome.error, undefined, output);
      assert.doesNotMatch(output, /Steer #/);
      assert.match(ui.transcript, withTool
        ? /\[읽음 · 같은 턴\] STEER_TEST_INPUT/
        : /\[읽음 · 후속 턴\] STEER_TEST_INPUT/);
      assert.doesNotMatch(ui.transcript, /현재 턴 반영 대기/);
      assert.equal(ui.transcript.split('STEER_TEST_INPUT').length, 2);
      assert.deepEqual(receipts.map(receipt => receipt.status), ['pending', withTool ? 'same-turn' : 'follow-up']);
      assert.equal(receipts[0].id, receipts[1].id);
      assert.equal(outcome.result?.user_message_uuids?.length, withTool ? 2 : 1);
      const payloads = mock.log.map(entry => JSON.stringify(entry.body?.messages ?? []));
      assert.ok(payloads.some(payload => payload.includes('STEER_TEST_INPUT')));
      assert.ok(payloads.every(payload => !/다음 턴 대기 중|현재 턴 반영 대기|읽음 ·|처리 미확인/.test(payload)));
      assert.equal(session.busy, false);
      assert.equal(session.steer('after completion'), false);
    } finally {
      release.resolve();
      await session.close();
      mock.server.closeAllConnections();
      mock.server.close();
      process.env = env;
      const root = ws.base;
      if (root.startsWith(process.env.TEMP + '\\') || root.startsWith(process.env.TMPDIR + '/')) rmSync(root, { recursive: true, force: true });
    }
  });
}


test('mock next model call reports read and creation cache tokens with and without Steer', { timeout: 35_000 }, async t => {
  const cacheReadTokens = 327;
  const cacheWriteTokens = 41;
  const measurements = [];
  for (const withSteer of [false, true]) {
    const mock = await startMock({ cacheReadTokens, cacheWriteTokens });
    const ws = tempWorkspace();
    const env = { ...process.env };
    Object.assign(process.env, mockEnv(mock.url, ws.home));
    const tracker = new CostTracker(undefined, 5);
    const session = new AgentSession({
      apiKey: TEST_KEY, cwd: ws.work, model: 'claude-sonnet-5-5', tracker,
      guard: new PathGuard(ws.work), permState: newPermissionState('default'),
      sandbox: false, raw: true, out: () => {},
      ask: async () => {
        if (withSteer) {
          assert.equal(session.steer('STEER_TEST_INPUT'), true);
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        return 'y';
      },
    });
    try {
      const outcome = await session.send('WRITE_FILE');
      assert.equal(outcome.error, undefined);
      assert.equal(tracker.ledger.requests.length, 2);
      const [, next] = tracker.ledger.requests;
      measurements.push({ read: next.cacheReadTokens, creation: next.cacheWriteTokens });
      const requests = mock.log.filter(entry => Array.isArray(entry.body?.messages));
      assert.equal(requests.length, 2);
      assert.equal(JSON.stringify(requests[1].body.messages).includes('STEER_TEST_INPUT'), withSteer);
    } finally {
      await session.close();
      mock.server.closeAllConnections();
      mock.server.close();
      process.env = env;
      rmSync(ws.base, { recursive: true, force: true });
    }
  }
  assert.deepEqual(measurements, [
    { read: cacheReadTokens, creation: cacheWriteTokens },
    { read: cacheReadTokens, creation: cacheWriteTokens },
  ]);
  t.diagnostic(`Mock fixture only (not a provider cache measurement): without Steer ${JSON.stringify(measurements[0])}; with Steer ${JSON.stringify(measurements[1])}`);
});

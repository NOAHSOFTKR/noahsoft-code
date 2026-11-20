import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { InteractiveInput } from '../dist/interactive-ui.js';
import { AgentSession } from '../dist/agent.js';
import { CostTracker } from '../dist/cost.js';
import { PathGuard, newPermissionState } from '../dist/permissions.js';
import { resolveConfig, setConfigValue, unsetConfigValue } from '../dist/config.js';
import { runRepl } from '../dist/repl.js';
import { startMock } from './mock-server.mjs';
import { mockEnv, runCli, tempWorkspace, TEST_KEY } from './helpers.mjs';

const enter = { return: true }, shiftEnter = { return: true, shift: true }, escape = { escape: true };

test('Esc stops only the running turn and never sends, clears, or answers anything', async () => {
  const ui = new InteractiveInput();
  let interrupts = 0, busy = false;
  ui.onInterruptPrompt = () => interrupts++;
  ui.busy = () => busy;

  ui.insert('idle draft'); ui.key('', escape);
  assert.equal(interrupts, 0, 'idle Esc does nothing');
  assert.equal(ui.draft, 'idle draft');

  busy = true;
  ui.key('', { ...escape, eventType: 'repeat' });
  assert.equal(interrupts, 0, 'a held Esc does not repeat the interrupt');
  ui.key('', escape);
  assert.equal(interrupts, 1);
  assert.equal(ui.draft, 'idle draft', 'the draft survives the interrupt');
  assert.deepEqual(ui.queue, []);

  // Enter while busy queues without interrupting; Shift+Enter is a newline.
  ui.key('', enter);
  ui.insert('second'); ui.key('', shiftEnter); ui.insert('line'); ui.key('', enter);
  assert.equal(interrupts, 1);
  assert.deepEqual(ui.queue, ['idle draft', 'second\nline']);

  // Esc belongs to the innermost open element first.
  ui.key('', { upArrow: true });
  assert.equal(ui.editingQueuedRequest, true);
  ui.key('', escape);
  assert.equal(ui.editingQueuedRequest, false);
  assert.equal(interrupts, 1, 'Esc cancelled the queue edit instead of interrupting');
  assert.deepEqual(ui.queue, ['idle draft', 'second\nline']);
  ui.key('q', { meta: true });
  assert.ok(ui.queueSelection);
  ui.key('', escape);
  assert.equal(ui.queueSelection, undefined);
  ui.insert('/he');
  assert.ok(ui.commandPalette);
  ui.key('', escape);
  assert.equal(interrupts, 1, 'Esc closed the palette');
  ui.key('', escape);
  assert.equal(interrupts, 2, 'the next Esc interrupts');
  assert.equal(ui.draft, '/he');

  const approval = ui.ask('allow?');
  ui.key('', escape);
  assert.equal(interrupts, 2, 'Esc neither interrupts nor answers an open approval');
  assert.ok(ui.question);
  ui.insert('n'); ui.key('', enter);
  assert.equal(await approval, 'n');

  ui.escInterrupt = false;
  ui.key('', escape);
  assert.equal(interrupts, 2, 'the legacy keymap leaves Esc inert');
  ui.close();
});

test('Hangul input edits by syllable and never collides with shortcuts', async () => {
  const ui = new InteractiveInput();
  let interrupts = 0, steers = 0;
  ui.busy = () => true;
  ui.onInterruptPrompt = () => interrupts++;
  ui.onSteer = () => { steers++; return true; };
  // A terminal delivers committed IME text as ordinary input, one or more syllables at a time.
  for (const chunk of ['한', '글 ', '입력', ' 테스트']) ui.key(chunk, {});
  assert.equal(ui.draft, '한글 입력 테스트');
  ui.key('', { backspace: true });
  assert.equal(ui.draft, '한글 입력 테스');
  ui.key('', { leftArrow: true }); ui.key('', { leftArrow: true }); ui.key('가', {});
  assert.equal(ui.draft, '한글 입력 가테스');
  // With the IME in Korean mode, Alt+S / Alt+Q arrive as jamo. They must not steer, open the queue, or be typed.
  for (const jamo of ['ㄴ', 'ㅂ', 'ㅇ', 'ㅡ', 'ㅔ']) ui.key(jamo, { meta: true });
  ui.key('ㄱ', { ctrl: true });
  assert.equal(ui.draft, '한글 입력 가테스');
  assert.equal(steers, 0);
  assert.equal(ui.queueSelection, undefined);
  ui.key('', { end: true }); ui.key('', shiftEnter); ui.key('둘째 줄', {});
  ui.key('', enter);
  assert.deepEqual(ui.queue, ['한글 입력 가테스\n둘째 줄']);
  assert.equal(interrupts, 0);
  // Pasted Hangul never sends on its own, even with embedded newlines.
  ui.insert('붙여넣기\n두 줄\n', true);
  assert.equal(ui.draft, '붙여넣기\n두 줄\n');
  assert.equal(ui.queue.length, 1);
  ui.close();
});

test('legacy keymap restores the previous layout and individual keys still win', () => {
  const saved = process.env.CVP_HOME, ws = tempWorkspace(); process.env.CVP_HOME = ws.home;
  const layout = () => { const cfg = resolveConfig({}); return [cfg.keymap, cfg.enterAction, cfg.ctrlEnterAction, cfg.shiftEnterAction]; };
  try {
    assert.deepEqual(layout(), ['default', 'queue', 'steer', 'newline']);
    assert.equal(resolveConfig({}).turnDetails, false);
    setConfigValue('keymap', 'legacy');
    assert.deepEqual(layout(), ['legacy', 'newline', 'queue', 'interrupt']);
    setConfigValue('ctrlEnterAction', 'steer');
    assert.deepEqual(layout(), ['legacy', 'newline', 'steer', 'interrupt']);
    assert.throws(() => setConfigValue('keymap', 'vim'), /default 또는 legacy/);
    // Under legacy only Ctrl/Shift+Enter send, so neither may be turned into the last newline.
    setConfigValue('shiftEnterAction', 'newline');
    assert.throws(() => setConfigValue('ctrlEnterAction', 'newline'), /적어도 하나/);
    unsetConfigValue('ctrlEnterAction');
    // Enter=newline and Shift+Enter=newline are fine in the default keymap, but not once legacy makes Enter a newline too.
    setConfigValue('keymap', 'default');
    setConfigValue('ctrlEnterAction', 'newline');
    assert.throws(() => setConfigValue('keymap', 'legacy'), /적어도 하나/);
    assert.deepEqual(layout(), ['default', 'queue', 'newline', 'newline'], 'a rejected keymap is not saved');
    setConfigValue('turnDetails', 'true');
    assert.equal(resolveConfig({}).turnDetails, true);
    assert.throws(() => setConfigValue('turnDetails', '1'), /true 또는 false/);
  } finally {
    if (saved === undefined) delete process.env.CVP_HOME; else process.env.CVP_HOME = saved;
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('an unconfirmed Steer keeps the session open and is told apart from a failed one', async () => {
  const saved = process.env.CVP_HOME, ws = tempWorkspace(); process.env.CVP_HOME = ws.home;
  let output = '', closed = false;
  const session = new AgentSession({
    apiKey: TEST_KEY, cwd: ws.work, model: 'claude-sonnet-5-5', tracker: new CostTracker(undefined, 5),
    guard: new PathGuard(ws.work), permState: newPermissionState('default'), sandbox: false, raw: true,
    out: text => { output += text; }, ask: async () => 'n', steerConfirmMs: 40,
  });
  // The SDK stream is replaced by a stub so the result messages can be ordered exactly.
  session.q = { interrupt: async () => {}, close() { closed = true; }, getContextUsage: async () => { throw new Error('unavailable'); } };
  const result = ids => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'stub-session',
    total_cost_usd: 0, modelUsage: {}, duration_ms: 1, user_message_uuids: ids, queued_turn_count: 0 });
  const ui = new InteractiveInput();
  ui.busy = () => session.busy;
  const receipts = [];
  ui.onSteer = (text, onReceipt) => session.steer(text, (id, status) => { receipts.push([id, status]); onReceipt(id, status); });
  try {
    const first = session.send('root request');
    ui.insert('STEER_LATE'); ui.key('', { return: true, ctrl: true });
    assert.match(ui.transcript, /\[현재 턴 반영 대기\] STEER_LATE/);
    // The root turn ends and nothing ever mentions the Steer message.
    await session.handleResult(result([session.pending.id]));
    const outcome = await first;
    assert.equal(outcome.error, undefined, 'the timeout is not reported as a turn failure');
    assert.equal(session.dead, undefined, 'the session stays usable');
    assert.equal(closed, false, 'the SDK stream is not closed');
    assert.equal(session.busy, false);
    assert.match(output, /세션은 유지돼요/);
    assert.match(ui.transcript, /\[처리 미확인\] STEER_LATE/);
    assert.deepEqual(receipts.map(([, status]) => status), ['pending', 'unconfirmed']);

    // A result that arrives after the timeout still settles the same row.
    await session.handleResult(result([receipts[0][0]]));
    assert.deepEqual(receipts.map(([, status]) => status), ['pending', 'unconfirmed', 'follow-up']);
    assert.match(ui.transcript, /\[읽음 · 후속 턴\] STEER_LATE/);
    assert.doesNotMatch(ui.transcript, /처리 미확인/);

    // The same session accepts the next request, and a Steer lost to a dead session is marked failed.
    const second = session.send('next request');
    ui.insert('STEER_LOST'); ui.key('', { return: true, ctrl: true });
    session.dead = '세션 프로세스가 종료되었습니다.';
    session.finishTurn({ turnCostUsd: 0, error: session.dead });
    assert.match((await second).error, /종료/);
    assert.equal(receipts.at(-1)[1], 'failed');
    assert.match(ui.transcript, /\[전달 실패\] STEER_LOST/);
    assert.doesNotMatch(ui.transcript, /\[처리 미확인\] STEER_LOST/);
  } finally {
    ui.close();
    await session.close();
    if (saved === undefined) delete process.env.CVP_HOME; else process.env.CVP_HOME = saved;
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

function fakeTty() {
  const input = new PassThrough(); input.isTTY = true; input.isRaw = false; input.setRawMode = mode => { input.isRaw = mode; return input; };
  const output = new PassThrough(); output.isTTY = true; output.columns = 110; output.rows = 32;
  const state = { input, output, screen: '' };
  output.on('data', data => { state.screen += data; });
  const oldInput = Object.getOwnPropertyDescriptor(process, 'stdin'), oldOutput = Object.getOwnPropertyDescriptor(process, 'stdout');
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  Object.defineProperty(process, 'stdout', { configurable: true, value: output });
  state.restore = () => { Object.defineProperty(process, 'stdin', oldInput); Object.defineProperty(process, 'stdout', oldOutput); };
  state.waitFor = async (check, label) => {
    const until = Date.now() + 20000;
    while (!check()) {
      if (Date.now() > until) throw new Error(`${label} timeout: ${state.screen.slice(-1500)}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  state.type = async (text, key = '\r') => { input.write(text); await new Promise(resolve => setTimeout(resolve, 40)); input.write(key); };
  return state;
}

for (const [name, escapeKey, env] of [['legacy Esc byte', '\x1b', {}], ['Windows Terminal kitty Esc', '\x1b[27u', { WT_SESSION: 'test-session' }]]) {
  test(`E2E ${name}: queue, recall, edit and resend while busy, then Esc interrupts and the session continues`,
    { skip: env.WT_SESSION && process.platform !== 'win32' }, async () => {
    const mock = await startMock(), ws = tempWorkspace(), saved = { ...process.env };
    Object.assign(process.env, mockEnv(mock.url, ws.home), { TERM: 'xterm-256color' });
    delete process.env.WT_SESSION;
    Object.assign(process.env, env);
    const tty = fakeTty();
    const sent = () => mock.log.filter(entry => entry.body?.messages).map(entry => entry.body.messages.findLast(message => message.role === 'user')?.content)
      .map(content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text).join('\n') : '');
    let running;
    try {
      const cfg = resolveConfig({ model: 'claude-sonnet-5-5', cwd: ws.work, budget: 5 });
      assert.deepEqual([cfg.enterAction, cfg.shiftEnterAction], ['queue', 'newline']);
      running = runRepl({ apiKey: TEST_KEY, cfg, model: cfg.model, raw: true });
      await tty.waitFor(() => tty.screen.includes('> '), 'startup');

      // Plain Enter sends.
      await tty.type('BANANA SLOW');
      await tty.waitFor(() => sent().some(text => text.includes('BANANA SLOW')), 'first send');
      await tty.waitFor(() => tty.screen.includes('Esc 중단'), 'busy header');

      // Enter while busy queues without interrupting, and the request is listed next to the input.
      await tty.type('QUEUED_NEXT');
      await tty.waitFor(() => tty.screen.includes('[다음 턴 대기 중] QUEUED_NEXT') && tty.screen.includes('대기 1개'), 'queued');
      assert.ok(!sent().some(text => text.includes('QUEUED_NEXT')), 'a queued request is not sent while the turn runs');
      assert.doesNotMatch(tty.screen, /실행 중단 요청됨/);

      // Empty Up recalls the last queued request for editing.
      tty.input.write('\x1b[A');
      await tty.waitFor(() => tty.screen.includes('대기 요청 편집'), 'recall');
      await tty.type('_EDITED');
      await tty.waitFor(() => tty.screen.includes('[다음 턴 대기 중] QUEUED_NEXT_EDITED'), 'edited');
      assert.ok(!sent().some(text => text.includes('QUEUED_NEXT')));

      // Esc interrupts the running turn. The queue then drains with the edited text, in the same session.
      tty.input.write(escapeKey);
      await tty.waitFor(() => tty.screen.includes('사용자가 실행을 중단했습니다'), 'interrupt');
      await tty.waitFor(() => sent().some(text => text.includes('QUEUED_NEXT_EDITED')), 'queued request sent after interrupt');
      await tty.waitFor(() => tty.screen.includes('follow-up complete'), 'queued reply');
      assert.equal(sent().filter(text => text.includes('QUEUED_NEXT')).length, sent().filter(text => text.includes('QUEUED_NEXT_EDITED')).length, 'only the edited text was sent');

      await tty.type('RECALL');
      await tty.waitFor(() => tty.screen.includes('기억: BANANA 발견'), 'same conversation after interrupt');
      assert.doesNotMatch(tty.screen, /세션이 종료되었습니다/);
      assert.equal(new Set(mock.log.map(entry => entry.body?.metadata?.user_id).filter(Boolean)).size <= 1, true);

      // The per-turn footer is a single line unless turnDetails is on.
      assert.match(tty.screen, /─ 이번 턴 \$[\d.]+ · 누적 \$[\d.]+ \/ \$5\.0000/);
      assert.doesNotMatch(tty.screen, /AutoCompact:|마지막 요청 in/);

      await tty.type('/exit');
      await running;
    } finally {
      tty.input.write('\x04'); tty.input.end();
      if (running) await Promise.race([running.catch(() => {}), new Promise((_, reject) => setTimeout(() => reject(new Error('REPL did not close')), 5000))]);
      tty.restore(); process.env = saved;
      mock.server.closeAllConnections(); mock.server.close();
    }
  });
}

test('E2E legacy keymap: Enter is a newline, Ctrl+Enter sends, and Esc leaves the turn running', async () => {
  const mock = await startMock(), ws = tempWorkspace(), saved = { ...process.env };
  Object.assign(process.env, mockEnv(mock.url, ws.home), { TERM: 'xterm-256color' });
  delete process.env.WT_SESSION;
  const tty = fakeTty();
  const bodies = () => JSON.stringify(mock.log.map(entry => entry.body?.messages ?? []));
  let running;
  try {
    const cfg = resolveConfig({ model: 'claude-sonnet-5-5', cwd: ws.work, budget: 5 });
    running = runRepl({ apiKey: TEST_KEY, cfg, model: cfg.model, raw: true });
    await tty.waitFor(() => tty.screen.includes('> '), 'startup');
    // Switch at runtime, exactly as a user would.
    await tty.type('/config set keymap legacy');
    await tty.waitFor(() => tty.screen.includes('설정 저장 및 적용 · keymap = legacy'), 'keymap saved');
    assert.deepEqual([cfg.enterAction, cfg.ctrlEnterAction, cfg.shiftEnterAction], ['newline', 'queue', 'interrupt']);
    assert.equal(JSON.parse(fs.readFileSync(ws.home + '/config.json', 'utf8')).keymap, 'legacy');

    await tty.type('LEGACY', '\r');
    await tty.type('SLOW', '\x1b[13;5u');
    await tty.waitFor(() => bodies().includes('LEGACY\\nSLOW'), 'Ctrl+Enter sent the two-line prompt');
    tty.input.write('\x1b');
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.doesNotMatch(tty.screen, /실행 중단 요청됨/, 'Esc does not interrupt in the legacy keymap');
    tty.input.write('\x03');
    await tty.waitFor(() => tty.screen.includes('사용자가 실행을 중단했습니다'), 'Ctrl+C interrupt');
    await tty.type('/exit', '\x1b[13;5u');
    await running;
  } finally {
    tty.input.write('\x04'); tty.input.end();
    if (running) await Promise.race([running.catch(() => {}), new Promise((_, reject) => setTimeout(() => reject(new Error('REPL did not close')), 5000))]);
    tty.restore(); process.env = saved;
    mock.server.closeAllConnections(); mock.server.close();
  }
});

test('E2E budget: the hard limit blocks, shows how to recover, and /budget resumes the same conversation', async () => {
  const mock = await startMock(), ws = tempWorkspace();
  try {
    const env = mockEnv(mock.url, ws.home, { CVP_MAX_SESSION_COST_USD: '0.003' });
    const result = await runCli([], { cwd: ws.work, env, stdin: 'BANANA\n둘\n셋\n/budget\n/budget nope\n/budget 1\nRECALL\n/exit\n' });
    assert.equal(result.code, 0, result.stderr);
    const [before, after] = result.stdout.split('예산 한도를 $1.0000 로 변경했습니다');
    assert.ok(after !== undefined, result.stdout);
    assert.match(before, /추가 요청을 차단합니다/, 'the limit still blocks');
    assert.match(before, /이 세션 한도 변경: \/budget <USD> \(대화 유지\) · 기본값 저장: cvp config set budget <USD> · 새 세션: \/clear/);
    assert.match(before, /세션 예산: \$[\d.]+ 사용 \/ 한도 \$0\.0030/);
    assert.match(before, /사용법: \/budget <0 이상의 USD 금액>/);
    assert.match(after, /대화는 그대로 이어집니다/);
    assert.match(after, /기억: BANANA 발견/, 'the conversation continues after raising the limit');
    assert.doesNotMatch(after, /추가 요청을 차단합니다/);

    const print = await runCli(['-p', 'x', '--budget', '0'], { cwd: ws.work, env });
    assert.equal(print.code, 6);
    assert.match(print.stderr, /--budget <USD>.*cvp config set budget <USD>/);
  } finally {
    mock.server.closeAllConnections(); mock.server.close();
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('Tab completes /config and /setting one token at a time: set, key, value', async () => {
  const ui = new InteractiveInput();
  const tab = { tab: true };
  const labels = () => ui.commandPalette.choices.map(choice => choice.value);
  ui.insert('/conf'); ui.key('', tab);
  assert.equal(ui.draft, '/config ');
  assert.deepEqual(labels(), ['set']);
  ui.key('', tab);
  assert.equal(ui.draft, '/config set ');
  assert.deepEqual(labels(), ['keymap', 'enterAction', 'ctrlEnterAction', 'shiftEnterAction', 'slashEnterSubmit', 'steerEnabled', 'interruptKey', 'turnDetails']);
  // Prefix matches come first, then substring matches; case does not matter.
  ui.insert('ENTER');
  assert.deepEqual(labels(), ['enterAction', 'ctrlEnterAction', 'shiftEnterAction', 'slashEnterSubmit']);
  ui.key('', { downArrow: true }); ui.key('', tab);
  assert.equal(ui.draft, '/config set ctrlEnterAction ');
  assert.deepEqual(labels(), ['newline', 'queue', 'interrupt', 'steer']);
  ui.insert('q'); ui.key('', tab);
  assert.equal(ui.draft, '/config set ctrlEnterAction queue');
  assert.deepEqual(ui.queue, [], 'Tab never submits');
  let received;
  ui.onConfigCommand = arg => { received = arg; };
  ui.key('', enter);
  assert.equal(received, 'set ctrlEnterAction queue');
  assert.equal(ui.draft, '');

  // Enter on an unfinished command fills the next token instead of running it.
  ui.insert('/setting set turn'); ui.key('', enter);
  assert.equal(ui.draft, '/setting set turnDetails ');
  assert.deepEqual(labels(), ['true', 'false']);
  ui.key('', { downArrow: true }); ui.key('', enter);
  assert.equal(received, 'set turnDetails false');

  // Nothing is offered for unknown keys or extra tokens, and typed text is submitted untouched.
  ui.insert('/config set nope ');
  assert.deepEqual(labels(), []);
  ui.key('', tab);
  assert.equal(ui.draft, '/config set nope ');
  ui.insert('x y');
  assert.deepEqual(labels(), []);
  ui.key('', enter);
  assert.equal(received, 'set nope x y');
  ui.close();
});

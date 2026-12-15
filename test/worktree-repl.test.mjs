import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mockEnv, runCli, tempWorkspace } from './helpers.mjs';
import { startMock } from './mock-server.mjs';

test('turn summary isolates a new file from existing changes and /diff shows both', async () => {
  const ws = tempWorkspace();
  const mock = await startMock();
  try {
    execFileSync('git', ['init', '-q'], { cwd: ws.work });
    const result = await runCli(['--permission-mode', 'acceptEdits'], {
      cwd: ws.work,
      env: mockEnv(mock.url, ws.home),
      stdin: 'WRITE_FILE\n/diff turn 1\n/review turn 1\n/diff\n/exit\n',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /변경 파일 1개 · 관찰된 명령 실행 결과 없음\s+"cvp-out.txt"\s+패치 \/diff turn 1/);
    const reviewRequest = mock.log.find(entry => JSON.stringify(entry).includes('Review the following diff'));
    assert.ok(reviewRequest);
    assert.match(JSON.stringify(reviewRequest.body.messages), /written by mock/);
    assert.deepEqual(reviewRequest.body.tools ?? [], []);
    assert.doesNotMatch(JSON.stringify(reviewRequest.body.messages), /현재 plan/);
    const turn = result.stdout.split('턴 1 변경')[1].split('미추적 파일')[0];
    assert.match(turn, /cvp-out\.txt/);
    assert.match(turn, /\+written by mock/);
    assert.doesNotMatch(turn, /README\.md/);
    assert.match(result.stdout, /미추적 파일 \(내용 제외\)[\s\S]*README\.md[\s\S]*cvp-out\.txt/);
  } finally {
    mock.server.closeAllConnections();
    mock.server.close();
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('turn checks display observed shell success and failure output', async () => {
  const ws = tempWorkspace();
  const mock = await startMock();
  try {
    const result = await runCli(['--permission-mode', 'bypass'], {
      cwd: ws.work,
      env: mockEnv(mock.url, ws.home),
      stdin: 'RUN_BASH\n/checks turn 1\nRUN_COMMAND_EVIDENCE_FAIL\n/checks turn 2\n/exit\n',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\[성공.*\] echo hello-cvp\s+hello-cvp/);
    assert.match(result.stdout, /\[실패.*\] echo test-failed; exit 7[\s\S]*test-failed/);
  } finally {
    mock.server.closeAllConnections();
    mock.server.close();
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

test('resumed session restores matching patch and failed output and continues numbering', async () => {
  const ws = tempWorkspace();
  const mock = await startMock();
  const options = { cwd: ws.work, env: mockEnv(mock.url, ws.home) };
  try {
    execFileSync('git', ['init', '-q'], { cwd: ws.work });
    const first = await runCli(['--permission-mode', 'bypass'], {
      ...options,
      stdin: 'RUN_TURN_HISTORY_FAIL\n/exit\n',
    });
    assert.equal(first.code, 0, first.stderr);
    const id = first.stdout.match(/세션 ID: ([\w-]+)/)?.[1];
    assert.ok(id, first.stdout);
    assert.match(first.stdout, /실패 출력 \/checks failed turn 1/);

    const continued = await runCli(['--continue'], { ...options, stdin: '/checks failed\n/exit\n' });
    assert.equal(continued.code, 0, continued.stderr);
    assert.match(continued.stdout, /턴 1 · 관찰된 명령 1개 · 성공 0 · 실패 1/);

    const resumed = await runCli(['--resume', id, '--permission-mode', 'bypass'], {
      ...options,
      stdin: `/diff turn\n/checks failed turn 1\n/review turn 1\nRUN_BASH\n/checks turn 2\n/clear\n/checks turn 1\n/resume ${id}\n/checks turn 2\n/exit\n`,
    });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /턴 1 변경[\s\S]*\+history-patch/);
    assert.match(resumed.stdout, /\[실패[^\]]*\] echo history-patch[^\n]*\n[\s\S]*history-failure/);
    assert.match(resumed.stdout, /턴 2 · 관찰된 명령 1개 · 성공 1/);
    assert.match(resumed.stdout, /해당 턴의 명령 결과 기록이 없어요[\s\S]*턴 2 · 관찰된 명령 1개 · 성공 1/);
    const review = mock.log.find(entry => JSON.stringify(entry.body?.messages).includes('Recorded failed commands'));
    assert.ok(review);
    assert.match(JSON.stringify(review.body.messages), /\+history-patch/);
    assert.match(JSON.stringify(review.body.messages), /"output\\+":.*history-failure/);
    assert.deepEqual(review.body.tools ?? [], []);
  } finally {
    mock.server.closeAllConnections();
    mock.server.close();
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

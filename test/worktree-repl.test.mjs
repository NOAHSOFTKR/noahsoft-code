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

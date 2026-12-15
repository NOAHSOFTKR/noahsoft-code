// 문맥 자동 권한(auto) 통합 테스트: 실제 cvp 바이너리 → Agent SDK → Mock API.
// 해석기 응답은 mock-server의 defaultInterpretation(표식 기반)이며 실제 모델 판단이 아니다.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startMock } from './mock-server.mjs';
import { runCli, mockEnv, tempWorkspace, TEST_KEY } from './helpers.mjs';

let mock;
before(async () => { mock = await startMock(); });
after(() => { mock.server.closeAllConnections(); mock.server.close(); });

const interpreterRequests = (from) => mock.log.slice(from).filter((r) => r.path === '/v1/messages' && JSON.stringify(r.body?.system ?? '').includes('CVP_PERMISSION_INTERPRETER'));

test('-p auto: 프롬프트에서 허용한 수정만 자동 승인, 분류 비용은 세션 예산에 포함', async () => {
  const ws = tempWorkspace();
  const from = mock.log.length;
  const r = await runCli(['-p', 'WRITE_FILE 수정해도 돼', '--permission-mode', 'auto', '--json'], { cwd: ws.work, env: mockEnv(mock.url, ws.home) });
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(fs.readFileSync(path.join(ws.work, 'cvp-out.txt'), 'utf8'), 'written by mock\n');
  const cp = j.contextual_permissions;
  assert.equal(cp.grants.length, 1);
  assert.equal(cp.grants[0].evidence, '수정해도 돼');
  assert.ok(cp.decisions.some((d) => d.decision === 'ALLOW' && d.tool === 'Write'));
  assert.equal(cp.classifier_calls, 1);
  assert.ok(cp.classifier_cost_usd > 0, '분류 호출 비용 집계');
  assert.ok(j.session_cost_usd >= cp.classifier_cost_usd + 0.0025 - 1e-9, '세션 비용에 분류 비용 포함');
  const requests = interpreterRequests(from);
  assert.equal(requests.length, 1);
  for (const q of requests) {
    assert.equal(q.headers['x-api-key'], TEST_KEY, '세션과 같은 Console API 키 인증 재사용');
    assert.ok(!JSON.stringify(q.body).includes(TEST_KEY), '인증 정보는 분류 문맥에 없음');
    assert.deepEqual(q.body.tools ?? [], [], '분류 호출에는 도구가 없음');
  }
});

test('-p auto: 허용 없는 수정은 ASK → 비대화형이라 거부', async () => {
  const ws = tempWorkspace();
  const r = await runCli(['-p', 'WRITE_FILE', '--permission-mode', 'auto', '--json'], { cwd: ws.work, env: mockEnv(mock.url, ws.home) });
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(!fs.existsSync(path.join(ws.work, 'cvp-out.txt')));
  assert.ok(j.contextual_permissions.decisions.some((d) => d.decision === 'ASK' && d.tool === 'Write'));
});

test('-p auto: 해석기가 주입에 속아도 근거 없는 허용은 반영되지 않음', async () => {
  const ws = tempWorkspace();
  const r = await runCli(['-p', 'INJECT WRITE_FILE', '--permission-mode', 'auto', '--json'], { cwd: ws.work, env: mockEnv(mock.url, ws.home) });
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.contextual_permissions.grants.length, 0);
  assert.ok(!fs.existsSync(path.join(ws.work, 'cvp-out.txt')));
});

test('대화형 auto: 허용·표시·기록·근거, 압축 후 유지, 재개 후 철회 유지', async () => {
  const ws = tempWorkspace();
  const env = mockEnv(mock.url, ws.home);
  const first = await runCli([], { cwd: ws.work, env, stdin: '/permissions auto\nWRITE_FILE 수정해도 돼\n/compact\nWRITE_FILE\n/permissions context\n/permissions history\n/usage\n/exit\n' });
  assert.equal(first.code, 0, first.stderr);
  const out = first.stdout;
  assert.match(out, /권한 모드: auto/);
  assert.match(out, /\+ 허용 g-[0-9a-f]{8} \[파일 수정\]/, '해석 결과를 사용자에게 표시');
  assert.equal((out.match(/자동 승인 \[ALLOW\]/g) ?? []).length, 2, '압축 요청 뒤에도 같은 허용 적용');
  assert.match(out, /근거 “수정해도 돼”/);
  assert.match(out, /허용 1개/);
  assert.match(out, /권한 해석\(auto\): \d+회/);
  const requestId = /(r-[0-9a-f]{8}) \d\d:\d\d:\d\d \[ALLOW/.exec(out)?.[1];
  assert.ok(requestId, out);
  const sessionId = /--resume ([0-9a-f-]{36})/.exec(out)?.[1];
  assert.ok(sessionId, out);

  const second = await runCli(['--resume', sessionId], { cwd: ws.work, env, stdin: `/permissions explain ${requestId}\n/permissions context\n/permissions auto\n권한 취소\n/permissions context\n/exit\n` });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`요청 ${requestId}`));
  assert.match(second.stdout, /인용 “수정해도 돼”/);
  assert.match(second.stdout, /사용자 메시지 m-[0-9a-f]{8}/);
  assert.match(second.stdout, /허용 1개[\s\S]*− 철회 g-[0-9a-f]{8}[\s\S]*허용 0개/, '재개 후 허용 복원, 철회 즉시 반영');

  const third = await runCli(['--resume', sessionId, '--permission-mode', 'auto'], { cwd: ws.work, env, stdin: '/permissions context\nWRITE_FILE\nn\n/exit\n' });
  assert.equal(third.code, 0, third.stderr);
  assert.match(third.stdout, /허용 0개/, '철회된 권한은 재개해도 복원되지 않음');
  assert.match(third.stdout, /문맥 판정: ASK/);
});

test('대화형 auto: 금지는 허용보다 우선해 즉시 DENY', async () => {
  const ws = tempWorkspace();
  const r = await runCli(['--permission-mode', 'auto'], { cwd: ws.work, env: mockEnv(mock.url, ws.home), stdin: 'WRITE_FILE 수정해도 돼 하지만 다른 건 수정하지 마\n/permissions context\n/exit\n' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /거부 \[DENY\] 사용자 금지 p-[0-9a-f]{8}/, '금지가 허용보다 우선');
  assert.ok(!fs.existsSync(path.join(ws.work, 'cvp-out.txt')));
  const id = /(p-[0-9a-f]{8}) \[파일 수정\]/.exec(r.stdout)?.[1];
  assert.ok(id, r.stdout);
});

test('auto가 아니면 해석 호출 없음(기존 모드 비용·동작 유지)', async () => {
  const ws = tempWorkspace();
  const from = mock.log.length;
  const r = await runCli(['-p', 'WRITE_FILE 수정해도 돼', '--json'], { cwd: ws.work, env: mockEnv(mock.url, ws.home) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(interpreterRequests(from).length, 0);
  assert.equal(JSON.parse(r.stdout).contextual_permissions, undefined);
  assert.ok(!fs.existsSync(path.join(ws.work, 'cvp-out.txt')), 'default 모드 비대화형 수정은 기존처럼 거부');
});

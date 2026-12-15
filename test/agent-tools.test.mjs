import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentTools } from '../dist/agent-tools.js';
import { CostTracker } from '../dist/cost.js';
import { PathGuard, PermissionQueue, newPermissionState } from '../dist/permissions.js';
import { startMock } from './mock-server.mjs';
import { tempWorkspace, TEST_KEY } from './helpers.mjs';

test('개별 에이전트: 개수 제한 없이 실행·대기·종료하며 예산을 추적한다', async (t) => {
  const mock = await startMock();
  const ws = tempWorkspace();
  const oldBase = process.env.ANTHROPIC_BASE_URL;
  const oldHome = process.env.CVP_HOME;
  process.env.ANTHROPIC_BASE_URL = mock.url;
  process.env.CVP_HOME = ws.home;
  const tracker = new CostTracker(undefined, 1);
  tracker.bindSession('budget-cancel-test');
  const manager = new AgentTools({apiKey:TEST_KEY,cwd:ws.work,guard:new PathGuard(ws.work),model:()=> 'claude-sonnet-5-5',tracker,permState:newPermissionState(),queue:new PermissionQueue(),sandbox:false});
  try {
    assert.throws(()=>manager.spawn('explorer',' '), /메시지/);
    const first = manager.spawn('explorer','SLOW');
    manager.spawn('reviewer','SLOW');
    manager.spawn('explorer','SLOW');
    const fourth = manager.spawn('explorer','SLOW');
    assert.equal((await manager.wait(fourth.agent_id,0)).status,'running');
    // Record more than sixteen workers without launching unnecessary SDK processes.
    const stub = t.mock.method(manager,'run',async () => {});
    try {
      const ids = Array.from({length:13}, () => manager.spawn('explorer','test').agent_id);
      assert.equal(new Set(ids).size,13);
      assert.equal(stub.mock.callCount(),13);
    } finally {
      stub.mock.restore();
    }
    assert.throws(()=>manager.send(first.agent_id,'follow-up'), /실행 중/);
    assert.equal((await manager.wait(first.agent_id,0)).status,'running');
    await assert.rejects(manager.wait('unknown',0), /알 수 없는/);
    await manager.close();
    assert.equal((await manager.wait(first.agent_id,0)).status,'interrupted');
    assert.equal(tracker.sessionCost,0, '중단된 실행에 예약 비용을 임의로 청구하지 않음');
    assert.equal(tracker.ledger.usageIncomplete,true);
    assert.equal(new CostTracker('budget-cancel-test',1).ledger.usageIncomplete,true);
    const status=await manager.wait(first.agent_id,0);
    assert.equal(status.remaining_budget_usd,1);
    assert.equal(status.usage_complete,false);
    assert.equal(status.budget_includes_in_flight,false);
    assert.throws(()=>manager.spawn('explorer','closed'), /종료/);
  } finally {
    await manager.close();
    mock.server.closeAllConnections(); mock.server.close();
    if(oldBase===undefined)delete process.env.ANTHROPIC_BASE_URL;else process.env.ANTHROPIC_BASE_URL=oldBase;
    if(oldHome===undefined)delete process.env.CVP_HOME;else process.env.CVP_HOME=oldHome;
  }
});


test('서브에이전트 실제 SDK: 파일 수정·명령 실행과 부모 권한 상한', async () => {
  const mock = await startMock();
  const oldBase=process.env.ANTHROPIC_BASE_URL, oldHome=process.env.CVP_HOME;
  process.env.ANTHROPIC_BASE_URL=mock.url;
  try {
    const scenarios = [
      ['plan','WRITE_FILE',false], ['default','WRITE_FILE',false],
      ['bypass','WRITE_FILE',false,undefined,'plan'],
      ['bypass','WRITE_FILE',false,undefined,undefined,'plan'],
      ['acceptEdits','WRITE_FILE',true], ['acceptEdits','EDIT_FILE',true],
      ['acceptEdits','RUN_BASH',false], ['bypass','RUN_BASH',true],
      ['bypass','WRITE_OUTSIDE',false], ['bypass','DANGEROUS_COMMAND',false],
      ['fullbypass','WRITE_OUTSIDE',true], ['fullbypass','DANGEROUS_COMMAND',true],
      ['fullbypass','WRITE_OUTSIDE',false,undefined,'bypass'],
      ['default','WRITE_FILE',true,'y'], ['default','WRITE_FILE',false,'n'],
      ...(process.platform==='win32' ? [['bypass','RUN_POWERSHELL',true]] : []),
    ];
    for (const [mode,message,allowed,answer,requested,lowerTo] of scenarios) {
      const ws=tempWorkspace(); process.env.CVP_HOME=ws.home;
      const tracker=new CostTracker(undefined,20);
      const state=newPermissionState(mode,mode==='fullbypass');
      let asks=0;
      const manager=new AgentTools({apiKey:TEST_KEY,cwd:ws.work,guard:new PathGuard(ws.work),model:()=> 'claude-sonnet-5-5',
        tracker,permState:state,queue:new PermissionQueue(),sandbox:false,
        ask:answer ? async()=>{asks++;return answer;} : undefined,write:()=>{}});
      try {
        if(mode==='plan') assert.throws(()=>manager.spawn('explorer','WRITE_FILE','acceptEdits'), /부모 권한/);
        const worker=manager.spawn('explorer',message,requested);
        if(lowerTo)state.mode=lowerTo;
        const result=await manager.wait(worker.agent_id,10000);
        assert.equal(result.status,'completed',JSON.stringify(result));
        assert.equal(result.remaining_budget_usd,Math.max(0,20-tracker.sessionCost));
        if(message==='WRITE_FILE') assert.equal((await import('node:fs')).existsSync(ws.work+'/cvp-out.txt'),allowed,mode);
        else if(message==='EDIT_FILE') assert.match((await import('node:fs')).readFileSync(ws.work+'/README.md','utf8'), /# edited/);
        else if(message==='WRITE_OUTSIDE') assert.equal((await import('node:fs')).existsSync(ws.base+'/outside-write.txt'),allowed);
        else assert.equal(result.result.includes('tool_result:error'),!allowed,JSON.stringify(result));
        if(answer)assert.equal(asks,1);
      } finally {await manager.close();}
    }
  } finally {
    mock.server.closeAllConnections();mock.server.close();
    if(oldBase===undefined)delete process.env.ANTHROPIC_BASE_URL;else process.env.ANTHROPIC_BASE_URL=oldBase;
    if(oldHome===undefined)delete process.env.CVP_HOME;else process.env.CVP_HOME=oldHome;
  }
});


test('서브에이전트 별도 예산 없음: 작은 세션 한도에도 결과 수집, 잔여 0 표시', async () => {
  const mock=await startMock(); const ws=tempWorkspace();
  const oldBase=process.env.ANTHROPIC_BASE_URL,oldHome=process.env.CVP_HOME;
  process.env.ANTHROPIC_BASE_URL=mock.url;process.env.CVP_HOME=ws.home;
  const tracker=new CostTracker(undefined,0.000001);
  const manager=new AgentTools({apiKey:TEST_KEY,cwd:ws.work,guard:new PathGuard(ws.work),model:()=> 'claude-sonnet-5-5',tracker,
    permState:newPermissionState(),queue:new PermissionQueue(),sandbox:false});
  try {
    const first=manager.spawn('explorer','Investigate sample');
    assert.equal(first.remaining_budget_usd,0.000001);
    const done=await manager.wait(first.agent_id,10000);
    assert.equal(done.status,'completed',JSON.stringify(done));
    assert.ok(tracker.sessionCost>tracker.limitUsd);
    assert.equal(done.remaining_budget_usd,0);assert.equal(done.usage_complete,true);
    assert.throws(()=>manager.spawn('explorer','next'), /한도/);
  } finally {
    await manager.close();mock.server.closeAllConnections();mock.server.close();
    if(oldBase===undefined)delete process.env.ANTHROPIC_BASE_URL;else process.env.ANTHROPIC_BASE_URL=oldBase;
    if(oldHome===undefined)delete process.env.CVP_HOME;else process.env.CVP_HOME=oldHome;
  }
});

test('서브에이전트 제한: 진행 중이면 오래 걸려도 유지, 멈춘 경우만 중단, 턴 한도 후 이어서 진행', { timeout: 120_000 }, async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const mock = await startMock({ beforeNoToolResponse: () => gate });
  const ws = tempWorkspace();
  const oldBase = process.env.ANTHROPIC_BASE_URL, oldHome = process.env.CVP_HOME;
  process.env.ANTHROPIC_BASE_URL = mock.url; process.env.CVP_HOME = ws.home;
  const idleMs = 2500;
  let asked = 0;
  const manager = new AgentTools({ apiKey: TEST_KEY, cwd: ws.work, guard: new PathGuard(ws.work), model: () => 'claude-sonnet-5-5', tracker: new CostTracker(undefined, 5),
    permState: newPermissionState(), queue: new PermissionQueue(), sandbox: false, idleMs, maxTurns: 3,
    // The user takes longer to answer than the idle limit.
    ask: async () => { asked++; await new Promise(resolve => setTimeout(resolve, idleMs * 2)); return 'y'; } });
  try {
    // 1. A run that keeps streaming outlives several idle windows (the old limit was wall-clock time).
    const streaming = manager.spawn('explorer', 'SLOW');
    // 2. Waiting for the user is not idleness.
    const approving = manager.spawn('explorer', 'WRITE_FILE');
    // 3. A stalled model call is the only thing the watchdog stops.
    const stalled = manager.spawn('reviewer', 'STEER_NO_TOOL_ROOT');
    const stalledView = await manager.wait(stalled.agent_id, idleMs * 6);
    assert.equal(stalledView.status, 'interrupted');
    assert.match(stalledView.error, /응답이나 도구 진행이 없어 중단/);
    assert.match(stalledView.error, /send_message/);
    const approved = await manager.wait(approving.agent_id, idleMs * 6);
    assert.equal(approved.status, 'completed', approved.error);
    assert.equal(asked, 1);
    await new Promise(resolve => setTimeout(resolve, idleMs * 1.5));
    assert.equal((await manager.wait(streaming.agent_id, 0)).status, 'running', 'still running after more than three idle windows');
    assert.equal((await manager.stopOne(streaming.agent_id)).status, 'interrupted');

    // 4. Hitting the turn limit stops with a resumable agent rather than a dead one.
    const looping = manager.spawn('explorer', 'LOOP_TOOLS');
    const limited = await manager.wait(looping.agent_id, 60_000);
    assert.equal(limited.status, 'error');
    assert.match(limited.error, /턴 한도\(3\)에 도달/);
    assert.match(limited.error, /send_message/);
    assert.equal(manager.send(looping.agent_id, '계속').status, 'running', 'the same agent accepts follow-up work');
    await manager.stopOne(looping.agent_id);
  } finally {
    release();
    await manager.close();
    mock.server.closeAllConnections(); mock.server.close();
    if (oldBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = oldBase;
    if (oldHome === undefined) delete process.env.CVP_HOME; else process.env.CVP_HOME = oldHome;
  }
});

test('서브에이전트 제한 설정: 기본값·저장·검증·SDK 정의 반영', async () => {
  const fs = await import('node:fs');
  const { resolveConfig, setConfigValue, saveFileConfig } = await import('../dist/config.js');
  const { subagentDefinitions, SUBAGENT_MAX_TURNS, SUBAGENT_IDLE_SECONDS } = await import('../dist/subagents.js');
  const saved = process.env.CVP_HOME, ws = tempWorkspace(); process.env.CVP_HOME = ws.home;
  try {
    assert.ok(SUBAGENT_MAX_TURNS > 12 && SUBAGENT_IDLE_SECONDS > 600, 'defaults no longer cut ordinary long work and outlast the longest shell command');
    assert.deepEqual([resolveConfig({}).subagentMaxTurns, resolveConfig({}).subagentIdleSeconds], [SUBAGENT_MAX_TURNS, SUBAGENT_IDLE_SECONDS]);
    setConfigValue('subagentMaxTurns', '200'); setConfigValue('subagentIdleSeconds', '0');
    assert.deepEqual([resolveConfig({}).subagentMaxTurns, resolveConfig({}).subagentIdleSeconds], [200, 0]);
    assert.throws(() => setConfigValue('subagentMaxTurns', '-1'), /0 이상/);
    assert.throws(() => setConfigValue('subagentIdleSeconds', 'soon'), /0 이상/);
    saveFileConfig({ subagentMaxTurns: 'many' });
    assert.throws(() => resolveConfig({}), /subagentMaxTurns/);
    for (const agent of Object.values(subagentDefinitions('high'))) assert.equal(agent.maxTurns, SUBAGENT_MAX_TURNS);
    for (const agent of Object.values(subagentDefinitions('high', 200))) assert.equal(agent.maxTurns, 200);
    for (const agent of Object.values(subagentDefinitions('high', 0))) assert.equal(agent.maxTurns, undefined, '0 means no turn limit; the session budget still applies');
  } finally {
    if (saved === undefined) delete process.env.CVP_HOME; else process.env.CVP_HOME = saved;
    fs.rmSync(ws.base, { recursive: true, force: true });
  }
});

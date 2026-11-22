import test from 'node:test';
import assert from 'node:assert/strict';
import {InteractiveInput} from '../dist/interactive-ui.js';
const enter={return:true}, ctrlEnter={return:true,ctrl:true}, shiftEnter={return:true,shift:true};

test('busy input keeps FIFO submissions and next draft while interrupt gets priority',async()=>{
 const ui=new InteractiveInput();ui.shiftEnterAction='interrupt';let interrupted=0;ui.onInterruptPrompt=()=>interrupted++;
 ui.insert('first');ui.key('',ctrlEnter);ui.insert('second');ui.key('',ctrlEnter);
 ui.insert('urgent');ui.key('',shiftEnter);ui.insert('unfinished');
 assert.equal(interrupted,1);assert.deepEqual(ui.queue,['urgent','first','second']);
 for(const value of ['urgent','first','second'])assert.equal(await ui.readLine('> '),value);
 assert.equal(ui.draft,'unfinished');ui.close();
});
test('normal Enter, CtrlJ fallback and configurable swap dispatch correct actions',async()=>{
 const ui=new InteractiveInput();ui.enterAction='newline';ui.ctrlEnterAction='queue';ui.insert('one');ui.key('',enter);assert.equal(ui.draft,'one\n');
 ui.key('j',{ctrl:true});assert.equal(await ui.readLine('> '),'one\n');
 let count=0;ui.onInterruptPrompt=()=>count++;ui.ctrlEnterAction='interrupt';ui.shiftEnterAction='newline';ui.enterAction='queue';
 ui.insert('two');ui.key('',shiftEnter);assert.equal(ui.draft,'two\n');ui.key('',ctrlEnter);assert.equal(count,1);
 assert.equal(await ui.readLine('> '),'two\n');ui.insert('three');ui.key('',enter);assert.equal(await ui.readLine('> '),'three');ui.close();
});
test('single line slash Enter and status toggle honor configuration',async()=>{
 const ui = new InteractiveInput();
 assert.equal(ui.panelVisible, false);
 ui.insert('/status'); ui.key('', enter);
 assert.equal(ui.panelVisible, true);
 ui.key('', {tab:true});
 assert.equal(ui.statusFocused, true);
 ui.insert('/status'); ui.key('', enter);
 assert.equal(ui.panelVisible, false);
 assert.equal(ui.statusFocused, false);
 assert.equal(ui.queue.length, 0);
 ui.insert('/help');ui.key('',enter);assert.equal(await ui.readLine('> '),'/help');
 ui.enterAction='newline';ui.slashEnterSubmit=false;ui.insert('/help');ui.key('',enter);assert.equal(ui.draft,'/help\n');ui.close();
});
test('paste never sends, and approval answers cannot consume queue or main draft',async()=>{
 const ui=new InteractiveInput();ui.insert('queued');ui.submit();ui.insert('draft\nsecond',true);
 const answer=ui.ask('allow?');ui.insert('y\n',true);assert.equal(ui.question.draft,'');
 ui.insert('y');ui.key('',enter);assert.equal(await answer,'y');assert.equal(ui.draft,'draft\nsecond');
 assert.equal(await ui.readLine('> '),'queued');ui.key('',ctrlEnter);assert.equal(await ui.readLine('> '),'draft\nsecond');ui.close();
});
test('aborted approval preserves draft, close cancels waiters and drops queued work',async()=>{
 const ui=new InteractiveInput();ui.insert('draft');const abort=new AbortController();const answer=ui.ask('allow?',abort.signal);abort.abort();assert.equal(await answer,null);assert.equal(ui.draft,'draft');
 ui.submit();ui.close();assert.equal(await ui.readLine('> '),null);assert.deepEqual(ui.queue,[]);
 const idle=new InteractiveInput();const waiting=idle.readLine('> ');idle.close();assert.equal(await waiting,null);
});
test('Unicode cursor editing and key release never duplicate submissions',()=>{
 const ui=new InteractiveInput();ui.insert('a😀b');ui.key('',{home:true});ui.key('',{rightArrow:true});ui.key('',{delete:true});assert.equal(ui.draft,'ab');
 ui.key('',{...ctrlEnter,eventType:'release'});assert.equal(ui.queue.length,0);ui.close();
});

test('arrows preserve the preferred column across empty lines and emoji', () => {
 const ui = new InteractiveInput();
 ui.insert('a😀c\n\n12345');
 ui.key('', {leftArrow:true});
 ui.key('', {leftArrow:true});
 ui.key('', {upArrow:true});
 assert.equal(ui.cursor, 'a😀c\n'.length);
 ui.key('', {upArrow:true});
 assert.equal(ui.cursor, 'a😀'.length);
 ui.key('', {downArrow:true});
 ui.key('', {downArrow:true});
 assert.equal(ui.cursor, 'a😀c\n\n123'.length);
 ui.close();
});

test('empty Up recalls submitted prompts without sending or answering approvals', async () => {
 const ui = new InteractiveInput();
 ui.insert('first'); ui.submit();
 ui.insert('/help'); ui.submit();
 ui.insert('last'); ui.submit(true);
 const queued = [...ui.queue];
 const up = {upArrow:true}, down = {downArrow:true};
 const answer = ui.ask('allow?');
 ui.key('', up);
 assert.equal(ui.draft, '');
 ui.insert('n'); ui.key('', enter);
 assert.equal(await answer, 'n');
 assert.deepEqual(ui.queue, queued);
 for (const value of queued) assert.equal(await ui.readLine('> '), value);
 ui.key('', up); assert.equal(ui.draft, 'last');
 ui.key('', up); assert.equal(ui.draft, 'first');
 ui.key('', down); assert.equal(ui.draft, 'last');
 ui.key('', down); assert.equal(ui.draft, '');
 assert.deepEqual(ui.queue, []);
 ui.close();
});

test('arrows move across width-wrapped rows without changing submitted text', async () => {
 const ui = new InteractiveInput();
 ui.draftWidth = 4;
 ui.insert('abcdefghij');
 for (const offset of [6, 2]) {
   ui.key('', {upArrow:true});
   assert.equal(ui.cursor, offset);
 }
 for (const offset of [6, 10]) {
   ui.key('', {downArrow:true});
   assert.equal(ui.cursor, offset);
 }
 ui.key('', {upArrow:true});
 ui.insert('!');
 ui.submit();
 assert.equal(await ui.readLine('> '), 'abcdef!ghij');
 ui.key('', {upArrow:true});
 assert.equal(ui.draft, 'abcdef!ghij');
 ui.close();
});

test('workspace recalls the right queued prompt and cancels back to the original draft', async () => {
 const ui = new InteractiveInput();
 ui.insert('first'); ui.submit();
 ui.insert('second'); ui.submit();
 ui.insert('/ui'); ui.submit();
 assert.equal(ui.enhanced, true);
 ui.key('', {escape:true});
 ui.insert('work in progress');
 ui.openWorkspace();
 ui.key('', enter);
 assert.deepEqual(ui.workspaceEntries(), ['first', 'second']);
 assert.equal(await ui.readLine('> '), 'first');
 ui.key('', enter);
 assert.deepEqual(ui.workspaceEntries(), ['second']);
 assert.deepEqual(ui.queue, ['second']);
 ui.key('', enter);
 assert.equal(ui.draft, 'second');
 assert.deepEqual(ui.queue, []);
 ui.key('', {escape:true});
 assert.equal(ui.draft, 'work in progress');
 assert.deepEqual(ui.queue, ['second']);
 ui.close();
});

test('workspace model picker preserves drafts and pauses for approvals', async () => {
 const ui = new InteractiveInput();
 ui.currentModel = () => 'claude-current';
 ui.modelIds = ['claude-other'];
 ui.insert('/ui'); ui.submit();
 ui.key('', {escape:true});
 ui.insert('draft');
 ui.openWorkspace('models');
 const answer = ui.ask('allow?');
 ui.key('', {downArrow:true});
 ui.insert('n'); ui.key('', enter);
 assert.equal(await answer, 'n');
 assert.equal(ui.workspace.index, 0);
 ui.key('', {downArrow:true});
 ui.key('', enter);
 assert.equal(ui.draft, 'draft');
 assert.equal(await ui.readLine('> '), '/model claude-other');
 ui.close();
});

test('workspace history search restores a prompt for editing without submitting it', () => {
 const ui = new InteractiveInput();
 ui.insert('find the logger'); ui.submit();
 ui.insert('check tests'); ui.submit();
 ui.insert('/ui'); ui.submit();
 ui.key('', {escape:true});
 ui.insert('keep this draft');
 ui.key('r', {ctrl:true});
 ui.insert('LOGGER');
 assert.deepEqual(ui.workspaceEntries(), ['find the logger']);
 ui.key('', enter);
 assert.equal(ui.draft, 'find the logger');
 assert.deepEqual(ui.queue, ['find the logger', 'check tests']);
 ui.close();
});

test('empty Up directly recalls the previewed queue tail without submitting', async () => {
 const ui = new InteractiveInput();
 ui.insert('keep first'); ui.submit();
 ui.insert('fix typo\nsecond row'); ui.submit();
 ui.key('', {upArrow:true});
 assert.equal(ui.draft, 'fix typo\nsecond row');
 assert.deepEqual(ui.queue, ['keep first']);
 assert.equal(await ui.readLine('> '), 'keep first');
 ui.close();
});

test('workspace mode changes report both selections for persistence', () => {
 const ui = new InteractiveInput();
 const selections = [];
 ui.onWorkspaceModeChange = enabled => selections.push(enabled);
 ui.insert('/ui'); ui.submit();
 ui.key('', {escape:true});
 ui.insert('/ui'); ui.submit();
 assert.deepEqual(selections, [true, false]);
 ui.close();
});

test('Alt+S sends a separate Steer action and keeps drafts when unavailable', async () => {
 const ui = new InteractiveInput();
 const steers = [];
 let interrupts = 0;
 const steerKey = {meta:true};
 ui.onInterruptPrompt = () => interrupts++;
 ui.insert('ordinary queued'); ui.submit();
 ui.insert('leave that file alone');
 ui.key('s', steerKey);
 assert.equal(ui.draft, 'leave that file alone');
 ui.onSteer = (text, receipt) => { steers.push(text); receipt('request-id', 'pending'); return true; };
 const approval = ui.ask('allow?');
 ui.key('s', steerKey);
 assert.deepEqual(steers, []);
 ui.insert('n'); ui.key('', enter);
 assert.equal(await approval, 'n');
 ui.key('s', {...steerKey,eventType:'repeat'});
 assert.deepEqual(steers, []);
 ui.key('s', steerKey);
 assert.deepEqual(steers, ['leave that file alone']);
 assert.deepEqual(ui.queue, ['ordinary queued']);
 assert.equal(ui.draft, '');
 assert.equal(interrupts, 0);
 assert.match(ui.transcript, /\[현재 턴 반영 대기\]/);
 ui.close();
});

test('editing a middle item replaces it in place and restores the exact cursor', async () => {
 const ui = new InteractiveInput();
 ui.enterAction = 'queue';
 for (const request of ['A', 'B', 'C']) { ui.insert(request); ui.submit(); }
 ui.insert('original draft');
 ui.key('', {leftArrow:true});
 const cursor = ui.cursor;
 ui.key('q', {meta:true});
 ui.key('', {upArrow:true});
 ui.key('', enter);
 assert.equal(ui.draft, 'B');
 assert.deepEqual(ui.queue, ['A', 'C']);
 ui.key('', {...enter,eventType:'repeat'});
 assert.equal(ui.draft, 'B');
 ui.insert(' corrected');
 ui.key('', enter);
 assert.equal(ui.draft, 'original draft');
 assert.equal(ui.cursor, cursor);
 assert.deepEqual(ui.queue, ['A', 'B corrected', 'C']);
 ui.key('', {...enter,eventType:'repeat'});
 assert.deepEqual(ui.queue, ['A', 'B corrected', 'C']);
 ui.close();
});

test('cancelling after earlier items run restores the original request ahead of later items', async () => {
 const ui = new InteractiveInput();
 ui.enterAction = 'queue';
 for (const request of ['A', 'B', 'C']) { ui.insert(request); ui.submit(); }
 ui.insert('original draft');
 ui.key('', {leftArrow:true});
 const cursor = ui.cursor;
 ui.key('q', {meta:true}); ui.key('', {upArrow:true}); ui.key('', enter);
 assert.equal(await ui.readLine('> '), 'A');
 const atReservedSlot = ui.readLine('> ');
 ui.key('', {backspace:true});
 ui.key('', enter);
 assert.equal(ui.editingQueuedRequest, true);
 assert.equal(ui.draft, '');
 assert.deepEqual(ui.queue, ['C']);
 ui.key('', {escape:true});
 assert.equal(ui.draft, 'original draft');
 assert.equal(ui.cursor, cursor);
 assert.equal(await atReservedSlot, 'B');
 assert.equal(await ui.readLine('> '), 'C');
 assert.deepEqual(ui.queue, []);
 ui.close();
});

test('accepting at a reserved head resumes the edited request without displacing later requests', async () => {
 const ui = new InteractiveInput();
 ui.enterAction = 'interrupt';
 let interrupts = 0;
 ui.onInterruptPrompt = () => interrupts++;
 for (const request of ['B', 'C']) { ui.insert(request); ui.submit(); }
 ui.insert('draft');
 ui.key('q', {meta:true}); ui.key('', {upArrow:true}); ui.key('', enter);
 const waiting = ui.readLine('> ');
 ui.insert(' revised'); ui.key('', enter);
 assert.equal(await waiting, 'B revised');
 assert.deepEqual(ui.queue, ['C']);
 assert.equal(ui.draft, 'draft');
 assert.equal(interrupts, 1);
 ui.close();
});

test('inline selection cannot recall the wrong item when the queue drains', async () => {
 const ui = new InteractiveInput();
 for (const request of ['first', 'middle', 'last']) { ui.insert(request); ui.submit(); }
 ui.insert('draft');
 ui.key('q', {meta:true});
 ui.key('', {upArrow:true});
 assert.equal(await ui.readLine('> '), 'first');
 ui.key('', enter);
 assert.equal(ui.draft, 'draft');
 assert.deepEqual(ui.queue, ['middle', 'last']);
 ui.key('', {escape:true});
 assert.equal(ui.queueSelection, undefined);
 const answer = ui.ask('allow?');
 ui.key('q', {meta:true});
 ui.insert('n'); ui.key('', enter);
 assert.equal(await answer, 'n');
 assert.equal(ui.draft, 'draft');
 ui.close();
});

test('slash palette can complete a command and submit multiple selected task IDs', async () => {
 const ui = new InteractiveInput();
 ui.taskChoices = () => [
   {value:'one',label:'First'}, {value:'two',label:'Second'}, {value:'three',label:'Third'},
 ];
 ui.insert('/sta');
 ui.key('', {tab:true});
 assert.equal(ui.draft.trim(), '/status');
 assert.equal(ui.panelVisible, false);
 ui.key('', enter);
 assert.equal(ui.panelVisible, true);

 ui.insert('/task ');
 ui.key(' ', {});
 ui.key('', {downArrow:true});
 ui.key('', {tab:true});
 ui.key(' ', {});
 assert.deepEqual(ui.queue, []);
 ui.key('', enter);
 assert.equal(await ui.readLine('> '), '/task one three');
 ui.close();
});

test('slash argument selection requires a value for stop and preserves approval input', async () => {
 const ui = new InteractiveInput();
 ui.taskChoices = () => [{value:'first',label:'First command'}];
 ui.insert('/stop ');
 ui.key('', enter);
 assert.deepEqual(ui.queue, []);
 const approval = ui.ask('allow?');
 ui.key('', {tab:true});
 ui.insert('n'); ui.key('', enter);
 assert.equal(await approval, 'n');
 assert.equal(ui.draft, '/stop ');
 ui.key('', {tab:true});
 assert.equal(ui.draft.trim(), '/stop first');
 assert.deepEqual(ui.queue, []);
 ui.key('', enter);
 assert.equal(await ui.readLine('> '), '/stop first');
 ui.close();
});

test('partial slash command fills first without dispatching a destructive command', async () => {
 const ui = new InteractiveInput();
 ui.insert('/cl');
 ui.key('', enter);
 assert.equal(ui.draft, '/clear');
 assert.deepEqual(ui.queue, []);
 ui.key('', enter);
 assert.equal(await ui.readLine('> '), '/clear');
 ui.close();
});

test('default Ctrl+Enter steers while busy, keeps rejected drafts, and submits once when idle', async () => {
 const ui = new InteractiveInput();
 let busy = true;
 ui.busy = () => busy;
 const steers = [];
 ui.onSteer = (text, receipt) => { steers.push(text); receipt('request-id', 'pending'); return true; };
 ui.onInterruptPrompt = () => assert.fail('Ctrl+Enter must not interrupt');
 ui.insert('B'); ui.key('', ctrlEnter);
 assert.deepEqual(steers, ['B']);
 assert.deepEqual(ui.queue, []);
 assert.equal(ui.draft, '');

 ui.onSteer = () => '현재 턴 마무리 중이에요.';
 ui.insert('keep B'); ui.key('', ctrlEnter);
 assert.equal(ui.draft, 'keep B');
 assert.deepEqual(ui.queue, []);
 assert.match(ui.transcript, /마무리 중/);

 const answer = ui.ask('allow?');
 ui.insert('y'); ui.key('', ctrlEnter);
 assert.equal(ui.question.draft, 'y');
 ui.key('', enter); assert.equal(await answer, 'y');
 assert.equal(ui.draft, 'keep B');

 busy = false;
 const next = ui.readLine('> ');
 ui.key('', ctrlEnter);
 assert.equal(await next, 'keep B');
 assert.deepEqual(ui.queue, []);
 assert.equal(ui.draft, '');
 ui.close();
});

test('duplicate text has independent receipt rows keyed by request ID', () => {
 const ui = new InteractiveInput();
 ui.busy = () => true;
 const receipts = [];
 ui.onSteer = (text, receipt) => {
   assert.equal(text, 'same text');
   const id = 'id-' + receipts.length;
   receipts.push(status => receipt(id, status));
   receipt(id, 'pending');
   return true;
 };
 for (let i = 0; i < 2; i++) { ui.insert('same text'); ui.key('', ctrlEnter); }
 ui.write('assistant output\n');
 receipts[1]('follow-up');
 assert.match(ui.transcript, /\[현재 턴 반영 대기\] same text\n\n> \[읽음 · 후속 턴\] same text/);
 receipts[0]('unconfirmed');
 assert.match(ui.transcript, /\[처리 미확인\] same text\n\n> \[읽음 · 후속 턴\] same text/);
 assert.equal(ui.transcript.match(/same text/g).length, 2);
 assert.match(ui.transcript, /assistant output/);
 ui.close();
});

test('queue status is display-only and follows its entry through an edit', async () => {
 const ui = new InteractiveInput();
 ui.insert('first'); ui.submit();
 ui.insert('original'); ui.submit();
 ui.key('q', {meta:true}); ui.key('', enter);
 ui.insert(' amended'); ui.submit();
 assert.match(ui.transcript, /\[다음 턴 대기 중\] original amended/);
 assert.equal(await ui.readLine('> '), 'first');
 assert.equal(await ui.readLine('> '), 'original amended');
 assert.doesNotMatch(ui.transcript, /\[다음 턴 대기 중\]/);
 assert.equal(ui.transcript.match(/original/g).length, 1);
 ui.close();
});

test('disabled Steer keeps Alt+S draft and uses Ctrl+Enter as ordinary queue submission', async () => {
 const ui = new InteractiveInput();
 ui.steerEnabled = false;
 ui.busy = () => true;
 ui.ctrlEnterAction = 'interrupt';
 ui.onSteer = () => assert.fail('disabled Steer');
 ui.onInterruptPrompt = () => assert.fail('disabled Ctrl+Enter must queue');
 ui.insert('keep me');
 ui.key('s', {meta:true});
 assert.equal(ui.draft, 'keep me');
 assert.match(ui.transcript, /Steer가 꺼져 있어요/);
 const approval = ui.ask('allow?');
 ui.insert('n'); ui.key('', ctrlEnter);
 assert.ok(ui.question);
 ui.key('', enter);
 assert.equal(await approval, 'n');
 ui.key('', ctrlEnter);
 assert.deepEqual(ui.queue, ['keep me']);
 ui.enterAction = 'steer';
 ui.insert('enter too'); ui.key('', enter);
 assert.deepEqual(ui.queue, ['keep me', 'enter too']);
 ui.close();
});

test('bare model command opens the picker in both modes and explicit IDs still submit', async () => {
 for (const enhanced of [false, true]) {
  const ui = new InteractiveInput();
  ui.enhanced = enhanced;
  ui.currentModel = () => 'active-model';
  ui.modelIds = ['other-model'];
  ui.insert('/model'); ui.key('', enter);
  assert.equal(ui.workspace?.view, 'models');
  assert.deepEqual(ui.workspaceEntries(), ['active-model', 'other-model']);
  ui.key('other', {});
  assert.deepEqual(ui.workspaceEntries(), ['other-model']);
  ui.key('', enter);
  assert.equal(await ui.readLine('> '), '/model other-model');
  ui.insert('/model explicitly-named'); ui.key('', enter);
  assert.equal(ui.workspace, undefined);
  assert.equal(await ui.readLine('> '), '/model explicitly-named');
  if (!enhanced) {
   ui.insert('/model'); ui.key('', enter); ui.key('', {escape:true});
   assert.equal(ui.workspace, undefined);
  }
  ui.close();
 }
});

test('Alt+S promotes one highlighted queue row and updates its existing receipt', () => {
 const ui = new InteractiveInput();
 ui.busy = () => true;
 let finish;
 ui.onSteer = (text, receipt) => {
   assert.equal(text, 'middle');
   receipt('sdk-promoted', 'pending');
   finish = () => receipt('sdk-promoted', 'same-turn');
   return true;
 };
 for (const item of ['first', 'middle', 'last']) { ui.insert(item); ui.submit(); }
 ui.insert('keep draft');
 ui.key('', {leftArrow:true});
 const cursor = ui.cursor;
 ui.key('q', {meta:true});
 ui.key('', {upArrow:true});
 ui.key('s', {meta:true});
 assert.equal(ui.draft, 'keep draft');
 assert.equal(ui.cursor, cursor);
 assert.deepEqual(ui.queue, ['first', 'last']);
 assert.match(ui.transcript, /\[현재 턴 반영 대기\] middle/);
 finish();
 assert.match(ui.transcript, /\[읽음 · 같은 턴\] middle/);
 assert.equal(ui.transcript.match(/middle/g).length, 1);
 ui.close();
});

test('stale or rejected queue Steer keeps every pending item and the draft', async () => {
 const ui = new InteractiveInput();
 ui.busy = () => true;
 for (const item of ['first', 'middle', 'last']) { ui.insert(item); ui.submit(); }
 ui.insert('keep draft');
 let calls = 0;
 ui.onSteer = () => { calls++; return '현재 턴 종료 중이에요.'; };
 ui.key('q', {meta:true});
 assert.equal(await ui.readLine('> '), 'first');
 ui.key('s', {meta:true});
 assert.equal(calls, 0);
 ui.key('s', {meta:true});
 assert.equal(calls, 1);
 assert.deepEqual(ui.queue, ['middle', 'last']);
 assert.equal(ui.draft, 'keep draft');
 ui.steerEnabled = false;
 ui.key('s', {meta:true});
 assert.equal(calls, 1);
 assert.deepEqual(ui.queue, ['middle', 'last']);
 ui.close();
});

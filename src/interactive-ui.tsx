import { randomUUID } from 'node:crypto';
import type { SteerReceipt } from './agent.js';
import { STEER_LABELS, Transcript } from './transcript.js';
import { selectSlashCommand, slashPalette, type SlashChoice } from './slash-commands.js';
import { PROMPT_HISTORY_LIMIT, type PromptHistory } from './prompt-history.js';
import { layoutDraft } from './draft-layout.js';
import { modelCompletion } from './model-input.js';
import { DEFAULT_ENTER_ACTIONS, type InputAction, type InterruptKey } from './config.js';
import { InkInput } from './ink-input.js';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import wrapAnsi from 'wrap-ansi';
import React, { useEffect, useReducer, useState, useMemo } from 'react';
import { Box, Text, render, useInput, usePaste, type Key } from 'ink';

const clean = (text: string) => stripVTControlCharacters(text).replace(/\r\n|\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
export const ACTION_LABELS: Record<InputAction, string> = { queue: '전송', newline: '줄바꿈', interrupt: '중단 후 전송', steer: 'Steer/전송' };
const WORKSPACE_ACTIONS = [
  '대기 요청 보기·회수',
  '프롬프트 기록 검색',
  '현재 초안 임시 보관',
  '임시 보관한 초안 복구',
  '모델 선택',
  '상세 상태 패널 열기·닫기',
  '대화 기록 크게 보기',
  '기존 화면 모드로 돌아가기',
] as const;

type WorkspaceView = 'menu' | 'queue' | 'history' | 'models' | 'transcript';
type WorkspaceOverlay = {
  view: WorkspaceView;
  index: number;
  query: string;
  queue?: { revision: number; entries: string[] };
  notice?: string;
  loading?: boolean;
};

type Question = { prompt: string; draft: string; resolve: (value: string | null) => void; cleanup: () => void };

/** Input stays mounted during a turn. Only explicit submissions enter the FIFO. */
export class InteractiveInput extends EventEmitter {
  draft = '';
  draftWidth = Infinity;
  cursor = 0;
  private readonly displayTranscript = new Transcript();
  get transcript() { return this.displayTranscript.text; }
  private readonly pendingQueue: { id: string; text: string }[] = [];
  get queue() { return this.pendingQueue.map(entry => entry.text); }
  panelVisible = false;
  modelIds: string[] = [];
  taskChoices: () => SlashChoice[] = () => [];
  private slashFocus?: string;
  private slashDismissed?: string;
  private checkedTasks = new Set<string>();

  get commandPalette() {
    return !this.question && !this.workspace && !this.queueSelection && !this.queueEdit &&
      this.cursor === this.draft.length && this.slashDismissed !== this.draft
      ? slashPalette(this.draft, this.modelIds, this.taskChoices)
      : undefined;
  }

  paletteHighlight(choices: readonly SlashChoice[]) {
    return Math.max(0, choices.findIndex(choice => choice.value === this.slashFocus));
  }

  paletteChecked(value: string) {
    return this.checkedTasks.has(value);
  }

  get checkedTaskCount() { return this.checkedTasks.size; }

  private resetPalette() {
    this.slashFocus = undefined;
    this.slashDismissed = undefined;
    if (!/^\s*\/task[ 	]/i.test(this.draft)) this.checkedTasks.clear();
  }

  private fillCommand(value: string, focus?: string) {
    this.draft = value;
    this.cursor = value.length;
    this.resetNavigation();
    this.resetPalette();
    this.slashFocus = focus;
    this.changed();
  }

  private handleCommandPalette(input: string, key: Partial<Key>): boolean {
    const palette = this.commandPalette;
    if (!palette || key.ctrl || key.shift || key.meta || key.super || key.hyper) return false;
    const { choices } = palette;
    const selected = choices[this.paletteHighlight(choices)];
    if (key.escape) {
      this.slashFocus = undefined;
      this.checkedTasks.clear();
      this.slashDismissed = this.draft;
      this.changed();
      return true;
    }
    if (key.upArrow || key.downArrow || (key.tab && palette.kind === 'argument' && palette.argument.multiple)) {
      if (!choices.length && !key.tab) return false;
      if (choices.length) {
        const current = this.paletteHighlight(choices);
        const next = key.tab ? (current + 1) % choices.length : Math.max(0, Math.min(choices.length - 1, current + (key.upArrow ? -1 : 1)));
        this.slashFocus = choices[next].value;
        this.changed();
      }
      return true;
    }
    const staged = palette.kind === 'argument' && palette.prefix !== undefined;
    // Staged arguments (/config set <key> <value>) fill one token at a time and never submit a partial command.
    if (staged && selected && (key.tab || (key.return && key.eventType !== 'repeat' && (palette.more || this.slashFocus === selected.value)))) {
      const filled = `/${palette.command.name} ${palette.prefix}${selected.value}`;
      if (palette.more) this.fillCommand(filled + ' ');
      else if (key.tab) this.fillCommand(filled, selected.value);
      else { this.fillCommand(filled); this.submit(); }
      return true;
    }
    if (key.tab && selected) {
      if (palette.kind === 'commands') this.fillCommand(selectSlashCommand(selected.value));
      else this.fillCommand(`/${palette.command.name} ${selected.value}`, selected.value);
      return true;
    }
    if (input === ' ' && palette.kind === 'argument' && palette.argument.multiple && selected &&
        (!palette.query || this.slashFocus === selected.value)) {
      if (key.eventType !== 'repeat') {
        if (this.checkedTasks.has(selected.value)) this.checkedTasks.delete(selected.value);
        else this.checkedTasks.add(selected.value);
        this.changed();
      }
      return true;
    }
    if (!key.return) return false;
    if (key.eventType === 'repeat') return true;
    if (this.slashFocus !== undefined && !choices.some(choice => choice.value === this.slashFocus)) {
      this.slashFocus = undefined;
      this.changed();
      return true;
    }
    if (palette.kind === 'commands') {
      if (!this.slashFocus && palette.command && !palette.command.argument?.required) return false;
      if (!selected) return false;
      this.fillCommand(selectSlashCommand(selected.value));
      return true;
    }

    if (palette.argument.multiple && this.checkedTasks.size) {
      const existing = new Set(this.taskChoices().map(choice => choice.value));
      const values = [...this.checkedTasks].filter(value => existing.has(value));
      this.checkedTasks = new Set(values);
      if (!values.length) { this.changed(); return true; }
      this.fillCommand(`/${palette.command.name} ${values.join(' ')}`);
      this.submit();
      return true;
    }
    if (selected && this.slashFocus === selected.value) {
      this.fillCommand(`/${palette.command.name} ${selected.value}`);
      this.submit();
      return true;
    }
    return !!palette.argument.required && !palette.query;
  }

  enhanced = false;
  onWorkspaceModeChange = (_enabled: boolean) => {};
  workspace?: WorkspaceOverlay;
  summaryStatus: () => string[] = () => [];
  currentModel: () => string = () => '';
  loadModelIds: () => Promise<string[]> = async () => [];
  recentModels: string[] = [];
  toggleStatusPanel() {
    this.panelVisible = !this.panelVisible;
    this.statusFocused = false;
    this.statusScroll = 0;
    this.changed();
  }
  private queueRevision = 0;
  // Number of pending requests before the reserved slot. The REPL waits at the slot.
  private queueEdit?: { index: number; original: { id: string; text: string }; draft: string; cursor: number };
  get editingQueuedRequest() { return this.queueEdit !== undefined; }

  private beginQueueEdit(index: number) {
    if (this.queueEdit || this.closed || this.pendingQueue[index] === undefined) return;
    const [original] = this.pendingQueue.splice(index, 1);
    this.queueRevision++;
    this.queueEdit = { index, original, draft: this.draft, cursor: this.cursor };
    this.cancelDraft(false, false);
    this.displayTranscript.updateRequest(original.id, '편집 중', false);
    this.draft = original.text;
    this.cursor = original.text.length;
    this.queueSelection = undefined;
    this.workspace = undefined;
    this.changed();
  }

  private takeQueuedRequest(): string | undefined {
    if (this.queueEdit?.index === 0 || !this.pendingQueue.length) return;
    const entry = this.pendingQueue.shift()!;
    this.displayTranscript.updateRequest(entry.id, '');
    const value = entry.text;
    if (this.queueEdit) this.queueEdit.index--;
    this.queueRevision++;
    return value;
  }

  private finishQueueEdit(value: string, interrupt = false) {
    const edit = this.queueEdit;
    if (!edit || this.closed) return;
    this.pendingQueue.splice(edit.index, 0, { id: edit.original.id, text: value });
    this.displayTranscript.updateRequest(edit.original.id, '다음 턴 대기 중', false, clean(value));
    this.queueRevision++;
    this.queueEdit = undefined;
    this.draft = edit.draft;
    this.cursor = edit.cursor;
    this.resetNavigation();
    this.resetPalette();
    // Resume only with a queued request. The restored draft is never submitted here.
    if (this.waiter) {
      const request = this.takeQueuedRequest();
      if (request !== undefined) {
        const resolve = this.waiter;
        this.waiter = undefined;
        resolve(request);
      }
    }
    if (interrupt) this.onInterruptPrompt();
    this.changed();
  }
  queueSelection?: { index: number; revision: number };
  private suppressRecallRepeat = false;
  get canRestoreDraft() { return this.stashedDrafts.length > 0; }

  private restoreDraft() {
    const restored = this.stashedDrafts.pop();
    if (restored !== undefined) this.useDraft(restored);
  }

  private handleInlineQueue(input: string, key: Partial<Key>): boolean {
    const alt = key.meta && !key.ctrl && !key.shift && !key.super && !key.hyper;
    if (alt && input === 'd' && !this.queueSelection && this.canRestoreDraft) {
      if (key.eventType !== 'repeat') this.restoreDraft();
      return true;
    }
    if (alt && input === 'q' && !this.queueSelection && this.pendingQueue.length) {
      this.queueSelection = { index: this.pendingQueue.length - 1, revision: this.queueRevision };
      this.changed();
      return true;
    }

    const selection = this.queueSelection;
    if (!selection) return false;
    const steer = alt && input === 's' && key.eventType !== 'repeat';
    const unmodified = !(key.ctrl || key.shift || key.meta || key.super || key.hyper);
    if (key.escape) {
      this.queueSelection = undefined;
      this.changed();
    } else if (steer || (unmodified && (key.upArrow || key.downArrow || (key.return && key.eventType !== 'repeat')))) {
      if (selection.revision !== this.queueRevision) {
        this.queueSelection = this.pendingQueue.length
          ? { index: Math.min(selection.index, this.pendingQueue.length - 1), revision: this.queueRevision }
          : undefined;
        this.write('대기열이 바뀌었어요. 표시된 요청을 다시 선택해 주세요.\n');
      } else if (steer) {
        const entry = this.pendingQueue[selection.index];
        if (entry && this.sendSteer(entry.text, entry.id)) {
          this.pendingQueue.splice(selection.index, 1);
          this.queueRevision++;
          this.queueSelection = undefined;
          this.changed();
        }
      } else if (key.return) {
        this.suppressRecallRepeat = true;
        this.beginQueueEdit(selection.index);
      } else {
        selection.index = Math.max(0, Math.min(this.pendingQueue.length - 1, selection.index + (key.upArrow ? -1 : 1)));
        this.changed();
      }
    }
    return true;
  }
  transcriptViewWidth = 80;
  transcriptViewRows = 18;

  transcriptViewLines() {
    return wrapAnsi(this.transcript, this.transcriptViewWidth, { hard: true }).split('\n');
  }
  private stashedDrafts: string[] = [];

  private stashDraft() {
    if (!this.draft || this.stashedDrafts.at(-1) === this.draft) return;
    this.stashedDrafts.push(this.draft);
    if (this.stashedDrafts.length > 10) this.stashedDrafts.shift();
  }

  private useDraft(value: string) {
    this.stashDraft();
    this.cancelDraft(false);
    this.draft = value;
    this.cursor = value.length;
    this.workspace = undefined;
    this.changed();
  }

  openWorkspace(view: WorkspaceView = 'menu') {
    if ((!this.enhanced && view !== 'models') || this.question || this.closed || this.queueEdit) return;
    const overlay: WorkspaceOverlay = { view, index: 0, query: '', loading: view === 'models' };
    if (view === 'queue') overlay.queue = { revision: this.queueRevision, entries: [...this.queue] };
    this.workspace = overlay;
    this.changed();
    if (view === 'models') {
      void this.loadModelIds().then(ids => {
        if (this.workspace !== overlay) return;
        const selected = this.workspaceEntries()[overlay.index];
        this.modelIds = [...new Set([...this.modelIds, ...ids])];
        overlay.index = Math.max(0, this.workspaceEntries().indexOf(selected));
        overlay.loading = false;
        this.changed();
      }, () => {
        if (this.workspace !== overlay) return;
        overlay.loading = false;
        overlay.notice = '모델 목록 조회 실패 · 알려진 모델만 표시합니다';
        this.changed();
      });
    }
  }

  workspaceEntries(): readonly string[] {
    const overlay = this.workspace;
    if (!overlay) return [];
    const query = overlay.query.toLowerCase();
    switch (overlay.view) {
      case 'menu': return WORKSPACE_ACTIONS;
      case 'queue': return overlay.queue?.entries ?? [];
      case 'history': return this.promptHistory.filter(item => item.toLowerCase().includes(query)).reverse();
      case 'models': return [...new Set([this.currentModel(), ...this.recentModels, ...this.modelIds])]
        .filter(id => /^[\p{L}\p{N}_.:/-]+$/u.test(id) && id.toLowerCase().includes(query));
      case 'transcript': return [];
    }
  }

  private handleWorkspaceKey(value: string, key: Partial<Key>) {
    const overlay = this.workspace!;
    const modified = key.ctrl || key.shift || key.meta || key.super || key.hyper;
    if (modified) return;
    if (key.escape) {
      if (!this.enhanced || overlay.view === 'menu') { this.workspace = undefined; this.changed(); }
      else this.openWorkspace();
      return;
    }
    if (overlay.view === 'transcript') {
      if (key.upArrow || key.downArrow) this.scrollTranscript(key.upArrow ? 1 : -1);
      if (key.pageUp || key.pageDown) this.scrollTranscript((key.pageUp ? 1 : -1) * this.transcriptViewRows);
      return;
    }
    const entries = this.workspaceEntries();
    if (key.upArrow || key.downArrow) {
      overlay.index = Math.max(0, Math.min(entries.length - 1, overlay.index + (key.upArrow ? -1 : 1)));
    } else if (overlay.view === 'queue' && (key.return || key.delete)) {
      const snapshot = overlay.queue!;
      if (snapshot.revision !== this.queueRevision) {
        this.openWorkspace('queue');
        this.workspace!.notice = '대기열이 바뀌었어요. 다시 선택해 주세요.';
      } else if (overlay.index < snapshot.entries.length) {
        if (key.return) this.beginQueueEdit(overlay.index);
        else {
          const [entry] = this.pendingQueue.splice(overlay.index, 1);
          this.displayTranscript.updateRequest(entry.id, '대기 취소');
          this.queueRevision++;
          this.openWorkspace('queue');
        }
      }
    } else if (key.return && overlay.view === 'menu') {
      switch (overlay.index) {
        case 0: this.openWorkspace('queue'); break;
        case 1: this.openWorkspace('history'); break;
        case 2:
          this.stashDraft();
          this.cancelDraft(false, false);
          this.workspace = undefined;
          break;
        case 3: {
          const restored = this.stashedDrafts.pop();
          if (restored !== undefined) this.useDraft(restored);
          else overlay.notice = '보관한 초안이 없어요.';
          break;
        }
        case 4: this.openWorkspace('models'); break;
        case 5:
          this.workspace = undefined;
          this.toggleStatusPanel();
          break;
        case 6: this.openWorkspace('transcript'); break;
        case 7: this.toggleWorkspaceMode(); break;
      }
    } else if (key.return && entries[overlay.index] !== undefined) {
      const item = entries[overlay.index];
      if (overlay.view === 'history') this.useDraft(item);
      if (overlay.view === 'models') {
        this.workspace = undefined;
        if (item !== this.currentModel()) this.dispatch(`/model ${item}`, false);
      }
    } else if (overlay.view === 'history' || overlay.view === 'models') {
      if (key.backspace || key.delete) {
        overlay.query = [...overlay.query].slice(0, -1).join('');
      } else if (!key.ctrl && !key.meta && !key.tab) {
        overlay.query = (overlay.query + clean(value).replace(/\n/g, '')).slice(0, 300);
      }
      overlay.index = 0;
    }
    this.changed();
  }

  private toggleWorkspaceMode() {
    this.enhanced = !this.enhanced;
    this.onWorkspaceModeChange(this.enhanced);
    this.statusScroll = 0;
    if (this.enhanced) this.openWorkspace();
    else this.workspace = undefined;
    this.changed();
  }
  get modelSuggestion() {
    return !this.question && this.cursor === this.draft.length
      ? modelCompletion(this.draft, this.modelIds)
      : undefined;
  }
  scroll = 0;
  maxScroll = 0;
  scrollTranscript(rows: number) {
    if (this.workspace?.view === 'transcript' && !this.question) {
      const max = Math.max(0, this.transcriptViewLines().length - this.transcriptViewRows);
      this.workspace.index = Math.max(0, Math.min(max, this.workspace.index + rows));
      this.changed();
      return;
    }
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + rows));
    this.changed();
  }
  statusScroll = 0;
  statusFocused = false;
  closed = false;
  prompt = '> ';
  status: () => string[] = () => [];
  busy: () => boolean = () => false;
  onInterrupt = () => {};
  onCycle = () => {};
  onInterruptPrompt = () => {};
  onSteer: (text: string, onReceipt: SteerReceipt) => boolean | string = () => false;
  enterAction: InputAction = DEFAULT_ENTER_ACTIONS.enterAction;
  ctrlEnterAction: InputAction = DEFAULT_ENTER_ACTIONS.ctrlEnterAction;
  shiftEnterAction: InputAction = DEFAULT_ENTER_ACTIONS.shiftEnterAction;
  slashEnterSubmit = true;
  steerEnabled = true;
  /** Esc stops the running turn without sending anything. Off in the legacy keymap. */
  escInterrupt = true;
  onConfigCommand?: (arg: string) => void;

  get effectiveCtrlEnterAction(): InputAction {
    return this.steerEnabled ? this.ctrlEnterAction : 'queue';
  }
  interruptKey?: InterruptKey;
  private promptHistory: string[];

  constructor(private readonly savedHistory?: PromptHistory) {
    super();
    this.promptHistory = savedHistory?.load().map(clean).filter(prompt => prompt.trim() && !prompt.trimStart().startsWith('/')) ?? [];
  }
  private historyIndex?: number;
  private preferredColumn?: number;

  private resetNavigation() {
    this.historyIndex = undefined;
    this.preferredColumn = undefined;
  }

  private moveVertical(direction: -1 | 1) {
    if (direction === -1 && this.draft === '' && this.pendingQueue.length > 0 && !this.queueEdit) {
      this.beginQueueEdit(this.pendingQueue.length - 1);
      return;
    }
    const rows = layoutDraft(this.draft, this.draftWidth);
    const index = rows.findLastIndex(row => row.positions[0].offset <= this.cursor);
    const target = rows[index + direction];
    if (target) {
      const current = rows[index].positions.findLast(position => position.offset <= this.cursor);
      this.preferredColumn ??= current?.column ?? 0;
      const column = this.preferredColumn;
      this.cursor = (target.positions.findLast(position => position.column <= column) ?? target.positions[0]).offset;
      this.changed();
      return;
    }

    if (this.historyIndex === undefined && (direction === 1 || this.draft !== '')) return;
    const next = (this.historyIndex ?? this.promptHistory.length) + direction;
    if (next < 0 || next > this.promptHistory.length) return;
    this.historyIndex = next === this.promptHistory.length ? undefined : next;
    this.draft = this.promptHistory[next] ?? '';
    this.cursor = this.draft.length;
    this.preferredColumn = undefined;
    this.changed();
  }

  private waiter?: (value: string | null) => void;
  private questions: Question[] = [];
  get question() { return this.questions[0]; }
  changed() { this.emit('change'); }
  write = (text: string) => { this.displayTranscript.append(clean(text)); this.changed(); };
  insert(text: string, pasted = false) {
    if (this.workspace && !this.question) {
      if (this.workspace.view === 'history' || this.workspace.view === 'models') {
        this.workspace.query = (this.workspace.query + clean(text).replace(/\n/g, '')).slice(0, 300);
        this.workspace.index = 0;
        this.changed();
      }
      return;
    }
    // Pasted text must never answer an approval question.
    if (pasted && this.question) return;
    if (pasted) this.queueSelection = undefined;
    const value = clean(text);
    if (this.question) this.question.draft += value.replace(/\n/g, '');
    else if (value) {
      this.resetNavigation();
      this.draft = this.draft.slice(0, this.cursor) + value + this.draft.slice(this.cursor);
      this.cursor += value.length;
      this.resetPalette();
    }
    this.changed();
  }
  submit(interrupt = false) {
    if (this.closed) return;
    if (this.question) { const q = this.questions.shift()!; q.cleanup(); q.resolve(q.draft); this.changed(); return; }
    const value = this.draft;
    if (this.queueEdit) {
      if (!value.trim()) {
        this.write('빈 요청은 전송할 수 없어요. Esc로 편집을 취소할 수 있어요.\n');
        return;
      }
      this.suppressRecallRepeat = true;
      this.finishQueueEdit(value, interrupt);
      this.rememberPrompt(value);
      return;
    }
    this.cancelDraft(false, false);
    if (!value.trim()) { this.changed(); return; }
    const config = /^\/(?:config|setting)(?:\s+([\s\S]*))?$/i.exec(value.trim());
    if (config && this.onConfigCommand) { this.onConfigCommand(config[1] ?? ''); return; }
    if (value.trim().toLowerCase() === '/ui') { this.toggleWorkspaceMode(); return; }
    if (value.trim().toLowerCase() === '/model') { this.openWorkspace('models'); return; }
    if (value.trim().toLowerCase() === '/status') { this.toggleStatusPanel(); return; }
    this.rememberPrompt(value);
    this.dispatch(value, interrupt);
  }

  private rememberPrompt(value: string) {
    if (value.trimStart().startsWith('/')) return;
    if (this.promptHistory.at(-1) !== value) {
      this.promptHistory.push(value);
      if (this.promptHistory.length > PROMPT_HISTORY_LIMIT) this.promptHistory.shift();
    }
    this.savedHistory?.append(value);
  }

  private submitSteer() {
    if (!this.sendSteer(this.draft)) return;
    this.rememberPrompt(this.draft);
    this.cancelDraft(false, false);
    this.changed();
  }

  private sendSteer(text: string, queuedId?: string): boolean {
    const value = text.trim();
    if (this.closed || !value) return false;
    if (!this.steerEnabled) {
      this.write(queuedId ? 'Steer가 꺼져 있어요. 대기 요청을 유지했어요.\n' : 'Steer가 꺼져 있어요. 초안을 유지했어요.\n');
      return false;
    }
    if (queuedId && !this.busy()) {
      this.write('실행 중인 작업이 없어 대기 요청을 유지했어요.\n');
      return false;
    }
    if (value.startsWith('/')) {
      this.write('Steer에는 일반 프롬프트를 입력해 주세요.\n');
      return false;
    }
    let hasReceipt = false;
    const accepted = this.onSteer(value, (id, status) => {
      const rowId = queuedId ?? id;
      if (status === 'pending') {
        hasReceipt = true;
        if (queuedId) this.displayTranscript.updateRequest(rowId, STEER_LABELS.pending, false);
        else this.displayTranscript.addRequest(rowId, clean(value), STEER_LABELS.pending);
      } else {
        // An unconfirmed Steer may still be read later, so its row stays updatable.
        this.displayTranscript.updateRequest(rowId, STEER_LABELS[status], status !== 'unconfirmed');
      }
      this.changed();
    });
    if (accepted !== true) {
      const reason = typeof accepted === 'string' ? accepted : '현재 요청은 Steer를 받을 수 없어요.';
      this.write(`Steer 전송 보류 · ${reason} ${queuedId ? '대기 요청' : '초안'}을 유지했어요.\n`);
      return false;
    }
    if (!hasReceipt) {
      if (queuedId) this.displayTranscript.updateRequest(queuedId, STEER_LABELS.unconfirmed);
      else this.displayTranscript.append(`\n> [${STEER_LABELS.unconfirmed}] ${clean(value)}\n`);
    }
    return true;
  }

  private dispatch(value: string, interrupt: boolean) {
    if (interrupt) this.onInterruptPrompt();
    if (this.waiter) {
      this.displayTranscript.append(`\n> ${clean(value)}\n`);
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(value);
    } else {
      const entry = { id: randomUUID(), text: value };
      if (interrupt) this.pendingQueue.unshift(entry);
      else this.pendingQueue.push(entry);
      this.queueRevision++;
      this.displayTranscript.addRequest(entry.id, clean(value), '다음 턴 대기 중');
    }
    this.changed();
  }

  /** Emergency stop: removes every queued request. Returns how many were removed. */
  clearQueued(): number {
    const removed = this.pendingQueue.splice(0);
    // A request being edited is outside the queue; it goes back at the front when the edit ends.
    if (this.queueEdit) this.queueEdit.index = 0;
    for (const entry of removed) this.displayTranscript.updateRequest(entry.id, '긴급 중지로 취소됨');
    if (removed.length) { this.queueRevision++; this.changed(); }
    return removed.length;
  }

  /** Prompt from a remote device: enters the same FIFO as a local submission (never answers a question). */
  enqueueRemote(text: string) {
    if (this.closed) return;
    const value = clean(text);
    if (!value.trim()) return;
    this.dispatch(value, false);
  }

  readLine(prompt: string, signal?: AbortSignal): Promise<string | null> {
    this.prompt = clean(prompt); this.changed();
    if (signal) return this.ask(prompt, signal);
    if (this.closed) return Promise.resolve(null);
    const value = this.takeQueuedRequest();
    if (value !== undefined) { this.changed(); return Promise.resolve(value); }
    return new Promise(resolve => { this.waiter = resolve; });
  }
  ask(prompt: string, signal?: AbortSignal): Promise<string | null> {
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const q: Question = { prompt: clean(prompt), draft: '', resolve, cleanup: () => signal?.removeEventListener('abort', abort) };
      const abort = () => { const index = this.questions.indexOf(q); if (index < 0) return; this.questions.splice(index, 1); q.cleanup(); resolve(null); this.changed(); };
      this.questions.push(q); signal?.addEventListener('abort', abort, { once: true }); this.changed();
      if (signal?.aborted) abort();
    });
  }
  key(input: string, key: Partial<Key>) {
    if (key.eventType === 'release') return;
    if (this.suppressRecallRepeat && key.eventType === 'repeat' && key.return) return;
    this.suppressRecallRepeat = false;
    // A held menu-selection key must not submit the recalled draft.
    if (this.enhanced && key.eventType === 'repeat' && key.return && !this.question) return;
    if (key.ctrl && input === 'c') { this.onInterrupt(); return; }
    if (key.ctrl && input === 'd') { this.onInterruptPrompt(); this.close(); return; }
    if (!this.question && this.queueEdit) {
      if (key.escape) {
        this.finishQueueEdit(this.queueEdit.original.text);
        return;
      }
      if ((key.meta && ['q', 'd', 's', 'm', 'p'].includes(input)) || (key.ctrl && input === 'r')) return;
    }
    if (!this.question && !this.workspace && !this.queueEdit && this.handleInlineQueue(input, key)) return;
    if (key.meta && !key.ctrl && !key.shift && !key.super && !key.hyper && input === 's') {
      if (!this.question && !this.workspace && key.eventType !== 'repeat') this.submitSteer();
      return;
    }
    if (this.enhanced && !this.question) {
      if (key.ctrl && !key.meta && !key.shift && !key.super && !key.hyper && input === 'r') {
        this.openWorkspace('history');
        return;
      }
      if (key.meta && !key.ctrl && !key.shift && (input === 'm' || input === 'p')) {
        this.openWorkspace(input === 'p' ? 'models' : 'menu');
        return;
      }
    }
    if (!this.question && this.workspace) {
      this.handleWorkspaceKey(input, key);
      return;
    }
    if (this.handleCommandPalette(input, key)) return;
    if (key.tab && key.shift && !this.question) { this.onCycle(); return; }
    if (key.tab && !this.question && this.modelSuggestion) {
      this.resetNavigation();
      this.draft = this.modelSuggestion;
      this.cursor = this.draft.length;
      this.changed();
      return;
    }
    if (key.tab && !this.question && this.panelVisible) { this.statusFocused = !this.statusFocused; this.changed(); return; }
    if (key.pageUp || key.pageDown) { if (this.statusFocused) this.statusScroll = Math.max(0, Math.min(this.status().length - 1, this.statusScroll + (key.pageUp ? -5 : 5))); else { this.scrollTranscript(key.pageUp ? 10 : -10); return; } this.changed(); return; }
    if (this.interruptKey && key.ctrl && !key.shift && !key.meta && !key.super &&
        this.interruptKey === `ctrl+${input}`) {
      if (!this.question && key.eventType !== 'repeat') this.submit(true);
      return;
    }
    if (key.escape) {
      // Menus, the palette and queue editing consumed their own Esc above.
      if (this.escInterrupt && !this.question && this.busy() && key.eventType !== 'repeat') this.onInterruptPrompt();
      return;
    }
    const enter = key.return || input === '\n' || (key.ctrl && input === 'j');
    if (enter) {
      const plain = key.return && !key.ctrl && !key.shift;
      const action = plain && this.slashEnterSubmit && this.draft.trim().startsWith('/') && !this.draft.includes('\n') ? 'queue' : plain ? this.enterAction : key.shift ? this.shiftEnterAction : this.effectiveCtrlEnterAction;
      if (this.question) {
        if (plain || (action !== 'steer' && (this.steerEnabled || key.shift))) this.submit();
        else this.write('승인 질문이 열려 있어요. Enter로 질문에 답해 주세요.\n');
      } else if (action === 'steer' && !this.steerEnabled) this.submit();
      else if (action === 'steer') {
        if (key.eventType === 'repeat') return;
        if (!this.busy()) this.submit();
        else if (this.queueEdit) this.write('대기 요청을 편집 중이에요. Enter로 편집을 접수하거나 Esc로 취소해 주세요.\n');
        else this.submitSteer();
      } else if (action === 'newline') this.insert('\n');
      else this.submit(action === 'interrupt');
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (!this.question) this.moveVertical(key.upArrow ? -1 : 1);
      return;
    }
    if (key.backspace || key.delete) {
      if (!this.question) this.resetNavigation();
      if (this.question) this.question.draft = this.question.draft.slice(0, -1);
      else if (key.delete) this.draft = this.draft.slice(0, this.cursor) + this.draft.slice(this.cursor + ([...this.draft.slice(this.cursor)][0]?.length ?? 0));
      else if (this.cursor > 0) { const previous = [...this.draft.slice(0, this.cursor)].at(-1)!; this.draft = this.draft.slice(0, this.cursor - previous.length) + this.draft.slice(this.cursor); this.cursor -= previous.length; }
      if (!this.question) this.resetPalette();
      this.changed(); return;
    }
    if (!this.question && (key.leftArrow || key.rightArrow || key.home || key.end)) {
      this.preferredColumn = undefined;
      if (key.home) this.cursor = 0; else if (key.end) this.cursor = this.draft.length;
      else if (key.leftArrow) this.cursor -= [...this.draft.slice(0, this.cursor)].at(-1)?.length ?? 0;
      else this.cursor += [...this.draft.slice(this.cursor)][0]?.length ?? 0;
      this.changed(); return;
    }
    if (!key.ctrl && !key.meta && !key.escape && !key.tab) this.insert(input);
  }
  close() {
    if (this.closed) return;
    this.workspace = undefined;
    this.queueSelection = undefined;
    this.queueEdit = undefined;
    this.closed = true; this.pendingQueue.length = 0; this.waiter?.(null); this.waiter = undefined;
    for (const q of this.questions.splice(0)) { q.cleanup(); q.resolve(null); }
    this.changed();
  }
  cancelDraft(notify = true, recover = true) {
    if (recover && this.queueEdit) {
      this.finishQueueEdit(this.queueEdit.original.text);
      return;
    }
    if (recover && this.enhanced) this.stashDraft();
    this.draft = '';
    this.cursor = 0;
    this.resetNavigation();
    this.resetPalette();
    if (notify) this.changed();
  }
}

function WorkspaceOverlayView({ input, maxRows }: { input: InteractiveInput; maxRows: number }) {
  const overlay = input.workspace!;
  const entries = input.workspaceEntries();
  const start = Math.max(0, overlay.index - maxRows + 1);
  const title = { menu: '작업 모드', queue: '대기 요청', history: '기록 검색', models: '모델 선택', transcript: '대화 기록' }[overlay.view];
  if (overlay.view === 'transcript') {
    const lines = input.transcriptViewLines();
    const end = Math.max(Math.min(lines.length, input.transcriptViewRows), lines.length - overlay.index);
    return <Box flexGrow={1} flexDirection="column" paddingX={1} overflow="hidden" borderStyle="round">
      <Text bold color="cyan" wrap="truncate-end">{title} · ↑/↓/PgUp/PgDn/휠 이동 · Esc 뒤로</Text>
      <Text>{lines.slice(Math.max(0, end - input.transcriptViewRows), end).join('\n')}</Text>
    </Box>;
  }
  const searchable = overlay.view === 'history' || overlay.view === 'models';
  return <Box flexGrow={1} flexDirection="column" paddingX={1} overflow="hidden" borderStyle="round">
    <Text bold color="cyan">{title} · ↑/↓ 이동 · Esc 뒤로</Text>
    {searchable && <Text wrap="truncate-end">검색: {overlay.query}▌</Text>}
    {overlay.view === 'queue' && <Text wrap="truncate-end">Enter 회수 후 편집 · Delete 제거</Text>}
    {overlay.view === 'models' && <Text wrap="truncate-end">Enter 선택 · 변경할 모델만 실제 API로 확인 (소량 과금)</Text>}
    {overlay.loading && <Text dimColor>모델 목록 조회 중…</Text>}
    {overlay.notice && <Text color="yellow" wrap="truncate-end">{overlay.notice}</Text>}
    {entries.length === 0 && <Text dimColor>표시할 항목이 없어요.</Text>}
    {entries.slice(start, start + maxRows).map((entry, i) =>
      <Text key={start + i} color={start + i === overlay.index ? 'cyan' : undefined} wrap="truncate-end">
        {start + i === overlay.index ? '› ' : '  '}{overlay.view === 'models' && entry === input.currentModel() ? '✓ ' : ''}{clean(entry).replaceAll('\n', ' ↵ ')}
      </Text>,
    )}
    {overlay.view === 'queue' && entries[overlay.index] !== undefined && <Box flexDirection="column" flexGrow={1} overflow="hidden">
      <Text dimColor>선택한 요청 미리 보기</Text>
      <Text>{clean(entries[overlay.index])}</Text>
    </Box>}
  </Box>;
}

function Screen({ input }: { input: InteractiveInput }) {
  const [, refresh] = useReducer(n => n + 1, 0);
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);
  useEffect(() => { const change = () => refresh(); input.on('change', change); const timer = setInterval(change, 1000); process.stdout.on('resize', change); return () => { input.off('change', change); clearInterval(timer); process.stdout.off('resize', change); }; }, [input]);
  useInput((value, key) => input.key(value, key));
  usePaste(value => input.insert(value, true));
  // Keep the final terminal column empty. Writing into it can trigger
  // terminal autowrap and shift the rows Ink clears on the next frame.
  const width = Math.max(1, (process.stdout.columns ?? 100) - 1);
  const height = Math.max(12, process.stdout.rows ?? 30);
  input.transcriptViewWidth = Math.max(1, width - 4);
  input.transcriptViewRows = Math.max(1, height - 6);
  const panelWidth = 42;
  const summaryRows = input.panelVisible ? 0 : 1;
  const side = input.panelVisible && width >= 90;
  const paneWidth = side ? width - panelWidth : width;
  const panelRows = side ? undefined : 5;
  // Reserve a cell for the cursor so drawing it cannot rewrap the draft.
  input.draftWidth = Math.max(1, paneWidth - 3);
  const rows = useMemo(() => layoutDraft(input.draft, input.draftWidth), [input.draft, input.draftWidth]);
  const questionRows = input.question ? wrapAnsi(input.question.prompt, Math.max(1, paneWidth - 2), { hard: true }).split('\n').length : 1;
  const inputLines = input.question ? Math.min(10, questionRows + 1) : Math.min(7, Math.max(2, rows.length + 1));
  const queueRows = input.question ? 0 : Math.min(input.queue.length, height < 22 ? 1 : 3);
  const selectedQueueIndex = Math.min(input.queueSelection?.index ?? input.queue.length - 1, input.queue.length - 1);
  const queueStart = Math.max(0, Math.min(selectedQueueIndex, input.queue.length - queueRows));
  const showQueue = !input.question && (queueRows > 0 || !!input.queueSelection);
  const palette = input.commandPalette;
  const paletteSelected = palette ? input.paletteHighlight(palette.choices) : 0;
  const availableRows = height - inputLines - (side || !input.panelVisible ? 6 : 11) - summaryRows - (showQueue ? queueRows + 1 : 0);
  const showPalette = palette && availableRows >= 3;
  const paletteCount = showPalette ? Math.min(palette.choices.length, 5, availableRows - 3) : 0;
  const paletteStart = Math.max(0, paletteSelected - paletteCount + 1);
  const paletteRows = showPalette ? 2 + paletteCount : 0;
  const transcriptRows = Math.max(1, availableRows - paletteRows);
  const history = useMemo(() => wrapAnsi(input.transcript, Math.max(1, paneWidth), { hard: true }).split('\n'), [input.transcript, paneWidth]);
  input.maxScroll = Math.max(0, history.length - transcriptRows);
  const end = history.length - Math.min(input.scroll, input.maxScroll);
  const visible = history.slice(Math.max(0, end - transcriptRows), end).join('\n');
  const cursorLine = rows.findLastIndex(row => row.positions[0].offset <= input.cursor);
  const draftStart = Math.max(0, cursorLine - 3);
  const visibleDraft = input.question
    ? wrapAnsi(input.question.draft, Math.max(1, paneWidth - 2), { hard: true }).split('\n').slice(0, 6).join('\n')
    : rows.slice(draftStart, draftStart + 6).map((row, index) => {
    if (draftStart + index !== cursorLine) return row.text;
    const column = row.positions.findLastIndex(position => position.offset <= input.cursor);
    // Match the layout's tab expansion when locating the cursor in displayed text.
    const offset = row.positions[column].offset;
    const displayIndex = input.draft.slice(row.positions[0].offset, offset).replaceAll('\t', ' '.repeat(Math.min(4, input.draftWidth))).length;
    return row.text.slice(0, displayIndex) + '▌' + row.text.slice(displayIndex);
  }).join('\n');
  if (!ready) return <Text>CVP UI 준비 중…</Text>;
  return <Box flexDirection="column" width={width} height={height - 1} overflow="hidden">
    <Text bold color="cyan" wrap="truncate-end">CVP CLI{input.enhanced ? ' · 작업 모드' : ''} · {input.busy() ? '작업 중' : '입력 가능'} · 전송 대기 {input.queue.length}개{input.busy() && input.escInterrupt && ' · Esc 중단'}{input.busy() && input.steerEnabled && (input.ctrlEnterAction === 'steer' ? ' · Ctrl+Enter 지시 추가' : ' · Alt+S 지시 추가')}</Text>
    {!input.panelVisible && <Text dimColor wrap="truncate-end">{input.summaryStatus().map(clean).join(' · ')}</Text>}
    {input.workspace && !input.question
      ? <WorkspaceOverlayView input={input} maxRows={Math.max(2, Math.min(8, height - 8))}/>
      : <Box flexGrow={1} flexDirection={side ? 'row' : 'column'}>
      <Box flexDirection="column" flexGrow={1} flexShrink={0} width={paneWidth} height={height - (side || !input.panelVisible ? 3 : 8) - summaryRows}>
        <Box flexGrow={1} flexShrink={1} minHeight={1} overflow="hidden"><Text wrap="wrap">{visible}</Text></Box>
        {showQueue && <Box flexDirection="column" flexShrink={0}>
          <Text color="yellow" wrap="truncate-end">
            대기 {input.queue.length}개 · {input.queueSelection ? (input.busy() && input.steerEnabled ? 'Alt+S 현재 작업에 전달 · ↑↓ 선택 · Enter 회수 · Esc 닫기' : '↑↓ 선택 · Enter 회수 · Esc 닫기') : (input.busy() && input.steerEnabled ? 'Alt+Q 선택 → Alt+S 현재 작업에 전달' : 'Alt+Q 목록 선택 · 빈 입력창 ↑ 마지막 요청 회수')}
          </Text>
          {input.queue.slice(queueStart, queueStart + queueRows).map((request, index) => {
            const position = queueStart + index;
            const selected = !!input.queueSelection && position === selectedQueueIndex;
            return <Text key={position} color={selected ? 'cyan' : undefined} wrap="truncate-end">
              {selected ? '› ' : '  '}{position + 1}. {request.replace(/\s+/g, ' ').trim()}
            </Text>;
          })}
        </Box>}
        {showPalette && <Box flexDirection="column" flexShrink={0}>
          <Text bold color="cyan" wrap="truncate-end">
            {palette.kind === 'argument'
              ? `/${palette.command.name} · ${palette.argument.name} · ↑↓/Tab 선택 · ${palette.argument.multiple ? `Space 체크 (${input.checkedTaskCount}) · ` : ''}Enter 제출`
              : '명령어 · ↑↓ 탐색 · Tab 채우기 · Enter 선택 · Esc 닫기'}
          </Text>
          <Text dimColor wrap="truncate-end">
            {palette.kind === 'argument' ? palette.argument.help : (palette.choices[paletteSelected]?.description ?? '')}
          </Text>
          {palette.choices.slice(paletteStart, paletteStart + paletteCount).map((choice, index) => {
            const selected = index + paletteStart === paletteSelected;
            const multiple = palette.kind === 'argument' && palette.argument.multiple;
            return <Text key={choice.value} color={selected ? 'cyan' : undefined} wrap="truncate-end">
              {selected ? '› ' : '  '}{multiple ? (input.paletteChecked(choice.value) ? '[x] ' : '[ ] ') : ''}
              {clean(choice.label)}{choice.description ? `  ${clean(choice.description)}` : ''}
            </Text>;
          })}
        </Box>}
        <Box borderStyle="round" borderColor={input.question ? 'yellow' : 'green'} flexDirection="column" flexShrink={0} height={inputLines + 2} overflow="hidden">
          <Text color={input.question ? 'yellow' : 'green'}>{input.question ? wrapAnsi(input.question.prompt, Math.max(1, paneWidth - 2), { hard: true }).split('\n').slice(-(inputLines - 1)).join('\n') : input.editingQueuedRequest ? '대기 요청 편집 · Esc 취소' : input.prompt + (input.canRestoreDraft ? ' · Alt+D 보관 초안 복구' : '')}</Text>
          <Text>{visibleDraft}</Text>
        </Box>
      </Box>
      {input.panelVisible && <Box width={side ? panelWidth : width} height={panelRows} borderStyle="round" borderColor={input.statusFocused ? "cyan" : "gray"} flexDirection="column" flexShrink={0} overflow="hidden"><Text bold>상태 · Tab/PgUp/PgDn 이동</Text><Text wrap="wrap">{wrapAnsi(input.status().map(clean).join('\n'), side ? panelWidth - 2 : Math.max(1, width - 2), { hard: true }).split('\n').slice(input.statusScroll).join('\n')}</Text></Box>}
    </Box>}
    <Text dimColor wrap="truncate-end">{input.modelSuggestion ? `Tab 자동완성 · ${input.modelSuggestion}` : <>{input.enhanced ? 'Alt+M 작업 메뉴 · Alt+P 모델 · Ctrl+R 기록 · ' : '/ui 작업 모드 · '}Enter {ACTION_LABELS[input.enterAction]} · Shift+Enter {ACTION_LABELS[input.shiftEnterAction]} · Ctrl+Enter {ACTION_LABELS[input.effectiveCtrlEnterAction]}{input.interruptKey ? ` · ${input.interruptKey} 중단 후 전송` : ''} · 휠/PgUp/PgDn 기록 · Shift+드래그 선택</>}</Text>
  </Box>;
}

export function startInteractiveUi(input: InteractiveInput) {
  const stdin = new InkInput(process.stdin, rows => input.scrollTranscript(rows));
  const isWindowsTerminal = process.platform === 'win32' && Boolean(process.env.WT_SESSION);
  const instance = render(<Screen input={input} />, {
    stdin,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
    maxFps: 20,
    kittyKeyboard: { mode: isWindowsTerminal ? 'enabled' : 'auto' },
  });
  process.stdout.write('\x1b[?1006h\x1b[?1000h');
  const end = () => input.close();
  process.stdin.on('end', end);
  return () => {
    process.stdin.off('end', end);
    input.close();
    try {
      process.stdout.write('\x1b[?1000l\x1b[?1006l');
      instance.unmount();
    } finally {
      stdin.dispose();
    }
  };
}

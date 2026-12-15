import { LIVE_SETTINGS, type LiveSetting } from './config.js';
import { MODE_INFO, PERMISSION_MODES } from './permissions.js';

const SETTING_HELP: Record<LiveSetting, string> = {
  keymap: '키 배치 기본값 (legacy: Enter 줄바꿈)',
  enterAction: 'Enter 동작',
  ctrlEnterAction: 'Ctrl+Enter 동작',
  shiftEnterAction: 'Shift+Enter 동작',
  slashEnterSubmit: '한 줄 /명령은 Enter로 바로 실행',
  steerEnabled: '작업 중 지시 추가(Steer) 사용',
  interruptKey: '중단 후 전송 키',
  turnDetails: '턴 종료 시 토큰·압축·캐시 상세 출력',
};
const VALUE_HELP: Record<string, string> = {
  newline: '줄바꿈', queue: '전송(작업 중이면 대기열)', interrupt: '중단 후 전송', steer: '작업 중 Steer, 대기 중 전송',
  default: 'Enter 전송 · Shift+Enter 줄바꿈 · Esc 중단', legacy: 'Enter 줄바꿈 · Ctrl+Enter 전송 · Shift+Enter 중단 후 전송',
};

/** `/config` 인자를 단계별로 완성한다: set → 항목 → 값. */
function settingChoices(arg: string): { prefix: string; query: string; more: boolean; choices: SlashChoice[] } {
  const tokens = arg.trimStart().split(/[ \t]+/);
  const query = tokens.pop() ?? '';
  const prefix = tokens.length ? tokens.join(' ') + ' ' : '';
  if (!tokens.length) return { prefix, query, more: true, choices: [{ value: 'set', label: 'set', description: '설정 항목 변경' }] };
  if (tokens[0].toLowerCase() !== 'set' || tokens.length > 2) return { prefix, query, more: false, choices: [] };
  if (tokens.length === 1) {
    return { prefix, query, more: true, choices: (Object.keys(LIVE_SETTINGS) as LiveSetting[])
      .map(key => ({ value: key, label: key, description: SETTING_HELP[key] })) };
  }
  const values: readonly string[] = Object.hasOwn(LIVE_SETTINGS, tokens[1]) ? LIVE_SETTINGS[tokens[1] as LiveSetting] : [];
  return { prefix, query, more: false, choices: values.map(value => ({ value, label: value, description: VALUE_HELP[value] })) };
}

export interface SlashChoice {
  value: string;
  label: string;
  description?: string;
}

interface SlashArgument {
  name: string;
  help: string;
  kind: 'mode' | 'model' | 'task' | 'text' | 'setting' | 'permission';
  required?: boolean;
  multiple?: boolean;
}

interface SlashCommand {
  name: string;
  description: string;
  argument?: SlashArgument;
}

const taskArgument = (multiple: boolean): SlashArgument => ({
  name: multiple ? '작업 ID (여러 개 선택 가능)' : '작업 ID',
  help: multiple ? '상태와 결과를 조회할 작업을 선택하세요.' : '중단할 작업을 선택하세요.',
  kind: 'task',
  required: true,
  multiple,
});
const PERMISSION_SUBCOMMANDS: SlashChoice[] = [
  { value: 'auto', label: 'auto', description: '문맥 자동 권한 켜기' },
  { value: 'context', label: 'context', description: '현재 허용·금지와 근거' },
  { value: 'history', label: 'history', description: '최근 판정 기록' },
  { value: 'explain', label: 'explain', description: '요청·허용 ID의 판정 근거' },
  { value: 'revoke', label: 'revoke', description: '허용 철회 또는 금지 해제' },
  { value: 'reset', label: 'reset', description: '모든 허용·금지 초기화' },
];
const modeArgument: SlashArgument = { name: '권한 모드', help: '적용할 권한 모드입니다. 비워 두면 현재 모드를 표시해요.', kind: 'mode' };
const commands: SlashCommand[] = [
  ...['config', 'setting'].map((name): SlashCommand => ({
    name, description: '입력 설정 보기 또는 변경',
    argument: { name: '설정 항목과 값', help: 'set <항목> <값> · 예: set steerEnabled false', kind: 'setting' },
  })),
  { name: 'help', description: '사용할 수 있는 명령과 입력 키 보기' },
  { name: 'checks', description: '해당 턴에서 관찰한 실행 명령과 결과 보기', argument: { name: '턴', help: '비우면 최신 턴 · turn [번호]로 턴 지정 · failed를 앞에 붙이면 실패만', kind: 'text' } },
  { name: 'review', description: '해당 턴의 패치만 모델로 읽기 전용 검토', argument: { name: '턴', help: '비우면 최신 턴 · turn [번호]로 다른 턴 지정', kind: 'text' } },
  { name: 'diff', description: '현재 Git 변경 또는 턴별 패치 보기', argument: { name: '비교 범위', help: '비우면 현재 Git 변경 · turn [번호]는 해당 턴의 파일별 패치', kind: 'text' } },
  { name: 'status', description: '상세 상태 패널 열기 또는 닫기' },
  { name: 'remote', description: '원격 제어 시작·상태·기기 페어링·중지', argument: { name: '동작', help: 'start · status · pair · stop (비우면 상태 또는 시작)', kind: 'text' } },
  { name: 'model', description: '현재 모델 확인 또는 변경', argument: { name: '모델 ID 또는 모델 필드', help: '모델 ID 또는 Provider: … Model-Group: … Model: … 형식 (선택 사항)', kind: 'model' } },
  { name: 'models', description: '조회 가능한 모델 목록 보기' },
  { name: 'mode', description: '현재 권한 확인 또는 변경', argument: modeArgument },
  { name: 'ui', description: '기존 화면과 작업 모드 사이 전환' },
  { name: 'usage', description: '토큰 사용량과 예상 비용 보기' },
  { name: 'budget', description: '세션 예산 확인 또는 이 세션의 한도 변경', argument: { name: 'USD 금액', help: '새 한도(USD). 비워 두면 현재 예산을 표시해요.', kind: 'text' } },
  { name: 'context', description: '맥락과 압축 여유 확인' },
  { name: 'autocompact', description: '자동 압축 상태와 여유 확인' },
  { name: 'cache', description: '캐시 토큰과 재사용 추정치 보기' },
  { name: 'compact', description: '현재 대화 수동 요약·압축', argument: { name: '요약 지침', help: '요약에서 중점적으로 남길 내용을 입력하세요 (선택 사항).', kind: 'text' } },
  { name: 'todos', description: '에이전트 할 일과 진행도 보기' },
  { name: 'tasks', description: '백그라운드 작업 목록 보기' },
  { name: 'task', description: '백그라운드 작업 상태와 결과 보기', argument: taskArgument(true) },
  { name: 'stop', description: '선택한 백그라운드 작업 중단', argument: taskArgument(false) },
  { name: 'clear', description: '현재 대화를 초기화하고 새 세션 시작' },
  { name: 'sessions', description: '저장된 세션 목록 보기' },
  { name: 'resume', description: '이전 세션 이어가기', argument: { name: '세션 번호 또는 ID', help: '/sessions에 나오는 번호나 ID를 입력하세요 (선택 사항).', kind: 'text' } },
  { name: 'exit', description: 'CVP 종료' },
  { name: 'quit', description: 'CVP 종료 (/exit와 동일)' },
  { name: 'permissions', description: '권한 모드 변경과 문맥 자동 권한(auto) 관리', argument: { name: '모드 또는 하위 명령', help: 'auto · context · history [개수] · explain <ID> · revoke <ID> · reset, 또는 권한 모드', kind: 'permission' } },
];

type Palette = {
  kind: 'commands';
  command?: SlashCommand;
  choices: SlashChoice[];
} | {
  kind: 'argument';
  command: SlashCommand;
  argument: SlashArgument;
  query: string;
  choices: SlashChoice[];
  /** Tokens already typed before the one being completed, kept when a choice is filled in. */
  prefix?: string;
  /** Another argument follows the completed one. */
  more?: boolean;
};

export function slashPalette(draft: string, models: readonly string[], tasks: () => SlashChoice[]): Palette | undefined {
  if (draft.includes('\n')) return;
  const match = /^\s*\/([^\s]*)(?:[ \t]+(.*))?$/.exec(draft);
  if (!match) return;
  const [, rawName, arg] = match;
  const name = rawName.toLowerCase();
  const command = commands.find(item => item.name === name);
  if (arg === undefined) {
    const choices = commands.filter(item => item.name.startsWith(name))
      .map(item => ({ value: item.name, label: `/${item.name}`, description: item.description }));
    return choices.length ? { kind: 'commands', command, choices } : undefined;
  }
  if (!command?.argument) return;
  const argument = command.argument;
  if (argument.kind === 'setting') {
    const staged = settingChoices(arg);
    const typed = staged.query.toLowerCase();
    const matches = (start: boolean) => staged.choices.filter(item => {
      const value = item.value.toLowerCase();
      return value.includes(typed) && value.startsWith(typed) === start;
    });
    return { kind: 'argument', command, argument, query: typed, prefix: staged.prefix, more: staged.more, choices: [...matches(true), ...matches(false)] };
  }
  let choices: SlashChoice[];
  switch (argument.kind) {
    case 'mode':
      choices = PERMISSION_MODES.map(mode => ({ value: mode, label: mode, description: MODE_INFO[mode].desc }));
      break;
    case 'permission':
      choices = [
        ...PERMISSION_SUBCOMMANDS,
        ...PERMISSION_MODES.filter(mode => mode !== 'auto').map(mode => ({ value: mode, label: mode, description: MODE_INFO[mode].desc })),
      ];
      break;
    case 'model':
      choices = [...new Set(models)].map(value => ({ value, label: value }));
      break;
    case 'task':
      choices = tasks();
      break;
    default:
      choices = [];
  }
  const query = arg.trim().toLowerCase();
  return {
    kind: 'argument', command, argument, query,
    choices: choices.filter(item => /^[^\s\x00-\x1f\x7f-\x9f]+$/.test(item.value) &&
      (item.value.toLowerCase().includes(query) || item.label.toLowerCase().includes(query))),
  };
}

export function selectSlashCommand(value: string): string {
  return `/${value}${commands.find(command => command.name === value)?.argument ? ' ' : ''}`;
}

import { MODE_INFO, PERMISSION_MODES } from './permissions.js';

export interface SlashChoice {
  value: string;
  label: string;
  description?: string;
}

interface SlashArgument {
  name: string;
  help: string;
  kind: 'mode' | 'model' | 'task' | 'text';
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
const modeArgument: SlashArgument = { name: '권한 모드', help: '적용할 권한 모드입니다. 비워 두면 현재 모드를 표시해요.', kind: 'mode' };
const commands: SlashCommand[] = [
  ...['config', 'setting'].map((name): SlashCommand => ({
    name, description: '입력 설정 보기 또는 변경',
    argument: { name: '설정 항목과 값', help: 'set <항목> <값> · 예: set steerEnabled false', kind: 'text' },
  })),
  { name: 'help', description: '사용할 수 있는 명령과 입력 키 보기' },
  { name: 'status', description: '상세 상태 패널 열기 또는 닫기' },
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
  { name: 'permissions', description: '현재 권한 확인 또는 변경 (/mode와 동일)', argument: modeArgument },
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
  let choices: SlashChoice[];
  switch (argument.kind) {
    case 'mode':
      choices = PERMISSION_MODES.map(mode => ({ value: mode, label: mode, description: MODE_INFO[mode].desc }));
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

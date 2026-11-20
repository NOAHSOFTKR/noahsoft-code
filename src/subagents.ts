import type { AgentDefinition, Options } from '@anthropic-ai/claude-agent-sdk';

export const SUBAGENT_NAMES = ['explorer', 'reviewer'] as const;
export const SUBAGENT_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'TaskStop', 'mcp__cvp_progress__update_todos', 'mcp__cvp_progress__get_todos', ...(process.platform === 'win32' ? ['PowerShell'] : [])];

/** 턴 한도 기본값. 실제 비용 상한은 세션 예산이 맡고, 이 값은 같은 자리를 맴도는 실행만 끊는다. 0이면 한도 없음. */
export const SUBAGENT_MAX_TURNS = 60;
/** 응답도 도구 진행도 없는 시간의 기본 한도(초). 가장 긴 셸 명령 제한(10분)보다 길게 둔다. 0이면 끔. */
export const SUBAGENT_IDLE_SECONDS = 900;

export function subagentDefinitions(effort?: Options['effort'], turnLimit = SUBAGENT_MAX_TURNS): Record<string, AgentDefinition> {
  const maxTurns = turnLimit > 0 ? turnLimit : undefined;
  const prompt = 'You are a CVP CLI subagent. You may read, edit, and run commands only under the assigned permission policy. Work only inside the parent working directory and explicitly allowed additional directories unless your assigned permission mode is fullbypass. Never delegate further or bypass permission denials. Coordinate file ownership with the parent and avoid concurrent edits to the same file. When update_todos is available, maintain your own pending/in_progress/completed work list and mark completion only after verification. Report concrete findings with file paths and distinguish facts from uncertainty. Answer in the user\'s language.';
  return {
    explorer: {
      description: 'Explore code, locate implementations, and explain project structure. Use for independent research tasks.',
      prompt, tools: SUBAGENT_TOOLS.filter(name=>!name.startsWith('mcp__')), model: 'inherit', effort, maxTurns, background: false,
    },
    reviewer: {
      description: 'Review code changes for logical errors, security issues, edge cases, and consistency. Use for independent verification.',
      prompt, tools: SUBAGENT_TOOLS.filter(name=>!name.startsWith('mcp__')), model: 'inherit', effort, maxTurns, background: false,
    },
  };
}

/** Validate delegation and keep it local, synchronous, and on the configured model. */
export function delegationInput(input: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!SUBAGENT_NAMES.some((name) => name === input.subagent_type)) return undefined;
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || typeof input.description !== 'string' || !input.description.trim()) return undefined;
  if (input.isolation !== undefined || input.run_in_background === true) return undefined;
  return { description: input.description, prompt: input.prompt, subagent_type: input.subagent_type, run_in_background: false };
}

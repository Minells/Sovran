/**
 * How a model that reasons is controlled. Servers disagree: templates of open models read `chat_template_kwargs`
 * (vLLM, SGLang), OpenAI's API has `reasoning_effort`. Nothing is sent unless the user sets this for a model.
 */
export type ReasoningControl = 'chat-template' | 'openai';
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'max';

export interface ReasoningOptions {
  control: ReasoningControl;
  /** Missing: the server's own default. */
  effort?: ReasoningEffort;
  /** Sends the model its own earlier reasoning back, which some models need while they work with tools. */
  preserve?: boolean;
}

export const REASONING_CONTROLS = ['chat-template', 'openai'] as const satisfies readonly ReasoningControl[];

export const REASONING_EFFORTS: Record<ReasoningControl, readonly ReasoningEffort[]> = {
  'chat-template': ['off', 'high', 'max'],
  openai: ['low', 'medium', 'high'],
};

/** The request fields for the option. */
export function reasoningFields({ control, effort, preserve }: ReasoningOptions): Record<string, unknown> {
  if (control === 'openai') return effort ? { reasoning_effort: effort } : {};
  const kwargs = {
    ...(effort ? { enable_thinking: effort !== 'off' } : {}),
    ...(effort && effort !== 'off' ? { reasoning_effort: effort } : {}),
    ...(preserve === undefined ? {} : { clear_thinking: !preserve }),
  };
  return Object.keys(kwargs).length ? { chat_template_kwargs: kwargs } : {};
}

/** The least reasoning the control allows, for requests that need none (a summary). */
export function leastReasoning(control: ReasoningControl): ReasoningOptions {
  return { control, effort: REASONING_EFFORTS[control][0]! };
}

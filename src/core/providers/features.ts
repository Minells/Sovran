import { ProviderError, errorFromException, type ProviderErrorKind } from './errors';
import { leastReasoning, type ReasoningControl } from './reasoning';
import type { LearnedCapabilities } from './capabilities';
import type { ChatProvider, ChatRequest, ModelConfig } from './types';
import { CACHE_PROMPT_TOKENS, type FeatureResult } from '../../shared/features';

/**
 * "Check features": what a server really does with the fields Sovran would like to use. Servers do not declare it, so
 * each feature is tried with a short request. Runs only when the user asks.
 */

/** A red square of 64 by 64 pixels. */
const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAT0lEQVR42u3PQQkAAAgEsItw/dMZxQi+hcEKLNO+FgEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQGBywLQTQDx3uY1cQAAAABJRU5ErkJggg==';

/** Errors that say nothing about a feature: the check cannot go on. */
const FATAL = new Set(['auth', 'not_found', 'network', 'tls', 'timeout', 'redirect', 'cancelled', 'rate_limit']);

/** `field`: the status says that the request is wrong, not the server. */
interface Refusal {
  refused: string;
  kind: ProviderErrorKind;
  field: boolean;
}

interface Reply {
  text: string;
  reasoning: boolean;
  toolCalled: boolean;
  promptTokens?: number;
  cachedTokens?: number;
  /** Milliseconds until the first part of the reply. */
  firstMs: number;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const count = (n: number) => n.toLocaleString('en-US');

/** What the check teaches about the model, as changes to what was learned before (`undefined` forgets a refusal). */
export type FeatureLesson = Partial<Record<Exclude<keyof LearnedCapabilities, 'updatedAt'>, unknown>>;

/**
 * Tries every feature, one request at a time, and reports each result as it arrives. Throws a ProviderError when the
 * server cannot be used at all.
 */
export async function checkFeatures(
  provider: ChatProvider,
  model: ModelConfig,
  o: { signal: AbortSignal; nonce: string; now: () => number; onResult: (result: FeatureResult) => void },
): Promise<FeatureLesson> {
  const lesson: FeatureLesson = {};
  let reasonsByDefault = false;

  const ask = async (request: Partial<ChatRequest> & Pick<ChatRequest, 'messages'>): Promise<Reply> => {
    const started = o.now();
    const reply: Reply = { text: '', reasoning: false, toolCalled: false, firstMs: 0 };
    for await (const ev of provider.streamChat({ model: model.id, maxTokens: 1024, sessionId: o.nonce, ...request }, o.signal)) {
      if (ev.type !== 'usage' && ev.type !== 'finish') reply.firstMs ||= Math.max(1, o.now() - started);
      if (ev.type === 'text') reply.text += ev.text;
      else if (ev.type === 'reasoning') reply.reasoning = true;
      else if (ev.type === 'tool_call_delta') reply.toolCalled = true;
      else if (ev.type === 'usage') {
        reply.promptTokens = ev.promptTokens ?? reply.promptTokens;
        reply.cachedTokens = ev.cachedTokens ?? reply.cachedTokens;
      }
    }
    if (/<think>/i.test(reply.text)) reply.reasoning = true;
    return reply;
  };
  /** The reply, or the refusal of a server that otherwise works. */
  const attempt = async (request: Parameters<typeof ask>[0]): Promise<{ reply: Reply } | Refusal> => {
    try {
      return { reply: await ask(request) };
    } catch (e) {
      const error = e instanceof ProviderError ? e : errorFromException(e, { url: provider.id });
      if (o.signal.aborted || FATAL.has(error.kind)) throw error;
      return { refused: error.message, kind: error.kind, field: error.status === 400 || error.status === 422 };
    }
  };
  const user = (content: string) => [{ role: 'user' as const, content }];

  // Tool calls
  const tools = await attempt({
    messages: user('What is the weather in Rome? Use the tool.'),
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Returns the weather in a city.',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        },
      },
    ],
  });
  if ('refused' in tools) {
    if (tools.kind === 'tools_unsupported') lesson.toolMode = 'prompted';
    o.onResult({
      id: 'tools',
      state: 'no',
      detail: `Refused: ${tools.refused}`,
      advice: 'Sovran describes the tools in the prompt instead. With vLLM, native calls need --enable-auto-tool-choice and a --tool-call-parser.',
    });
  } else {
    reasonsByDefault ||= tools.reply.reasoning;
    if (tools.reply.toolCalled) lesson.toolMode = 'native';
    o.onResult(
      tools.reply.toolCalled
        ? { id: 'tools', state: 'yes', detail: 'The model called the test tool.' }
        : {
            id: 'tools',
            state: 'unknown',
            detail: 'The server accepted the tool, but the model did not call it.',
            advice: 'If the agent writes its calls as text, set Tools to "prompted" for this model, or ask for the tool-call parser of the server.',
          },
    );
  }

  // Token counts
  const counts = await attempt({ messages: user('Reply with OK.'), tokenCounts: true });
  const countsAccepted = !('refused' in counts);
  if (countsAccepted) reasonsByDefault ||= counts.reply.reasoning;
  if (countsAccepted) lesson.tokenCounts = undefined;
  else if (counts.field && !('refused' in tools)) lesson.tokenCounts = false;
  const counted = countsAccepted && counts.reply.promptTokens !== undefined;
  o.onResult(
    counted
      ? { id: 'tokenCounts', state: 'yes', detail: 'The server reports the tokens of each answer.' }
      : {
          id: 'tokenCounts',
          state: 'no',
          detail: countsAccepted ? 'The server accepted the request but sent no counts.' : `Refused: ${(counts as Refusal).refused}`,
          advice: 'Sovran estimates the size of the context instead.',
        },
  );

  // Cache reuse: a prompt nobody sent before, twice.
  const words = `Session ${o.nonce}. ${'The quick brown fox jumps over the lazy dog. '.repeat(CACHE_PROMPT_TOKENS / 10)}`;
  const long = { messages: user(`${words}\nReply with OK.`), tokenCounts: countsAccepted };
  const first = await attempt(long);
  const second = 'refused' in first ? first : await attempt(long);
  if ('refused' in first || 'refused' in second) {
    o.onResult({ id: 'cache', state: 'unknown', detail: `Refused: ${'refused' in first ? first.refused : (second as Refusal).refused}` });
  } else {
    const times = `First words after ${seconds(second.reply.firstMs)}, ${seconds(first.reply.firstMs)} the first time.`;
    const { cachedTokens, promptTokens } = second.reply;
    const faster = first.reply.firstMs > 300 && second.reply.firstMs < first.reply.firstMs / 2;
    const report = 'To see the reused tokens in Sovran, ask for them on the server: with vLLM, --enable-prompt-tokens-details.';
    const off =
      'Long chats are slow without it. Ask whoever runs the server whether prefix caching is on and, with several replicas, whether one chat always reaches the same one (see sessionHeader in config.yaml).';
    if (cachedTokens) {
      const of = promptTokens ? ` of ${count(promptTokens)}` : '';
      o.onResult({ id: 'cache', state: 'yes', detail: `${count(cachedTokens)}${of} tokens reused. ${times}` });
    } else if (faster) o.onResult({ id: 'cache', state: 'yes', detail: `Judging by the time. ${times}`, advice: report });
    else if (cachedTokens === 0) o.onResult({ id: 'cache', state: 'no', detail: `No tokens reused. ${times}`, advice: off });
    else o.onResult({ id: 'cache', state: 'unknown', detail: `The server does not say, and the time does not show it. ${times}`, advice: `${report} ${off}` });
  }

  // Reasoning control
  const control: ReasoningControl = model.reasoning?.control ?? 'chat-template';
  const less = await attempt({ messages: user('What is 17 times 23?'), reasoning: leastReasoning(control) });
  if ('refused' in less) {
    if (model.reasoning && less.field) lesson.reasoningRefused = control;
    o.onResult({
      id: 'reasoning',
      state: 'no',
      detail: `Refused (${control}): ${less.refused}`,
      ...(model.reasoning ? { advice: 'Try the other control for this model.' } : {}),
    });
  } else {
    if (model.reasoning) lesson.reasoningRefused = undefined;
    const set = model.reasoning ? {} : { advice: `Set Reasoning to "${control}" for this model to choose how much it reasons.` };
    if (less.reply.reasoning && control === 'chat-template')
      o.onResult({ id: 'reasoning', state: 'no', detail: 'Accepted, but the model reasoned anyway.' });
    else if (!reasonsByDefault)
      o.onResult({ id: 'reasoning', state: 'unknown', detail: 'Accepted, but this model shows no reasoning to begin with.' });
    else if (less.reply.reasoning) o.onResult({ id: 'reasoning', state: 'unknown', detail: 'Accepted. At the lowest effort the model still reasons.', ...set });
    else o.onResult({ id: 'reasoning', state: 'yes', detail: 'The model answered without reasoning when asked to.', ...set });
  }

  // Images
  const image = await attempt({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${RED_PNG}` } },
          { type: 'text', text: 'What color is this image? Answer with one word.' },
        ],
      },
    ],
  });
  if ('refused' in image) {
    if (image.kind === 'vision_unsupported') lesson.vision = false;
    o.onResult({ id: 'images', state: 'no', detail: `Refused: ${image.refused}`, advice: 'Sovran sends the names of attached images only.' });
  } else if (/\bred\b/i.test(image.reply.text)) {
    lesson.vision = undefined;
    o.onResult({ id: 'images', state: 'yes', detail: 'The model recognized the color of a test image.' });
  } else {
    o.onResult({
      id: 'images',
      state: 'unknown',
      detail: 'The server accepted a test image, but the model did not describe it.',
      advice: 'If it answers as if there were no image, set "vision": false for this model.',
    });
  }
  return lesson;
}

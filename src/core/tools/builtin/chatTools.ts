import { z } from 'zod';
import { ASK_USER } from '../groups';
import { LARGE_CONTEXT_WINDOW } from '../../context/scaling';
import { taskProgress } from '../../../shared/taskList';
import { ToolError, defineTool } from '../types';

/** How many questions a request may ask: more would turn the agent into a form. */
export const MAX_QUESTIONS = 3;
const DECIDE = 'Choose the most reasonable option yourself, continue, and state the assumption in your final answer.';

export const askUserTool = defineTool({
  name: ASK_USER,
  risk: 'read',
  description:
    'Ask the user one question with 2 to 5 ready answers; they may also type another. ' +
    'Ask only when the answer changes the work and cannot be found in the workspace, and before doing work it could undo. ' +
    `Otherwise choose yourself and say what you assumed. At most ${MAX_QUESTIONS} per request. Do not ask for permission: actions have their own approval.`,
  schema: z
    .object({
      question: z.string().trim().min(1).max(300),
      options: z
        .array(
          z
            .object({
              label: z.string().trim().min(1).max(80),
              detail: z.string().trim().max(160).optional().describe('One line: what choosing it means.'),
            })
            .strict(),
        )
        .min(2)
        .max(5)
        .describe('Best option first.'),
    })
    .strict(),
  label: (a) => a.question,
  async execute(a, ctx) {
    if (!ctx.ask) throw new ToolError(`The user cannot be asked here. ${DECIDE}`);
    const answer = await ctx.ask(a);
    if (answer === 'limit') return { content: `You have already asked ${MAX_QUESTIONS} questions in this request. ${DECIDE}`, summary: 'not asked' };
    return answer === undefined
      ? { content: `The user skipped the question. ${DECIDE}`, summary: 'skipped' }
      : { content: `The user answered: ${answer}`, summary: answer };
  },
});

export const updateTasksTool = defineTool({
  name: 'update_tasks',
  risk: 'read',
  minContextWindow: LARGE_CONTEXT_WINDOW,
  description:
    'Show the user the steps of a request that takes three or more. Send the whole list each time, with one step in progress. ' +
    'Always call it in the same response as your other tool calls, never alone: a separate step costs time. Not for short requests.',
  schema: z
    .object({
      tasks: z
        .array(
          z
            .object({
              text: z.string().trim().min(1).max(120).describe('What the step does, in a few words.'),
              state: z.enum(['todo', 'doing', 'done']),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict(),
  label: (a) => taskProgress(a.tasks),
  async execute(a, ctx) {
    ctx.setTasks?.(a.tasks);
    const progress = taskProgress(a.tasks);
    return { content: `Task list saved: ${progress} done.`, summary: progress };
  },
});

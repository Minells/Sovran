import { z } from 'zod';
import { REASONING_CONTROLS, REASONING_EFFORTS } from '../providers/reasoning';

/** The `reasoning` option of a model, the same in Settings, in `config.yaml` and in the provider form. */
export const reasoningSchema = z
  .strictObject({
    control: z.enum(REASONING_CONTROLS),
    effort: z.enum(['off', 'low', 'medium', 'high', 'max']).optional(),
    preserve: z.boolean().optional(),
  })
  .superRefine((r, ctx) => {
    const allowed = REASONING_EFFORTS[r.control];
    if (r.effort && !allowed.includes(r.effort)) {
      ctx.addIssue({
        code: 'custom',
        path: ['effort'],
        message: `With control: ${r.control}, effort is one of ${allowed.join(', ')}.`,
      });
    }
  });

/** Headers that belong to the request itself, or that carry credentials, never the chat's identifier. */
const TAKEN_HEADER = /^(?:accept|content-.*|host|connection|transfer-encoding|cookie|(?:proxy-)?authorization|api-?key|x-api-key)$/i;

/** The provider's `sessionHeader`: the name of a header, never a credential's. */
export const sessionHeaderSchema = z
  .string()
  .trim()
  .max(100)
  .regex(/^[A-Za-z0-9-]+$/, 'Use letters, digits and - only.')
  .refine((name) => !TAKEN_HEADER.test(name), 'Choose a header that nothing else uses, for example X-Session-Id.');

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

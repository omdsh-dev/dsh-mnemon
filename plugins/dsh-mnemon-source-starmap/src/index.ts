import { z } from 'zod'
import { signalKey, emptySignal, foldActivity, type ActivityState } from './activity.ts'

export const inject = ['sessionProjections']

interface ProjectionHost {
  sessionProjections: {
    register(definition: {
      key: string
      stateVersion: number
      stateSchema: z.ZodType
      init: typeof emptySignal
      apply: typeof foldActivity
      wire: {
        viewSchema: z.ZodType
        view: (state: ActivityState) => ActivityState['view']
        summary: false
      }
    }): Promise<unknown> | unknown
  }
}

export async function apply(ctx: ProjectionHost): Promise<void> {
  const schema = z.object({
    changed: z.number().int().nonnegative(),
    hits: z.array(z.object({
      id: z.string().max(300),
      space: z.string().max(256),
      doc: z.boolean(),
      at: z.number(),
    })).max(128),
  })
  await ctx.sessionProjections.register({
    key: signalKey,
    stateVersion: 2,
    stateSchema: z.object({ cut: z.number().int().nonnegative(), view: schema }),
    init: emptySignal,
    apply: foldActivity,
    wire: { viewSchema: schema, view: state => state.view, summary: false },
  })
}

import type { Context } from '@deepseek-ai/cordis'
import { provideService } from './core/cordis.ts'
import { prepareStarterResolution } from './starter-resolution.ts'

export const name = 'dsh-mnemon-starter'
export const provide = ['mnemonStarterReady']

export async function apply(ctx: Context): Promise<void> {
  await prepareStarterResolution(ctx)
  provideService(ctx, 'mnemonStarterReady', true)
}

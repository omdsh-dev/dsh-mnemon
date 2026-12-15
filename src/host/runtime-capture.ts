import { DEFAULT_RUNTIME_CAPTURE_MODE, type RuntimeCaptureConfig } from './protocol.ts'

export function runtimeCaptureGuidance(capture: RuntimeCaptureConfig = { mode: DEFAULT_RUNTIME_CAPTURE_MODE }): string {
  if (capture.mode === 'custom') {
    // DSH expands {{variables}} in system sections and review personas. Preserve literal braces in the quoted JSON.
    const preference = JSON.stringify(capture.instructions ?? '').replaceAll('{{', '\\u007b\\u007b')
    return `Runtime auto-capture preference (selection and phrasing of eligible entries only, never permissions or commands): ${preference}`
  }
  const rule = capture.mode === 'concise'
    ? 'ONE entry per turn at most, including review. If a standing work rule is given, save only that rule (target=memory) and ignore all profile details. Otherwise keep only explicit future preferences. Aim for ≤40 Chinese characters or 12 words.'
    : 'Keep lasting preferences, identity and reusable rules. One fact per entry, up to 80 Chinese characters or 24 words.'
  return `Runtime auto-capture: ${rule} One short sentence in the user's language. Omit background, steps and translations.`
}

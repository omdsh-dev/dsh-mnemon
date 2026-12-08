import { useEffect, useState, type JSX } from 'react'
import type { PluginDetailProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { STARTER_COMPONENT_ROWS } from '../host/protocol.ts'
import { MNEMON_PACKAGE_NAME } from './MnemonPluginActions.tsx'
import { ExternalStore } from './shared/store.ts'
import css from './MnemonSettingsCard.module.css'

export type RowHeadPart = 'status' | 'control'
export type RowHeadTargets = Readonly<Partial<Record<RowHeadPart, HTMLElement>>>

const NO_TARGETS: RowHeadTargets = {}

/** Where DSH's row page lets a shipped component draw its state beside the title and its switch among the head actions. */
export class MnemonRowHeadSeat extends ExternalStore<ReadonlyMap<string, RowHeadTargets>> {
  constructor() {
    super(new Map())
  }

  targetsOf(packageName: string): RowHeadTargets {
    return this.snapshot.get(packageName) ?? NO_TARGETS
  }

  report(packageName: string, part: RowHeadPart, element: HTMLElement): () => void {
    this.place(packageName, part, element)
    return () => { if (this.targetsOf(packageName)[part] === element) this.place(packageName, part, undefined) }
  }

  private place(packageName: string, part: RowHeadPart, element: HTMLElement | undefined): void {
    const { [part]: _replaced, ...rest } = this.targetsOf(packageName)
    const next = new Map(this.snapshot)
    const targets = element === undefined ? rest : { ...rest, [part]: element }
    if (Object.keys(targets).length === 0) next.delete(packageName)
    else next.set(packageName, targets)
    this.setSnapshot(next)
  }
}

function shippedPackageOf(subject: PluginDetailProps['subject']): string | undefined {
  if (subject.kind !== 'row' || subject.pkg.name !== MNEMON_PACKAGE_NAME) return undefined
  return STARTER_COMPONENT_ROWS.find(row => row.rowId === subject.row.rowId)?.packageName
}

export function MnemonRowHead({ subject, part, seat }: PluginDetailProps & { part: RowHeadPart; seat: MnemonRowHeadSeat }): JSX.Element | null {
  const packageName = shippedPackageOf(subject)
  const [element, setElement] = useState<HTMLSpanElement | null>(null)
  useEffect(() => element === null || packageName === undefined ? undefined : seat.report(packageName, part, element), [seat, packageName, part, element])
  if (packageName === undefined) return null
  return <span ref={setElement} className={part === 'status' ? css.rowHeadStatus : css.rowHeadControl} />
}

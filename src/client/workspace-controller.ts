import { useSyncExternalStore } from 'react'
import { ExternalStore } from './shared/store.ts'

export interface MnemonWorkspaceSnapshot {
  readonly open: boolean
}

const CLOSED_SNAPSHOT: MnemonWorkspaceSnapshot = Object.freeze({ open: false })
const OPEN_SNAPSHOT: MnemonWorkspaceSnapshot = Object.freeze({ open: true })

export class MnemonWorkspaceController extends ExternalStore<MnemonWorkspaceSnapshot> {
  constructor() {
    super(CLOSED_SNAPSHOT)
  }

  readonly isOpen = (): boolean => this.snapshot.open

  open(): void { this.setOpen(true, true) }
  close(): void { this.setOpen(false) }

  private setOpen(open: boolean, reassert = false): void {
    if (this.snapshot.open === open && !reassert) return
    this.setSnapshot(open ? OPEN_SNAPSHOT : CLOSED_SNAPSHOT, reassert)
  }
}

export function useWorkspaceOpen(controller: MnemonWorkspaceController): boolean {
  return useSyncExternalStore(controller.subscribe, controller.isOpen, controller.isOpen)
}

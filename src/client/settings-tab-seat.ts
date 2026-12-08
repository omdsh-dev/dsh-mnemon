import { ExternalStore } from './shared/store.ts'

export type SettingsTab = 'composition' | 'storage' | 'general'

/** The settings page's open tab, kept while DSH unmounts the page for a component page and mounts it again on the way back. */
export class MnemonSettingsTabSeat extends ExternalStore<SettingsTab> {
  constructor() {
    super('composition')
  }

  readonly choose = (tab: SettingsTab): void => {
    this.setSnapshot(tab)
  }
}

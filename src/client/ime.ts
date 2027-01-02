export const OPEN_MENU_SELECTOR = '[role="menu"]:not([hidden]):not([aria-hidden="true"]), '
  + '[role="listbox"]:not([hidden]):not([aria-hidden="true"]), [data-menu-popup]:not([hidden]):not([aria-hidden="true"])'

export interface ComposableKeyEvent {
  readonly isComposing?: boolean | undefined
  readonly keyCode?: number | undefined
  readonly nativeEvent?: { readonly isComposing?: boolean | undefined; readonly keyCode?: number | undefined } | undefined
}

export function isImeComposing(event: ComposableKeyEvent): boolean {
  return event.isComposing === true || event.keyCode === 229
    || event.nativeEvent?.isComposing === true || event.nativeEvent?.keyCode === 229
}

export interface InputKeyActions {
  onEscape?: (() => boolean | void) | undefined
  onEnter?: (() => void) | undefined
  multiline?: boolean | undefined
}

export function handleInputKeyDown(
  event: ComposableKeyEvent & { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; preventDefault(): void; stopPropagation(): void },
  actions: InputKeyActions,
): void {
  if (isImeComposing(event)) return
  if (event.key === 'Escape' && actions.onEscape !== undefined) {
    if (actions.onEscape() !== false) { event.preventDefault(); event.stopPropagation() }
    return
  }
  if (event.key === 'Enter' && actions.onEnter !== undefined && (actions.multiline === true ? (event.metaKey === true || event.ctrlKey === true) : (!event.shiftKey && !event.altKey))) {
    event.preventDefault()
    actions.onEnter()
  }
}

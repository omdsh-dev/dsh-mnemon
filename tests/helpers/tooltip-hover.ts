import { fireEvent } from '@testing-library/react'

export function installHoverMatchMedia(): void {
  if (typeof window === 'undefined' || typeof window.matchMedia === 'function') return
  window.matchMedia = ((query: string) => ({
    matches: query === '(any-hover: hover)',
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
}

export function hoverTooltip(element: Element): void {
  installHoverMatchMedia()
  fireEvent.mouseEnter(element)
  fireEvent.pointerEnter(element, { pointerType: 'mouse' })
}

export function unhoverTooltip(element: Element): void {
  fireEvent.mouseLeave(element)
  fireEvent.pointerLeave(element, { pointerType: 'mouse' })
}

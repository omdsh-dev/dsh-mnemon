// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useEffect, useRef, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { transform } from 'lightningcss'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { MnemonClient } from '../src/client/api.ts'
import { consumeMnemonAnchor, dispatchMnemonAnchor } from '../src/client/anchor.ts'
import { MnemonChangeSignal } from '../src/client/change-signal.ts'
import { ChangeSignal } from '../src/client/shared/store.ts'
import { CompositionBoard, type LayerSettings } from '../src/client/CompositionBoard.tsx'
import type { MnemonSourceManagementClient } from '../src/client/dsh-context.ts'
import { locate, Reveal, TARGET } from '../src/client/feedback.tsx'
import { translateEn } from '../src/client/locales.ts'
import { MnemonDialog } from '../src/client/MnemonDialog.tsx'
import { MnemonWorkbench } from '../src/client/MnemonWorkbench.tsx'
import { createMemorySourcePageClient } from '../src/client/page-client.tsx'
import { SearchField, SelectField } from '../src/client/page-controls.tsx'
import { I18nContext } from '../src/client/page-kit.tsx'
import { MnemonRowHeadSeat } from '../src/client/row-head.tsx'
import { SourceManagementPage } from '../src/client/SourceManagementPage.tsx'
import { MnemonTooltip } from '../src/client/tooltip.tsx'
import { useSourceCatalog } from '../src/client/use-source-catalog.ts'
import { useWorkspaceStatus } from '../src/client/use-workspace-status.ts'
import { useViewFeedback } from '../src/client/view-feedback.tsx'
import { MnemonViewStore, useViewStore, useViewStoreSelector } from '../src/client/view-store.ts'
import { MnemonWorkspaceController, useWorkspaceOpen } from '../src/client/workspace-controller.ts'
import { MnemonSidebarWorkspaceHost } from '../src/client/workspace-mount.tsx'
import type { ClientConnectionHandle, Config, MemoryPluginEntryView, MemorySourceManagementCatalog, MemorySourceManagementInstance, MemorySourceManagementResult, MemoryViewConfigurationRequest, MemoryViewDashboard, StatusView } from '../src/host/protocol.ts'
import { settingsScope } from './helpers/settings-scope.ts'
import { hoverTooltip, installHoverMatchMedia, unhoverTooltip } from './helpers/tooltip-hover.ts'

const tooltipRuntime = vi.hoisted(() => ({ pointerOnly: false, describeWithId: undefined as string | undefined, pointerDownCalls: 0 }))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async importOriginal => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-client-ui-primitives')>()
  const React = await import('react'), ReactDOM = await import('react-dom')
  function PointerOnlyTooltip(props: { label: string | (() => string); delayMs?: number; focusDelayMs?: number; disabled?: boolean; portal?: boolean; children: import('react').ReactElement<Record<string, unknown>> }) {
    const { label, delayMs = 0, focusDelayMs = 0, disabled = false, portal = false, children } = props
    const [visibleState, setVisibleState] = React.useState(false)
    const showTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null), triggers = React.useRef({ hover: false, focus: false })
    const childRef = (children as unknown as { ref?: import('react').Ref<HTMLElement> | null }).ref
    const mergedRef = React.useCallback((el: HTMLElement | null) => {
      if (typeof childRef === 'function') childRef(el)
      else if (childRef != null) (childRef as { current: HTMLElement | null }).current = el
    }, [childRef])
    const cancelShow = React.useCallback(() => { if (showTimer.current !== null) { clearTimeout(showTimer.current); showTimer.current = null } }, [])
    React.useEffect(() => { if (disabled) { cancelShow(); triggers.current = { hover: false, focus: false }; setVisibleState(false) }; return cancelShow }, [cancelShow, disabled])
    const showAfter = (ms: number) => {
      cancelShow()
      if (ms <= 0) { if (!disabled) setVisibleState(true); return }
      showTimer.current = setTimeout(() => { showTimer.current = null; if (!disabled) setVisibleState(true) }, ms)
    }
    const childDescribedBy = children.props['aria-describedby'] as string | undefined
    const anchor = React.cloneElement(children, {
      ref: mergedRef,
      'aria-describedby': tooltipRuntime.describeWithId !== undefined ? [childDescribedBy, tooltipRuntime.describeWithId].filter(Boolean).join(' ') : childDescribedBy,
      onPointerEnter: (e: import('react').PointerEvent<HTMLElement>) => { (children.props.onPointerEnter as ((ev: typeof e) => void) | undefined)?.(e); if (e.pointerType !== 'touch') { triggers.current.hover = true; showAfter(delayMs) } },
      onPointerLeave: (e: import('react').PointerEvent<HTMLElement>) => { (children.props.onPointerLeave as ((ev: typeof e) => void) | undefined)?.(e); triggers.current.hover = false; cancelShow(); setVisibleState(false) },
      onPointerDown: (e: import('react').PointerEvent<HTMLElement>) => { (children.props.onPointerDown as ((ev: typeof e) => void) | undefined)?.(e); tooltipRuntime.pointerDownCalls += 1; triggers.current.hover = false; cancelShow(); setVisibleState(false) },
      onClick: (e: import('react').MouseEvent<HTMLElement>) => { (children.props.onClick as ((ev: typeof e) => void) | undefined)?.(e); triggers.current.focus = false; cancelShow(); setVisibleState(false) },
      onFocus: (e: import('react').FocusEvent<HTMLElement>) => { (children.props.onFocus as ((ev: typeof e) => void) | undefined)?.(e); triggers.current.focus = true; showAfter(focusDelayMs) },
      onBlur: (e: import('react').FocusEvent<HTMLElement>) => { (children.props.onBlur as ((ev: typeof e) => void) | undefined)?.(e); triggers.current.focus = false; cancelShow(); if (!triggers.current.hover) setVisibleState(false) },
    })
    const bubble = visibleState && !disabled ? React.createElement('span', { role: 'tooltip', 'data-portal': portal || undefined }, typeof label === 'function' ? label() : label) : null
    return React.createElement(React.Fragment, null, anchor, portal && bubble !== null ? ReactDOM.createPortal(bubble, document.body) : bubble)
  }
  return { ...actual, Tooltip: (props: Parameters<typeof actual.Tooltip>[0]) => React.createElement((tooltipRuntime.pointerOnly ? PointerOnlyTooltip : actual.Tooltip) as typeof actual.Tooltip, props) }
})

const resizeObservers = new Set<{ target: Element; notify: () => void }>()
installHoverMatchMedia()
globalThis.ResizeObserver = class {
  private readonly entries: Array<{ target: Element; notify: () => void }> = []
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element): void {
    const entry = { target, notify: () => this.callback([{ target, borderBoxSize: [{ inlineSize: 120, blockSize: 28 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver) }
    this.entries.push(entry); resizeObservers.add(entry); entry.notify()
  }
  unobserve(target: Element): void { for (const entry of this.entries) if (entry.target === target) resizeObservers.delete(entry) }
  disconnect(): void { for (const entry of this.entries) resizeObservers.delete(entry); this.entries.length = 0 }
} as unknown as typeof ResizeObserver

const matchMediaDescriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia')
const setMatchMedia = (options: { reduced?: boolean; mobile?: boolean } = {}): void => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((q: string) => ({
      matches: q === '(any-hover: hover)' ? options.mobile !== true : q.includes('max-width') ? options.mobile === true : q.includes('prefers-reduced-motion') && options.reduced === true,
      media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true),
    } satisfies MediaQueryList)),
  })
}
const setOverflow = (el: Element, scrollWidth: number, clientWidth: number): void => {
  Object.defineProperties(el, { scrollWidth: { configurable: true, value: scrollWidth }, clientWidth: { configurable: true, value: clientWidth } })
}
const notifyResize = (target: Element): void => act(() => { for (const entry of resizeObservers) if (entry.target === target) entry.notify() })

const pluginEntry = (entryId: string, packageName: string, typeId: string, role: MemoryPluginEntryView['roles'][number], label: string, enabled: boolean, config: Record<string, number> = {}): MemoryPluginEntryView => ({
  entryId, packageName, typeId, roles: [role], label: { en: label, 'zh-CN': label }, description: { en: label, 'zh-CN': label },
  fields: [], provides: role === 'strategy-extension' ? [] : [{ id: role, exclusive: false }], requires: role === 'source' ? [] : ['source'], requiredBy: [], enabled, active: enabled, writable: true, config,
})
const makeDashboard = (overrides: Partial<MemoryViewDashboard> = {}): MemoryViewDashboard => ({
  revision: 'rev-1', writable: true, strategyTypeId: 'default-three-tier', diagnostics: [], pluginInstallation: { supported: false, suggestions: [] },
  entries: [
    pluginEntry('strategy-main', 'dsh-mnemon-strategy-default-three-tier', 'default-three-tier', 'strategy', 'Layered strategy', true, { budget: 4096 }),
    pluginEntry('source-runtime', 'dsh-mnemon-source-runtime', 'runtime', 'source', 'Runtime Memory', true, { limit: 10 }),
    pluginEntry('ext-capture', 'dsh-mnemon-strategy-auto-capture', 'auto-capture', 'strategy-extension', 'Active capture', false, { threshold: 2 }),
  ],
  sources: [{ sourceInstanceKey: 'runtime/default', sourceTypeId: 'runtime', packageName: 'dsh-mnemon-source-runtime', role: 'working-context', label: 'Runtime Memory' }], ...overrides,
})
const makeSourceInstance = (sourceInstanceKey: string, revision = 'r1'): MemorySourceManagementInstance => ({
  sourceInstanceKey, sourceTypeId: 'health', packageName: 'dsh-mnemon-source-health', role: 'records', availability: 'ready', revision, capabilities: ['read', 'write'],
  management: { label: `Health (${sourceInstanceKey})`, description: 'Health settings', fields: [{ key: 'endpoint', label: 'Endpoint', input: 'url', required: true }, { key: 'token', label: 'Token', input: 'secret', required: false, secret: true }] },
})

afterEach(() => {
  tooltipRuntime.pointerOnly = false; tooltipRuntime.describeWithId = undefined; tooltipRuntime.pointerDownCalls = 0
  cleanup(); resizeObservers.clear()
  if (matchMediaDescriptor === undefined) Reflect.deleteProperty(window, 'matchMedia')
  else Object.defineProperty(window, 'matchMedia', matchMediaDescriptor)
  installHoverMatchMedia(); document.body.style.overflow = ''; vi.useRealTimers(); vi.restoreAllMocks()
})

describe('client workbench agility, modal/tooltip coordination & async invariants', () => {
  it('coordinates MnemonDialog focus trapping, dismissal guards, open SelectField menus, and cross-stacking with DSH Modal', async () => {
    setMatchMedia({ reduced: true })
    const outerClose = vi.fn(), innerClose = vi.fn()
    const first = render(<>
      <MnemonDialog title="Outer Dialog" closeLabel="Close Outer" onClose={outerClose}><input aria-label="Outer Input" /></MnemonDialog>
      <MnemonDialog title="Inner Confirm" closeLabel="Close Inner" onClose={innerClose}>
        <button type="button">Confirm Yes</button><button type="button" tabIndex={-1}>Skip</button><input type="hidden" value="x" />
      </MnemonDialog>
    </>)
    const innerYes = screen.getByRole('button', { name: 'Confirm Yes' }), innerCloseBtn = screen.getByRole('button', { name: 'Close Inner' })
    expect(document.activeElement).toBe(innerCloseBtn)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true }); expect(document.activeElement).toBe(innerYes)
    fireEvent.keyDown(window, { key: 'Tab' }); expect(document.activeElement).toBe(innerCloseBtn)

    const backdrop = screen.getByRole('dialog', { name: 'Inner Confirm' }).parentElement!
    window.dispatchEvent(Object.defineProperty(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }), 'isComposing', { value: true }))
    fireEvent.keyDown(innerCloseBtn, { key: 'Escape', isComposing: false, keyCode: 229 })
    fireEvent(backdrop, Object.defineProperties(new Event('pointerdown', { bubbles: true, cancelable: true }), { button: { value: 2 }, isPrimary: { value: true } }))
    fireEvent(backdrop, Object.defineProperties(new Event('pointerdown', { bubbles: true, cancelable: true }), { button: { value: 0 }, isPrimary: { value: false } }))
    for (const [k, v] of [['role', 'menu'], ['data-menu-popup', '']] as const) {
      const overlay = document.createElement('div'); overlay.setAttribute(k, v); document.body.append(overlay)
      fireEvent.pointerDown(backdrop, { button: 0 }); fireEvent.keyDown(innerCloseBtn, { key: 'Escape' }); overlay.remove()
    }
    expect(innerClose).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' }); expect(innerClose).toHaveBeenCalledTimes(1); expect(outerClose).not.toHaveBeenCalled()
    first.rerender(<MnemonDialog title="Outer Dialog" closeLabel="Close Outer" onClose={outerClose}><input aria-label="Outer Input" /></MnemonDialog>)
    fireEvent.pointerDown(screen.getByRole('dialog', { name: 'Outer Dialog' }).parentElement!, { button: 0 }); expect(outerClose).toHaveBeenCalledTimes(1)
    first.unmount()

    const trigger = Object.assign(document.createElement('button'), { textContent: 'Open' }), nextFocus = Object.assign(document.createElement('button'), { textContent: 'Next' })
    document.body.append(trigger, nextFocus); trigger.focus()
    const busyView = render(<MnemonDialog title="Busy" closeLabel="Close" busy onClose={vi.fn()}><p>Wait</p></MnemonDialog>)
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Busy' }))
    trigger.disabled = true; nextFocus.focus(); busyView.unmount()
    expect(document.activeElement).toBe(nextFocus); trigger.remove(); nextFocus.remove()

    const menuDialogClose = vi.fn()
    const menuView = render(<MnemonDialog title="Menu Host" closeLabel="Close Menu Host" onClose={menuDialogClose}>
      <SelectField label="Mode" value="auto" options={[{ value: 'auto', label: 'Automatic' }, { value: 'manual', label: 'Manual' }]} onChange={vi.fn()} />
      <button type="button">Trailing</button>
    </MnemonDialog>)
    const selectTrigger = screen.getByRole('button', { name: /Mode/u }); selectTrigger.focus()
    fireEvent.keyDown(selectTrigger, { key: 'ArrowDown', isComposing: false, keyCode: 229 }); expect(selectTrigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(selectTrigger, { key: 'ArrowDown' }); expect(selectTrigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(selectTrigger, { key: 'Tab' })
    const menuItem = screen.getByRole('menuitem', { name: 'Automatic' }); expect(document.activeElement).toBe(menuItem)
    fireEvent.keyDown(menuItem, { key: 'Tab', shiftKey: true })
    await waitFor(() => expect(selectTrigger.getAttribute('aria-expanded')).toBe('false'))
    expect(document.activeElement).toBe(selectTrigger); expect(menuDialogClose).not.toHaveBeenCalled(); menuView.unmount()

    const bgMnemon = vi.fn(), fgModal = vi.fn()
    const stack1 = render(<>
      <MnemonDialog title="BG" closeLabel="Close BG" onClose={bgMnemon}><button type="button">BG Btn</button></MnemonDialog>
      <Modal open title="FG" closeLabel="Close FG" onClose={fgModal}><button type="button">FG Last</button></Modal>
    </>)
    const fgLast = screen.getByRole('button', { name: 'FG Last' }); fgLast.focus(); fireEvent.keyDown(fgLast, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close FG' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(fgModal).toHaveBeenCalledTimes(1); expect(bgMnemon).not.toHaveBeenCalled(); stack1.unmount()

    const bgModal = vi.fn(), fgMnemon = vi.fn()
    const stack2 = render(<>
      <Modal open title="Base Modal" closeLabel="Close Base" onClose={bgModal}><button type="button">Base</button></Modal>
      <MnemonDialog title="Top Confirm" closeLabel="Close Top" onClose={fgMnemon}><input aria-label="Confirm Input" /><button type="button">Confirm Action</button></MnemonDialog>
    </>)
    const confirmInput = screen.getByLabelText('Confirm Input'); confirmInput.focus(); expect(fireEvent.keyDown(confirmInput, { key: 'Tab' })).toBe(true)
    const confirmAction = screen.getByRole('button', { name: 'Confirm Action' }); confirmAction.focus(); fireEvent.keyDown(confirmAction, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close Top' }))
    document.body.focus(); fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(fgMnemon).toHaveBeenCalledTimes(1); expect(bgModal).not.toHaveBeenCalled(); stack2.unmount()
  })

  it('preserves React 18/19 ref hygiene, withdraws on scroll/unclip/disable, and forwards DSH 0.4.0 PointerEvent Tooltip handlers', () => {
    const errorSpy = vi.spyOn(console, 'error')
    const scrollBox = document.createElement('div'); document.body.append(scrollBox)
    const refs: Array<HTMLElement | null> = []
    const view = render(<MnemonTooltip label="Clipped id" onlyWhenClipped><button type="button" ref={el => { refs.push(el) }} data-testid="clip-btn">Clipped id</button></MnemonTooltip>, { container: scrollBox })
    expect(errorSpy.mock.calls.some(args => String(args[0]).includes('`ref` is not a prop'))).toBe(false)
    const clipBtn = screen.getByTestId('clip-btn')
    expect(refs).toContain(clipBtn)
    setOverflow(clipBtn, 260, 90); hoverTooltip(clipBtn); expect(screen.getByRole('tooltip').textContent).toBe('Clipped id')
    setOverflow(clipBtn, 90, 90); notifyResize(clipBtn); expect(screen.queryByRole('tooltip')).toBeNull(); unhoverTooltip(clipBtn)

    view.rerender(<MnemonTooltip label="Refresh"><button type="button" data-testid="act-btn">Refresh</button></MnemonTooltip>)
    const actBtn = screen.getByTestId('act-btn')
    hoverTooltip(actBtn); expect(screen.getByRole('tooltip').textContent).toBe('Refresh')
    fireEvent.scroll(scrollBox); expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.mouseMove(actBtn); hoverTooltip(actBtn); expect(screen.getByRole('tooltip').textContent).toBe('Refresh')
    view.rerender(<MnemonTooltip label="Refresh"><button type="button" data-testid="act-btn" disabled>Refresh</button></MnemonTooltip>)
    expect(screen.queryByRole('tooltip')).toBeNull(); view.unmount(); scrollBox.remove()

    tooltipRuntime.pointerOnly = true; tooltipRuntime.describeWithId = 'shared-desc tooltip-desc'
    const events: string[] = []
    render(<MnemonTooltip label="Pointer action">
      <button type="button" data-testid="ptr-btn" aria-describedby="own-desc shared-desc"
        onPointerEnter={() => events.push('pEnter')} onPointerMove={() => events.push('pMove')} onPointerLeave={() => events.push('pLeave')}
        onPointerDown={() => events.push('pDown')} onPointerCancel={() => events.push('pCancel')} onClick={() => events.push('click')}
        onMouseEnter={() => events.push('mEnter')} onMouseMove={() => events.push('mMove')} onMouseLeave={() => events.push('mLeave')}
        onFocus={() => events.push('focus')} onBlur={() => events.push('blur')}>Run</button>
    </MnemonTooltip>)
    const btn = screen.getByTestId('ptr-btn')
    expect(btn.getAttribute('aria-describedby')).toBe('own-desc shared-desc tooltip-desc')
    expect(btn.hasAttribute('data-mnemon-tooltip-anchor')).toBe(true)
    fireEvent.pointerEnter(btn, { pointerType: 'mouse' }); expect(screen.getByRole('tooltip').textContent).toBe('Pointer action')
    fireEvent.pointerMove(btn, { pointerType: 'mouse' }); fireEvent.pointerLeave(btn, { pointerType: 'mouse' }); expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.focus(btn); expect(screen.getByRole('tooltip').textContent).toBe('Pointer action')
    fireEvent.blur(btn); expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerEnter(btn, { pointerType: 'mouse' }); fireEvent.pointerDown(btn, { pointerType: 'mouse' })
    expect(tooltipRuntime.pointerDownCalls).toBe(1); expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerEnter(btn, { pointerType: 'mouse' }); fireEvent.pointerCancel(btn, { pointerType: 'mouse' }); expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.mouseEnter(btn); fireEvent.mouseMove(btn); fireEvent.mouseLeave(btn); fireEvent.click(btn)
    expect(events).toEqual(['pEnter', 'pMove', 'pLeave', 'focus', 'blur', 'pEnter', 'pDown', 'pEnter', 'pCancel', 'mEnter', 'mMove', 'mLeave', 'click'])
  })

  it.each([
    { label: 'DSH 0.2.1 MouseEvent Tooltip', pointerOnly: false },
    { label: 'DSH 0.4.0 PointerEvent Tooltip', pointerOnly: true },
  ])('prevents nested card tooltips and inner interactive controls from stacking or sticking ($label)', ({ pointerOnly }) => {
    tooltipRuntime.pointerOnly = pointerOnly
    render(<div>
      <MnemonTooltip label="Click card to resync">
        <article data-testid="card" tabIndex={0}>
          <MnemonTooltip label="uuid-123"><strong data-testid="uuid">Space</strong></MnemonTooltip>
          <button type="button" role="switch" aria-checked="true" data-testid="sw">Active</button>
          <MnemonTooltip label="Clipped description" onlyWhenClipped><p data-testid="clipped">Clipped description</p></MnemonTooltip>
          <MnemonTooltip label="12 memories" onlyWhenClipped><span data-testid="unclipped">12 memories</span></MnemonTooltip>
          <button type="button" data-testid="edit">Edit</button>
          <MnemonTooltip label={undefined}><span><button type="button" data-testid="del">Delete</button></span></MnemonTooltip>
          <MnemonTooltip label="Last space"><span data-testid="locked-wrap" tabIndex={0}><button type="button" data-testid="locked" disabled>Locked</button></span></MnemonTooltip>
        </article>
      </MnemonTooltip>
      <MnemonTooltip label="Sibling toolbar"><button type="button" data-testid="sibling">Toolbar</button></MnemonTooltip>
    </div>)
    const card = screen.getByTestId('card'), clipped = screen.getByTestId('clipped'), unclipped = screen.getByTestId('unclipped')
    const uuid = screen.getByTestId('uuid'), locked = screen.getByTestId('locked'), sibling = screen.getByTestId('sibling')
    setOverflow(clipped, 340, 100); setOverflow(unclipped, 80, 100)
    const enter = (el: Element) => { if (!pointerOnly) fireEvent.mouseEnter(el); fireEvent.pointerEnter(el, { pointerType: 'mouse' }) }
    const move = (el: Element) => { if (!pointerOnly) fireEvent.mouseMove(el); fireEvent.pointerMove(el, { pointerType: 'mouse' }) }
    const leave = (el: Element) => { if (!pointerOnly) fireEvent.mouseLeave(el); fireEvent.pointerLeave(el, { pointerType: 'mouse' }) }
    const tooltips = () => screen.queryAllByRole('tooltip').map(el => el.textContent)

    enter(card); move(card); expect(tooltips()).toEqual(['Click card to resync'])
    move(clipped); enter(clipped); expect(tooltips()).toEqual(['Clipped description'])
    leave(clipped); move(unclipped); enter(unclipped); expect(tooltips()).toEqual([])
    leave(unclipped); move(uuid); enter(uuid); expect(tooltips()).toEqual(['uuid-123'])
    leave(uuid); move(screen.getByTestId('edit')); expect(tooltips()).toEqual([])
    move(screen.getByTestId('del')); expect(tooltips()).toEqual([])
    move(locked); enter(locked.parentElement!); expect(tooltips()).toEqual(['Last space'])
    leave(locked.parentElement!); move(screen.getByTestId('sw')); expect(tooltips()).toEqual([])
    move(card); expect(tooltips()).toEqual(['Click card to resync'])
    enter(sibling); expect(tooltips()).toEqual(['Sibling toolbar'])
    fireEvent(window, new Event('blur')); expect(tooltips()).toEqual([])
    move(sibling); expect(tooltips()).toEqual(['Sibling toolbar'])
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    fireEvent(document, new Event('visibilitychange')); expect(tooltips()).toEqual([])
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    fireEvent(document, new Event('visibilitychange'))
    leave(sibling); leave(card); expect(tooltips()).toEqual([])
  })

  it('guards MnemonSidebarWorkspaceHost workspace ticks, SearchField Escape, overlays, and CompositionBoard search/memoization', async () => {
    let workspacesValue = { items: [{ workspaceId: 'w1', title: 'W1', path: '/tmp/w1' }, { workspaceId: 'w2', title: 'W2', path: '/tmp/w2' }] }
    const wsListeners = new Set<() => void>()
    const sessionsSnap = { byId: { s1: { cwd: '/tmp/w1' } } }
    const currentSessionSnap = { key: 's1', hooks: {}, keyedHooks: {}, props: {} }
    const localeSnap = { active: 'en' as const, locales: [], revision: 0 }
    const pages = [{ id: 'skills/catalog', sourceTypeId: 'skills', pageId: 'catalog', label: 'Skills', order: 10, navigation: { primary: true } }] as const
    const connection = {
      isLoopback: true,
      rpc: { call: vi.fn(async (_ch: string, ep: string) => {
        if (ep === 'status-summary' || ep === 'status') return { ok: true as const, value: { healthy: true, commandFound: true, version: '0.2.0', writeEnabled: true, memoryBodies: [] } }
        if (ep === 'source-management-catalog') return { ok: true as const, value: { generationId: 'g1', sources: [{ sourceInstanceKey: 'skills/default', sourceTypeId: 'skills', packageName: 'dsh-mnemon-source-skills', role: 'procedural', availability: 'ready', revision: 'r1', capabilities: ['read'], management: { label: 'Skills', description: 'Skills' } }] } }
        return { ok: true as const, value: { entries: [] } }
      }) },
    } as unknown as ClientConnectionHandle
    const controller = new MnemonWorkspaceController(); controller.open()
    const column = document.createElement('div'); column.setAttribute('data-pane', 'conversation'); document.body.append(column)
    function ControlledSearch() { const [q, setQ] = useState('initial-filter'); return <SearchField label="Search skills" value={q} onChange={e => setQ(e.target.value)} /> }

    const host = render(<MnemonSidebarWorkspaceHost
      controller={controller} connection={connection as never}
      settingsScope={settingsScope<Config>({ status: 'ready', value: {}, writable: true, mode: 'host' })}
      sessions={{ list: { getSnapshot: () => sessionsSnap, subscribe: () => () => {} } } as never}
      workspaces={{ list: { getSnapshot: () => workspacesValue, subscribe: (l: () => void) => { wsListeners.add(l); return () => wsListeners.delete(l) } } } as never}
      currentSession={{ getSnapshot: () => currentSessionSnap, subscribe: () => () => {} } as never}
      localeRuntime={{ getSnapshot: () => localeSnap, subscribe: () => () => {} } as never}
      sourcePageDirectory={{ getSnapshot: () => pages, subscribe: () => () => {} } as never}
      renderSlot={(() => <ControlledSearch />) as never} t={translateEn}
    />)
    const skillsTab = await screen.findByRole('tab', { name: 'Skills' })
    const rpcCount = (connection.rpc.call as ReturnType<typeof vi.fn>).mock.calls.length
    act(() => { workspacesValue = { items: workspacesValue.items.map(item => ({ ...item })) }; for (const l of wsListeners) l() })
    expect((connection.rpc.call as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(rpcCount)

    fireEvent.keyDown(screen.getByRole('tab', { name: translateEn('nav.status') }), { key: 'ArrowRight', keyCode: 229 })
    expect(skillsTab.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(skillsTab)
    const searchInput = (await screen.findByRole('textbox', { name: 'Search skills' })) as HTMLInputElement
    fireEvent.keyDown(searchInput, { key: 'Escape', isComposing: false, keyCode: 229 }); expect(searchInput.value).toBe('initial-filter')
    fireEvent.keyDown(searchInput, { key: 'Escape' }); expect(searchInput.value).toBe(''); expect(controller.isOpen()).toBe(true)

    for (const [attr, val] of [['role', 'listbox'], ['data-menu-popup', '']] as const) {
      const el = document.createElement('div'); el.setAttribute(attr, val); document.body.append(el)
      fireEvent.keyDown(searchInput, { key: 'Escape' }); expect(controller.isOpen()).toBe(true); el.remove()
    }
    window.dispatchEvent(Object.defineProperty(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }), 'isComposing', { value: true }))
    expect(controller.isOpen()).toBe(true)
    fireEvent.keyDown(searchInput, { key: 'Escape' }); expect(controller.isOpen()).toBe(false)
    host.unmount(); column.remove()

    setMatchMedia({ reduced: true })
    const boardDashboard = makeDashboard({ entries: [...makeDashboard().entries, ...Array.from({ length: 8 }, (_, i) => pluginEntry(`ext-${i}`, `acme-ext-${i}`, `ext-${i}`, 'strategy-extension', `Enhancement ${i}`, i % 2 === 0))] })
    const boardConn = { isLoopback: true, rpc: { call: vi.fn(async () => ({ ok: true as const, value: boardDashboard })) } } as unknown as ClientConnectionHandle
    const dialogClose = vi.fn()
    function BoardInDialog({ tick }: { tick: number }) {
      const [c] = useState(() => new MnemonClient(boardConn))
      const view = useViewStore(c, 0)
      const inlineLayers: LayerSettings = { set: async () => { void tick } }
      return <MnemonDialog title="Board" closeLabel="Close" onClose={dialogClose}><CompositionBoard view={view} system={null} layers={inlineLayers} readOnly={false} language="en" t={translateEn} /></MnemonDialog>
    }
    const boardView = render(<BoardInDialog tick={0} />)
    const boardSearch = (await screen.findByRole('searchbox', { name: 'Search components' })) as HTMLInputElement
    fireEvent.change(boardSearch, { target: { value: 'Enhancement 3' } })
    const sw = screen.getByRole('switch', { name: 'Enhancement 3' })
    boardView.rerender(<BoardInDialog tick={1} />); expect(screen.getByRole('switch', { name: 'Enhancement 3' })).toBe(sw)
    fireEvent.keyDown(boardSearch, { key: 'Escape' }); expect(boardSearch.value).toBe(''); expect(dialogClose).not.toHaveBeenCalled()
    fireEvent.keyDown(boardSearch, { key: 'Escape' }); expect(dialogClose).toHaveBeenCalledTimes(1)
  })

  it('deduplicates store snapshots, guards page-client & SourceManagementPage races, and enforces React 19 Reveal inert', async () => {
    let serverDashboard = makeDashboard(), holdRefresh: (() => void) | undefined, interceptRefresh = false
    const store = new MnemonViewStore({
      viewDashboard: vi.fn(async () => { if (interceptRefresh) await new Promise<void>(r => { holdRefresh = r }); return structuredClone(serverDashboard) }),
      applyView: vi.fn(async (cfg: MemoryViewConfigurationRequest) => {
        serverDashboard = { ...serverDashboard, revision: `rev-${Number(serverDashboard.revision.slice(4)) + 1}`, strategyTypeId: cfg.strategyTypeId, entries: serverDashboard.entries.map(e => cfg.entries[e.entryId] === undefined ? e : { ...e, enabled: cfg.entries[e.entryId]!.enabled, active: cfg.entries[e.entryId]!.enabled, config: structuredClone(cfg.entries[e.entryId]!.config) }) }
        return { saved: true as const }
      }),
    } as unknown as MnemonClient)
    let notices = 0
    const unsubStore = store.subscribe(() => { notices += 1 })
    await store.load()
    const snap1 = store.getSnapshot(), count1 = notices
    await store.load(); expect(notices).toBe(count1); expect(store.getSnapshot()).toBe(snap1)
    await store.configure('options:ext-capture', snap1.dashboard!.entries[2]!, { threshold: 5 })
    serverDashboard = { ...serverDashboard, revision: 'rev-99', entries: serverDashboard.entries.map(e => e.entryId === 'ext-capture' ? { ...e, config: { threshold: 99 } } : e) }
    await store.load(); expect(store.getSnapshot().change).toMatchObject({ origin: 'external' })

    interceptRefresh = true
    const applyP = store.setEnabled('component:ext-capture', [{ entry: store.getSnapshot().dashboard!.entries[2]!, enabled: true }])
    await waitFor(() => expect(holdRefresh).toBeTypeOf('function'))
    void store.load(); interceptRefresh = false; serverDashboard = { ...serverDashboard, revision: 'rev-101' }
    act(() => { holdRefresh!() }); await applyP
    await waitFor(() => expect(store.getSnapshot().dashboard?.revision).toBe('rev-101'))

    let sliceRenders = 0
    function SliceProbe() { sliceRenders += 1; return <span>{useViewStoreSelector(store, s => s.status)}</span> }
    const sp = render(<SliceProbe />)
    serverDashboard = { ...serverDashboard, revision: 'rev-102', entries: serverDashboard.entries.map(e => e.entryId === 'ext-capture' ? { ...e, config: { threshold: 102 } } : e) }
    await act(async () => { await store.load() })
    expect(sliceRenders).toBe(1); sp.unmount(); unsubStore()

    const wc = new MnemonWorkspaceController()
    let imp = 0, reactCount = 0
    const stopWc = wc.subscribe(() => { imp += 1 })
    function OpenProbe() { reactCount += 1; return <output>{String(useWorkspaceOpen(wc))}</output> }
    const op = render(<OpenProbe />)
    act(() => { wc.open(); wc.open(); wc.open() }); expect(imp).toBe(3); expect(reactCount).toBe(2); stopWc(); op.unmount()

    vi.useFakeTimers()
    for (const sig of [new ChangeSignal(40), new MnemonChangeSignal(40)]) {
      const fn = vi.fn(); const stop = sig.subscribe(fn)
      sig.bump(); sig.cancel(); vi.advanceTimersByTime(80); expect(fn).not.toHaveBeenCalled()
      sig.bump(); vi.advanceTimersByTime(40); expect(fn).toHaveBeenCalledTimes(1); stop()
    }
    for (let i = 0; i < 70; i += 1) dispatchMnemonAnchor({ page: 'status', sessionId: `ephemeral-${i}` })
    expect(consumeMnemonAnchor('ephemeral-0')).toBeNull(); expect(consumeMnemonAnchor('ephemeral-69')).toMatchObject({ page: 'status' })

    setMatchMedia({ reduced: false })
    const revView = render(<Reveal><div data-testid="rev">Notice</div></Reveal>)
    const revRoot = screen.getByTestId('rev').parentElement!.parentElement as HTMLDivElement
    expect(revRoot.inert).toBe(false)
    revView.rerender(<Reveal>{false}</Reveal>)
    expect(revRoot.getAttribute('data-state')).toBe('closing'); expect(revRoot.inert).toBe(true); expect(revRoot.hasAttribute('inert')).toBe(true)
    act(() => { vi.advanceTimersByTime(80) }); revView.rerender(<Reveal>{null}</Reveal>)
    act(() => { vi.advanceTimersByTime(80) }); revView.rerender(<Reveal>{undefined}</Reveal>)
    expect(document.querySelector('[data-state="closing"]')).toBe(revRoot)
    act(() => { vi.advanceTimersByTime(65) }); expect(document.querySelector('[data-state="closing"]')).toBeNull(); revView.unmount()

    const host = document.createElement('div'), target = document.createElement('div')
    target.setAttribute(TARGET, 'strategy'); host.append(target); document.body.append(host)
    locate(host, ['strategy']); vi.advanceTimersByTime(900); locate(host, ['strategy']); vi.advanceTimersByTime(700)
    expect(target.hasAttribute('data-mnemon-flash')).toBe(true)
    vi.advanceTimersByTime(800); expect(target.hasAttribute('data-mnemon-flash')).toBe(false); host.remove()
    vi.useRealTimers()

    const seat = new MnemonRowHeadSeat(), seatFn = vi.fn(), badge = document.createElement('span')
    const stopSeat = seat.subscribe(seatFn)
    seat.report('pkg', 'status', badge); seat.report('pkg', 'status', badge); expect(seatFn).toHaveBeenCalledTimes(1); stopSeat()

    let resolveRead!: (v: MemorySourceManagementResult) => void, resolveMut!: (v: MemorySourceManagementResult) => void, liveRev = 'r-live-1'
    const seenRev: Array<string | undefined> = []
    const pageClient = createMemorySourcePageClient({
      sourceInstanceKey: 'docs/default', get revision() { return liveRev },
      read: vi.fn(() => new Promise<MemorySourceManagementResult>(r => { resolveRead = r })),
      mutate: vi.fn((_op, _in, opts) => { seenRev.push(opts.expectedRevision); return new Promise<MemorySourceManagementResult>(r => { resolveMut = r }) }),
    })
    const m1 = pageClient.mutate('w1', { a: 1 }, true), r1 = pageClient.read('peek')
    resolveRead({ revision: '', value: 'empty' }); await r1; resolveMut({ revision: '', value: 'partial' }); await m1
    liveRev = 'r-live-2'
    const m2 = pageClient.mutate('w2', { a: 2 }, true), r2 = pageClient.read('stale')
    resolveRead({ revision: 'r-live-1', value: 'old' }); await r2; resolveMut({ revision: 'r-committed', value: 'ok' }); await m2
    const m3 = pageClient.mutate('w3', { a: 3 }, true); resolveMut({ revision: 'r-next', value: 'ok' }); await m3
    expect(seenRev).toEqual(['r-live-1', 'r-live-2', 'r-committed'])
  })

  it('guards SourceManagementPage drafts/revisions/cross-instance saves, Status/Catalog polling & ViewFeedback store swaps', async () => {
    let endpointVal = 'https://a.example.test', resolvePendingA!: (v: MemorySourceManagementResult) => void
    const clientFor = (key: string, revision: string, hold = false): MnemonSourceManagementClient => ({
      sourceInstanceKey: key, revision,
      read: vi.fn(async () => ({ revision, value: { values: { endpoint: key === 'source:b' ? 'https://b.example.test' : endpointVal } } })),
      mutate: vi.fn((_op, input) => hold
        ? new Promise<MemorySourceManagementResult>(r => { resolvePendingA = r })
        : Promise.resolve((() => { if (typeof (input as { endpoint?: string }).endpoint === 'string') endpointVal = (input as { endpoint: string }).endpoint; return { revision: 'r3', value: {} } })())),
    })
    const cA1 = clientFor('source:a', 'r1'), cA2 = clientFor('source:a', 'r2'), cA3 = clientFor('source:a', 'r3'), cHoldA = clientFor('source:a', 'r3', true), cB = clientFor('source:b', 'r1')
    let rerenderPage!: ReturnType<typeof render>['rerender']
    const renderSrc = (key: string, rev: string, mgmt: MnemonSourceManagementClient, onMut: () => void) => <I18nContext.Provider value={translateEn}><SourceManagementPage instance={makeSourceInstance(key, rev)} instances={[makeSourceInstance('source:a', rev), makeSourceInstance('source:b')]} management={mgmt} onSelect={vi.fn()} onMutate={onMut} /></I18nContext.Provider>
    const onMutate: () => void = vi.fn(() => rerenderPage(renderSrc('source:a', 'r3', cA3, onMutate)))
    const pageView = render(renderSrc('source:a', 'r1', cA1, onMutate)); rerenderPage = pageView.rerender
    const endpointInput = (await screen.findByLabelText(/^Endpoint/u)) as HTMLInputElement, tokenInput = screen.getByLabelText(/^Token/u) as HTMLInputElement
    await waitFor(() => expect(endpointInput.value).toBe('https://a.example.test'))
    fireEvent.change(endpointInput, { target: { value: 'https://edited.example.test' } }); fireEvent.change(tokenInput, { target: { value: 'sec-123' } })
    pageView.rerender(renderSrc('source:a', 'r2', cA2, onMutate))
    expect(endpointInput.value).toBe('https://edited.example.test'); expect(cA2.read).not.toHaveBeenCalled()
    fireEvent.submit(endpointInput.closest('form')!); await waitFor(() => expect(cA3.read).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status').textContent).toBe(translateEn('sourcePage.configSaved')); expect(tokenInput.value).toBe('')

    const nopMutate = vi.fn()
    pageView.rerender(renderSrc('source:a', 'r3', cHoldA, nopMutate))
    fireEvent.change(endpointInput, { target: { value: 'https://in-flight.example.test' } })
    fireEvent.submit(endpointInput.closest('form')!); fireEvent.submit(endpointInput.closest('form')!); expect(cHoldA.mutate).toHaveBeenCalledTimes(1)
    pageView.rerender(renderSrc('source:b', 'r1', cB, nopMutate))
    await waitFor(() => expect((screen.getByLabelText(/^Endpoint/u) as HTMLInputElement).value).toBe('https://b.example.test'))
    await act(async () => { resolvePendingA({ revision: 'r4', value: {} }) })
    expect(screen.queryByRole('status')).toBeNull(); expect(nopMutate).not.toHaveBeenCalled(); pageView.unmount()

    const summaryPayload = { healthy: true, commandFound: true, writeEnabled: true, memoryBodies: [] } as unknown as StatusView
    let resolveFull!: (v: { ok: true; value: StatusView }) => void
    const statusClient = new MnemonClient({
      isLoopback: true,
      rpc: { call: vi.fn(async (_c: string, ep: string) => {
        if (ep === 'status-summary') return { ok: true as const, value: structuredClone(summaryPayload) }
        if (ep === 'status') return new Promise(r => { resolveFull = r })
        if (ep === 'source-management-catalog') return { ok: true as const, value: { generationId: 'g1', sources: [{ sourceInstanceKey: 'runtime/default', sourceTypeId: 'runtime', packageName: 'dsh-mnemon-source-runtime', role: 'working-context', availability: 'ready', revision: 'r1', capabilities: ['read'], management: { label: 'Runtime', description: 'Working' } }] } satisfies MemorySourceManagementCatalog }
        return { ok: true as const, value: {} }
      }) },
    } as unknown as ClientConnectionHandle, 's1', 'w1')
    const snaps: Array<{ status: StatusView | null; loading: boolean; catalog: MemorySourceManagementCatalog | null }> = []
    let controls!: ReturnType<typeof useWorkspaceStatus>
    function StatusProbe({ active, rev }: { active: boolean; rev: number }) {
      const ws = useWorkspaceStatus(statusClient, 'ctx-1', active), cat = useSourceCatalog(statusClient, statusClient, rev, 'ctx-1', [], active)
      controls = ws
      useEffect(() => { snaps.push({ status: ws.status, loading: ws.statusLoading, catalog: cat.sourceCatalog }) })
      return null
    }
    const probe = render(<StatusProbe active rev={0} />)
    await act(async () => { await controls.loadStatus(false) })
    const s0 = snaps.at(-1)!.status, c0 = snaps.at(-1)!.catalog
    probe.rerender(<StatusProbe active rev={1} />); await act(async () => { await controls.loadStatus(false) })
    expect(snaps.at(-1)!.status).toBe(s0); expect(snaps.at(-1)!.catalog).toBe(c0)
    act(() => { controls.ensureFullStatus() }); expect(snaps.at(-1)!.loading).toBe(true)
    probe.rerender(<StatusProbe active={false} rev={1} />); expect(snaps.at(-1)!.loading).toBe(false)
    await act(async () => { resolveFull({ ok: true, value: { ...summaryPayload, version: '0.2.0' } }) })
    probe.rerender(<StatusProbe active rev={1} />); act(() => { controls.ensureFullStatus() })
    await act(async () => { resolveFull({ ok: true, value: { ...summaryPayload, version: '0.2.0' } }) })
    await waitFor(() => expect(snaps.at(-1)!.status?.version).toBe('0.2.0')); probe.unmount()

    const makeFailingStore = async () => { const s = new MnemonViewStore({ viewDashboard: vi.fn(async () => makeDashboard()), applyView: vi.fn(async () => { throw new Error('rejected') }) } as unknown as MnemonClient); await s.load(); return s }
    const [fs1, fs2] = await Promise.all([makeFailingStore(), makeFailingStore()])
    function FeedbackHost({ activeStore }: { activeStore: MnemonViewStore }) {
      const ref = useRef<HTMLElement | null>(null)
      const [, setTick] = useState(0)
      useEffect(() => activeStore.subscribe(() => setTick(v => v + 1)), [activeStore])
      return <section ref={ref}>{useViewFeedback({ store: activeStore, state: activeStore.getSnapshot() }, ref, translateEn, 'en')}</section>
    }
    const fb = render(<FeedbackHost activeStore={fs1} />)
    await act(async () => { await fs1.setEnabled('component:ext-capture', [{ entry: fs1.getSnapshot().dashboard!.entries[2]!, enabled: true }]) })
    expect((await screen.findByRole('alert')).textContent).toContain(translateEn('feedback.failed'))
    fb.rerender(<FeedbackHost activeStore={fs2} />)
    await act(async () => { await fs2.setEnabled('component:ext-capture', [{ entry: fs2.getSnapshot().dashboard!.entries[2]!, enabled: true }]) })
    expect((await screen.findByRole('alert')).textContent).toContain(translateEn('feedback.failed'))
  })

  it('preserves 100% of established MnemonView.module.css class selectors', () => {
    const { exports: cssExports } = transform({ filename: 'src/client/MnemonView.module.css', code: readFileSync(resolve(process.cwd(), 'src/client/MnemonView.module.css')), cssModules: { pattern: '[hash]_[local]' }, minify: true })
    const exported = new Set(Object.keys(cssExports ?? {}))
    for (const s of 'alert asyncStatusBlock backButton bodyDeleteConfirm bodyDeleteContent bodyDeleteSummary bodyEdit brand canvas checking compactListProgress composerNotice composerToggle compositionHint compositionLayers compositionStatus compositionStatusWrap compositionStrategy compositionSummary dangerButton dangerSolidButton emptyGlyph emptyState formGrid ghostButton headerActions healthCardAction healthCardChevron healthGood healthIndicator healthMuted healthStrip iconButton inlineError layerDisabledBadge listProgress loading masthead modal modalBackdrop modalBody modalDragHandle modalFooter modalFooterActions modalFooterMeta modalPortal modalTheme modalWide nav notice noticeContents noticeGroup noticeToggle page pageHeader pageHeaderMeta pageSpinner phaseBadge primaryButton providerFieldControl providerHealth providerHealthCopy providerHealthList providerHealthMark providerHealthMeta providerHealthOff providerHealthSignal runtimeFootnote runtimeNotice secondaryButton sectionHeading sectionSpinner shell sourceManagementCapabilities sourceManagementDiagnostics sourceManagementForm sourceManagementIdentity sourceManagementSummary statusCluster statusHeaderActions statusSectionHeader storageAreaGrid storageAreaMetric storageDomains storageFootnote storageMode storagePath storageRoot storageUnavailable topNavigation versionChecking versionCommand versionDialogBody versionError versionGuidance versionGuidanceDetails versionList versionLocation versionNotice versionNumbers versionPackage versionPackageAction versionPackageHeader versionPackageMeta versionPackageNumbers versionPackages versionPackagesToggle versionResult workspace workspaceMismatch workspacePicker'.split(' ')) {
      expect(exported.has(s), `Missing .${s}`).toBe(true)
    }
    expect(MnemonWorkbench).toBeTypeOf('function')
  })
})

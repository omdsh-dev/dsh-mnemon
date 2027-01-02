import {
  cloneElement, forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState,
  type FocusEvent, type JSX, type MouseEvent, type PointerEvent, type ReactElement, type Ref,
} from 'react'
import { Tooltip, type TooltipSide } from '@deepseek-ai/dsh-client-ui-primitives'

export interface TooltipAnchorProps {
  'aria-describedby'?: string | undefined; disabled?: boolean | undefined; ref?: Ref<HTMLElement> | undefined
  onMouseEnter?: ((event: MouseEvent<HTMLElement>) => void) | undefined; onMouseMove?: ((event: MouseEvent<HTMLElement>) => void) | undefined
  onMouseLeave?: ((event: MouseEvent<HTMLElement>) => void) | undefined; onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined
  onPointerEnter?: ((event: PointerEvent<HTMLElement>) => void) | undefined; onPointerMove?: ((event: PointerEvent<HTMLElement>) => void) | undefined
  onPointerLeave?: ((event: PointerEvent<HTMLElement>) => void) | undefined; onPointerDown?: ((event: PointerEvent<HTMLElement>) => void) | undefined
  onPointerCancel?: ((event: PointerEvent<HTMLElement>) => void) | undefined
  onFocus?: ((event: FocusEvent<HTMLElement>) => void) | undefined; onBlur?: ((event: FocusEvent<HTMLElement>) => void) | undefined
}

export interface MnemonTooltipProps {
  label?: string | undefined; side?: TooltipSide | undefined; align?: 'center' | 'end' | undefined
  delayMs?: number | undefined; focusDelayMs?: number | undefined; disabled?: boolean | undefined
  portal?: boolean | undefined; maxWidth?: number | undefined
  onlyWhenClipped?: boolean | undefined; clippedSelector?: string | undefined
  children: ReactElement<TooltipAnchorProps>
}

type ElementWithRef = ReactElement<TooltipAnchorProps> & { ref?: Ref<HTMLElement> | null }

const TOOLTIP_ANCHOR_ATTR = 'data-mnemon-tooltip-anchor'
const INTERACTIVE_DESCENDANT_SELECTOR = 'button, a[href], input, select, textarea, summary, label, '
  + '[role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="option"], [role="tab"], [contenteditable="true"]'

let activeTooltip: { token: symbol; suppress: () => void } | null = null

function claimActiveTooltip(token: symbol, suppress: () => void): void {
  const previous = activeTooltip !== null && activeTooltip.token !== token ? activeTooltip : null
  activeTooltip = { token, suppress }
  previous?.suppress()
}

function releaseActiveTooltip(token: symbol): void {
  if (activeTooltip?.token === token) activeTooltip = null
}

function readElementRef(child: ElementWithRef): Ref<HTMLElement> | null | undefined {
  const propRef = Object.getOwnPropertyDescriptor(child.props, 'ref')
  if (propRef !== undefined && 'value' in propRef && propRef.value !== undefined) return propRef.value as Ref<HTMLElement> | null | undefined
  const descriptor = Object.getOwnPropertyDescriptor(child, 'ref')
  return descriptor !== undefined && 'value' in descriptor ? (descriptor.value as Ref<HTMLElement> | null | undefined) : undefined
}

function assignRef(ref: Ref<HTMLElement> | null | undefined, element: HTMLElement | null): void {
  if (typeof ref === 'function') ref(element)
  else if (ref !== null && ref !== undefined) (ref as { current: HTMLElement | null }).current = element
}

function mergeDescribedBy(first?: string, second?: string): string | undefined {
  if (!first && !second) return undefined
  const tokens = [...new Set(`${first ?? ''} ${second ?? ''}`.trim().split(/\s+/u).filter(Boolean))]
  return tokens.length === 0 ? undefined : tokens.join(' ')
}

const resolveClipTarget = (anchor: HTMLElement, selector?: string): HTMLElement =>
  selector === undefined ? anchor : anchor.querySelector<HTMLElement>(selector) ?? anchor

function isElementClipped(anchor: HTMLElement, selector: string | undefined): boolean {
  const target = resolveClipTarget(anchor, selector)
  return target.scrollWidth > target.clientWidth + 1 || target.scrollHeight > target.clientHeight + 1
}

function isDelegatedToDescendant(anchor: HTMLElement, target: EventTarget | null): boolean {
  if (!(target instanceof Element) || target === anchor || !anchor.contains(target)) return false
  for (let el: Element | null = target; el !== null && el !== anchor; el = el.parentElement) {
    if (el.hasAttribute(TOOLTIP_ANCHOR_ATTR)) return true
    if (el.matches(INTERACTIVE_DESCENDANT_SELECTOR) && !(el.parentElement === anchor && anchor.childElementCount === 1 && ((el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true'))) return true
  }
  return false
}

interface ManagedAnchorProps extends TooltipAnchorProps {
  child: ReactElement<TooltipAnchorProps>; childRef: Ref<HTMLElement> | null | undefined
  onlyWhenClipped: boolean; clippedSelector: string | undefined; suppressed: boolean
  onEngage: (el: HTMLElement) => void; onSuppress: () => void; onDisengage: () => void
}

const ManagedAnchor = forwardRef<HTMLElement, ManagedAnchorProps>(function ManagedAnchor(
  {
    child, childRef, onlyWhenClipped, clippedSelector, suppressed, onEngage, onSuppress, onDisengage,
    'aria-describedby': tooltipDescribedBy,
    onMouseEnter: tMouseEnter, onMouseMove: tMouseMove, onMouseLeave: tMouseLeave,
    onPointerEnter: tPointerEnter, onPointerMove: tPointerMove, onPointerLeave: tPointerLeave,
    onPointerDown: tPointerDown, onPointerCancel: tPointerCancel,
    onClick: tClick, onFocus: tFocus, onBlur: tBlur, ...anchor
  },
  forwardedRef,
) {
  const localAnchorRef = useRef<HTMLElement | null>(null)
  const pointerInsideRef = useRef(false)
  const delegatedRef = useRef(false)
  const pendingReenterRef = useRef<{ pointerType: string } | null>(null)
  const enterRef = useRef({ onMouseEnter: tMouseEnter, onPointerEnter: tPointerEnter })
  enterRef.current = { onMouseEnter: tMouseEnter, onPointerEnter: tPointerEnter }

  const mergedRef = useCallback((el: HTMLElement | null) => {
    localAnchorRef.current = el; assignRef(forwardedRef, el); assignRef(childRef, el)
  }, [childRef, forwardedRef])
  const allowsShow = useCallback((el: HTMLElement) => !onlyWhenClipped || isElementClipped(el, clippedSelector), [clippedSelector, onlyWhenClipped])
  const reenterNow = useCallback((el: HTMLElement, pointerType: string) => {
    const synthetic = {
      currentTarget: el, target: el, pointerType, isPrimary: true, button: 0, buttons: 0,
      nativeEvent: new Event('pointerenter'), preventDefault: () => {}, stopPropagation: () => {},
      isDefaultPrevented: () => false, isPropagationStopped: () => false, persist: () => {},
    } as unknown as PointerEvent<HTMLElement> & MouseEvent<HTMLElement>
    if (enterRef.current.onPointerEnter !== undefined) enterRef.current.onPointerEnter(synthetic)
    else enterRef.current.onMouseEnter?.(synthetic)
  }, [])

  useLayoutEffect(() => {
    if (suppressed || pendingReenterRef.current === null) return
    const { pointerType } = pendingReenterRef.current
    pendingReenterRef.current = null
    if (pointerInsideRef.current && localAnchorRef.current !== null && allowsShow(localAnchorRef.current)) reenterNow(localAnchorRef.current, pointerType)
  }, [allowsShow, reenterNow, suppressed])

  const withdrawDelegated = (e: MouseEvent<HTMLElement> | PointerEvent<HTMLElement>): void => {
    pendingReenterRef.current = null; onSuppress()
    tPointerLeave?.(e as PointerEvent<HTMLElement>); tMouseLeave?.(e as MouseEvent<HTMLElement>)
  }
  const resetPointer = (): void => { pointerInsideRef.current = false; delegatedRef.current = false; pendingReenterRef.current = null; onDisengage() }
  const handleEnter = (e: MouseEvent<HTMLElement> | PointerEvent<HTMLElement>, pointerType: string, onEnter?: (ev: never) => void, onLeave?: (ev: never) => void): void => {
    pointerInsideRef.current = true
    if ((delegatedRef.current = isDelegatedToDescendant(e.currentTarget, e.target))) { withdrawDelegated(e); return }
    if (!allowsShow(e.currentTarget)) { pendingReenterRef.current = null; onDisengage(); onLeave?.(e as never); return }
    if (suppressed) pendingReenterRef.current = { pointerType }
    onEngage(e.currentTarget)
    if (!suppressed) onEnter?.(e as never)
  }
  const handleMove = (e: MouseEvent<HTMLElement> | PointerEvent<HTMLElement>, pointerType: string, onMove?: (ev: never) => void): void => {
    pointerInsideRef.current = true
    if (isDelegatedToDescendant(e.currentTarget, e.target)) { delegatedRef.current = true; withdrawDelegated(e); return }
    onMove?.(e as never)
    if (!allowsShow(e.currentTarget)) { if (delegatedRef.current) { delegatedRef.current = false; onDisengage() }; return }
    const wasDelegated = delegatedRef.current
    delegatedRef.current = false
    if (wasDelegated || suppressed) {
      if (suppressed) pendingReenterRef.current = { pointerType }
      onEngage(e.currentTarget)
      if (!suppressed) reenterNow(e.currentTarget, pointerType)
    }
  }

  const describedBy = mergeDescribedBy(child.props['aria-describedby'], tooltipDescribedBy)
  return cloneElement(child, {
    ...anchor, ...(describedBy === undefined ? {} : { 'aria-describedby': describedBy }), [TOOLTIP_ANCHOR_ATTR]: '', ref: mergedRef,
    onMouseEnter: e => { child.props.onMouseEnter?.(e); handleEnter(e, 'mouse', tMouseEnter, tMouseLeave) },
    onMouseMove: e => { child.props.onMouseMove?.(e); handleMove(e, 'mouse', tMouseMove) },
    onMouseLeave: e => { child.props.onMouseLeave?.(e); resetPointer(); tMouseLeave?.(e) },
    onPointerEnter: e => { child.props.onPointerEnter?.(e); handleEnter(e, e.pointerType || 'mouse', tPointerEnter, tPointerLeave) },
    onPointerMove: e => { child.props.onPointerMove?.(e); handleMove(e, e.pointerType || 'mouse', tPointerMove) },
    onPointerLeave: e => { child.props.onPointerLeave?.(e); resetPointer(); tPointerLeave?.(e) },
    onPointerDown: e => { child.props.onPointerDown?.(e); tPointerDown?.(e) },
    onPointerCancel: e => { child.props.onPointerCancel?.(e); resetPointer(); tPointerCancel?.(e); tPointerLeave?.(e) },
    onClick: e => { child.props.onClick?.(e); pendingReenterRef.current = null; onDisengage(); tClick?.(e) },
    onFocus: e => {
      child.props.onFocus?.(e)
      const delegated = isDelegatedToDescendant(e.currentTarget, e.target)
      if (delegated || !allowsShow(e.currentTarget)) { if (delegated) onSuppress(); else onDisengage(); tBlur?.(e); return }
      onEngage(e.currentTarget); tFocus?.(e)
    },
    onBlur: e => { child.props.onBlur?.(e); if (!isDelegatedToDescendant(e.currentTarget, e.target)) { onDisengage(); tBlur?.(e) } },
  } as TooltipAnchorProps)
})

export function MnemonTooltip(props: MnemonTooltipProps): JSX.Element {
  const label = props.label?.trim() ?? ''
  const baseDisabled = props.disabled === true || label === '' || typeof ResizeObserver !== 'function'
  const child = props.children as ElementWithRef
  const childDisabled = child.props.disabled === true
  const [engaged, setEngaged] = useState(false)
  const [suppressed, setSuppressed] = useState(false)
  const tokenRef = useRef<symbol | null>(null)
  tokenRef.current ??= Symbol('mnemon-tooltip')
  const token = tokenRef.current
  const anchorElementRef = useRef<HTMLElement | null>(null)
  const suppressedRef = useRef(false)
  const prevChildDisabledRef = useRef(childDisabled)
  const updateSuppressed = useCallback((next: boolean) => { if (suppressedRef.current !== next) { suppressedRef.current = next; setSuppressed(next) } }, [])
  const suppressActive = useCallback(() => { releaseActiveTooltip(token); updateSuppressed(true); setEngaged(false) }, [token, updateSuppressed])

  useEffect(() => {
    if (baseDisabled) releaseActiveTooltip(token)
    return () => releaseActiveTooltip(token)
  }, [baseDisabled, token])
  useEffect(() => {
    if (!prevChildDisabledRef.current && childDisabled && engaged) suppressActive()
    prevChildDisabledRef.current = childDisabled
  }, [childDisabled, engaged, suppressActive])
  useEffect(() => {
    if (!engaged || baseDisabled || typeof window === 'undefined') return
    const anchorEl = anchorElementRef.current
    const onScroll = (e: Event): void => { if (anchorEl === null || !(e.target instanceof Node) || e.target.contains(anchorEl) || e.target === document) suppressActive() }
    const onVisibility = (): void => { if (typeof document !== 'undefined' && document.visibilityState === 'hidden') suppressActive() }
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('blur', suppressActive)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    let observer: ResizeObserver | undefined
    if (props.onlyWhenClipped === true && anchorEl !== null && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => { if (anchorElementRef.current !== null && !isElementClipped(anchorElementRef.current, props.clippedSelector)) suppressActive() })
      observer.observe(resolveClipTarget(anchorEl, props.clippedSelector))
    }
    return () => {
      window.removeEventListener('scroll', onScroll, true); window.removeEventListener('blur', suppressActive)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      observer?.disconnect()
    }
  }, [baseDisabled, engaged, props.clippedSelector, props.onlyWhenClipped, suppressActive])

  const handleEngage = useCallback((el: HTMLElement) => {
    anchorElementRef.current = el; if (!baseDisabled) claimActiveTooltip(token, suppressActive); updateSuppressed(false); setEngaged(true)
  }, [baseDisabled, suppressActive, token, updateSuppressed])
  const handleDisengage = useCallback(() => { releaseActiveTooltip(token); setEngaged(false); updateSuppressed(false) }, [token, updateSuppressed])

  return (
    <Tooltip label={label} side={props.side ?? 'top'} disabled={baseDisabled || suppressed} portal={props.portal !== false}
      {...(props.align === undefined ? {} : { align: props.align })} {...(props.delayMs === undefined ? {} : { delayMs: props.delayMs })}
      {...(props.focusDelayMs === undefined ? {} : { focusDelayMs: props.focusDelayMs })} {...(props.maxWidth === undefined ? {} : { maxWidth: props.maxWidth })}>
      <ManagedAnchor child={child} childRef={readElementRef(child)} onlyWhenClipped={props.onlyWhenClipped === true}
        clippedSelector={props.clippedSelector} suppressed={suppressed} onEngage={handleEngage} onSuppress={suppressActive} onDisengage={handleDisengage} />
    </Tooltip>
  )
}

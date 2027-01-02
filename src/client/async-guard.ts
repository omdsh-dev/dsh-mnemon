import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export function useMountedRef(): { readonly current: boolean } {
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  return mounted
}

export function useAutoTimer(): { set: (fn: () => void, ms: number) => void; clear: () => void } {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clear = useCallback((): void => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null }
  }, [])
  useEffect(() => clear, [clear])
  const set = useCallback((fn: () => void, ms: number): void => {
    clear()
    timerRef.current = setTimeout(() => { timerRef.current = null; fn() }, ms)
  }, [clear])
  return useMemo(() => ({ set, clear }), [set, clear])
}

export function useBusyAction<K extends string = string>(initial: K | null = null) {
  const [busy, setBusy] = useState<K | null>(initial)
  const busyRef = useRef<K | null>(initial)
  const genRef = useRef(0)
  const mounted = useMountedRef()
  useEffect(() => () => { genRef.current += 1; busyRef.current = null }, [])
  const reset = useCallback((): number => {
    genRef.current += 1; busyRef.current = null
    if (mounted.current) setBusy(null)
    return genRef.current
  }, [mounted])
  const isCurrent = useCallback((gen: number): boolean => mounted.current && genRef.current === gen, [mounted])
  const run = useCallback(async <R>(key: K, work: (current: () => boolean) => Promise<R>): Promise<R | undefined> => {
    if (busyRef.current !== null) return undefined
    const gen = genRef.current
    busyRef.current = key; setBusy(key)
    try {
      return await work(() => mounted.current && genRef.current === gen)
    } finally {
      if (genRef.current === gen) { busyRef.current = null; if (mounted.current) setBusy(null) }
    }
  }, [mounted])
  return { busy, busyRef, genRef, mounted, isCurrent, reset, run }
}

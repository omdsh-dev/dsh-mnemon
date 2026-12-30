interface SlotContext {
  readonly fiber: { readonly provide: readonly string[] }
  set(name: string, value: unknown): unknown
}

export type ServiceContext<T> = SlotContext | { provide(name: string, value: T): unknown }

export function hasServiceSlots(ctx: object): ctx is SlotContext {
  return Array.isArray((ctx as { fiber?: { provide?: unknown } }).fiber?.provide)
}

export function provideService<T>(ctx: ServiceContext<NoInfer<T>>, name: string, value: T): void {
  if (hasServiceSlots(ctx)) ctx.set(name, value)
  else ctx.provide(name, value)
}

export function extendContext<C extends object>(ctx: C, meta: object): C {
  const Context = ctx.constructor as { extend?(ctx: C, meta: object): C }
  if (Context.extend) return Context.extend(ctx, meta)
  return (ctx as C & { extend(meta: object): C }).extend(meta)
}

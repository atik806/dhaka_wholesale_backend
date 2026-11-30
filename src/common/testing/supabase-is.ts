/**
 * Test helper: lets hand-built Supabase query fakes accept `.is(...)`
 * anywhere in a chain (products queries add `.is('archived_at', null)`).
 * `.is()` returns the same chain, so existing fakes keep their behaviour.
 */
export function withIs<T>(value: T): T {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  )
    return value;
  return new Proxy(value, {
    get(target, prop, receiver) {
      if (prop === 'is' && !Reflect.has(target, 'is'))
        return () => withIs(target);
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function' || prop === 'constructor') return v;
      return (...args: unknown[]) =>
        withIs((v as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}

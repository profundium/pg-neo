/** Safely assigns a column field onto a materialized row object, guarding `__proto__`. */
export function assignObjectField(
  obj: Record<string, unknown>,
  name: string,
  value: unknown
): void {
  if (name === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  } else {
    obj[name] = value
  }
}

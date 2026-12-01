// Just enough of Node's test runner and strict assert for the tests here —
// the frontend doesn't depend on @types/node, and these run under plain
// `node --test` (see scripts/run-tests.mjs).
declare module 'node:test' {
  export function describe(name: string, fn: () => void): void
  export function test(name: string, fn: () => void | Promise<void>): void
}

declare module 'node:assert/strict' {
  const assert: {
    equal(actual: unknown, expected: unknown, message?: string): void
    deepEqual(actual: unknown, expected: unknown, message?: string): void
  }
  export default assert
}

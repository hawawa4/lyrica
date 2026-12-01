// Runs the frontend unit tests (`tests/*.test.ts`) with Node's built-in test
// runner (`node:test`), so they need no test framework dependency. Node can't run TypeScript itself here, so each test file is first
// bundled to plain JS with Vite (already a dependency) — that also resolves
// the extensionless imports the app's own code uses. Typechecking is
// `tsc -p tests`, run separately by `npm test`.
import { readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { build } from 'vite'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'node_modules', '.test-build')
const testsDir = path.join(root, 'tests')
const entries = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => path.join(testsDir, f))
if (entries.length === 0) throw new Error('no tests found')

rmSync(outDir, { recursive: true, force: true })
await build({
  root,
  configFile: false,
  logLevel: 'warn',
  build: {
    ssr: true,
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: { input: entries, output: { entryFileNames: '[name].js', format: 'es' } },
  },
})

const built = readdirSync(outDir)
  .filter((f) => f.endsWith('.test.js'))
  .map((f) => path.join(outDir, f))
// Each file runs as its own process (`node:test` suites run when the file is
// executed) rather than via `node --test`, whose file discovery is broken in
// some distro builds of Node 22 (a missing internal glob dependency).
let failed = false
for (const file of built) {
  const { status } = spawnSync(process.execPath, [file], { stdio: 'inherit' })
  if (status !== 0) failed = true
}
process.exit(failed ? 1 : 0)

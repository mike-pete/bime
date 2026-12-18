/**
 * Tests the package the way consumers get it: packs the tarball, installs it
 * into a throwaway project with npm, imports it from Node (ESM and CJS), and
 * type-checks a consumer file. Run after `bun run build`.
 *
 * The unit tests import `src/`, so they can't catch a broken `dist/`. This can.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const dir = mkdtempSync(join(tmpdir(), 'bime-package-test-'))

// When this runs from an npm lifecycle script (prepublishOnly), npm exports its
// own flags as npm_config_* (e.g. npm_config_dry_run, which stops `npm pack`
// from writing the tarball). Keep them away from the npm commands we spawn.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)),
)

function run(command: string, args: string[], cwd = dir): string {
  try {
    return execFileSync(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string }
    console.error(stdout, stderr)
    throw new Error(`\`${command} ${args.join(' ')}\` failed`)
  }
}

function write(name: string, contents: string) {
  writeFileSync(join(dir, name), contents)
}

// A promise that never settles doesn't keep Node alive, so without the
// deadline a dropped response would exit 0 before the assertions run.
const runtimeCheck = `
const deadline = setTimeout(() => {
  console.error('round trip did not complete within 5s')
  process.exit(1)
}, 5000)

;(async () => {
  assert.equal(typeof bime.invoke, 'function', 'invoke is exported')
  assert.equal(typeof bime.listen, 'function', 'listen is exported')

  const bus = new EventEmitter()
  const listener = (handler) => {
    bus.on('message', handler)
    return () => bus.off('message', handler)
  }
  const sender = (message) => bus.emit('message', message)

  const model = {
    sum: (a, b) => a + b,
    fail: () => {
      throw new Error('boom')
    },
  }
  const server = bime.listen({ model, listener, sender })
  const api = bime.invoke({ listener, sender })

  assert.equal(await api.sum(2, 3), 5)
  await assert.rejects(api.fail(), /boom/)

  api.cleanup()
  server.cleanup()
  clearTimeout(deadline)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
`

const typeCheck = `
import { invoke, listen } from '@mike.pete/bime'

declare const listener: (handler: (message: string) => void) => () => void
declare const sender: (message: string) => void

const model = { sum: (a: number, b: number) => a + b }
listen({ model, listener, sender })
const api = invoke<typeof model>({ listener, sender })

export const result: Promise<number> = api.sum(1, 2)
// @ts-expect-error: unused (and so an error) if the package's types resolve to \`any\`
api.sum('1', 2)
`

function tsconfig(file: string, module: string, moduleResolution: string) {
  return JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: 'es2022',
      module,
      moduleResolution,
      types: [],
    },
    files: [file],
  })
}

const checks: [string, () => void][] = [
  ['import from Node (ESM)', () => run('node', ['esm.mjs'])],
  ['require from Node (CJS)', () => run('node', ['cjs.cjs'])],
  [
    'types resolve (moduleResolution: bundler)',
    () => run('node', [tsc, '-p', 'tsconfig.bundler.json']),
  ],
  [
    'types resolve (moduleResolution: nodenext)',
    () => run('node', [tsc, '-p', 'tsconfig.nodenext.json']),
  ],
]

try {
  const [packed] = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', dir], root),
  ) as { filename: string }[]
  if (!packed) throw new Error('npm pack produced no tarball')

  write('package.json', JSON.stringify({ name: 'consumer', private: true }))
  run('npm', [
    'install',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    '--ignore-scripts',
    join(dir, packed.filename),
  ])

  write(
    'esm.mjs',
    `import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as bime from '@mike.pete/bime'
${runtimeCheck}`,
  )
  write(
    'cjs.cjs',
    `const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const bime = require('@mike.pete/bime')
${runtimeCheck}`,
  )
  write('types.ts', typeCheck)
  copyFileSync(join(dir, 'types.ts'), join(dir, 'types.mts'))
  write('tsconfig.bundler.json', tsconfig('types.ts', 'esnext', 'bundler'))
  write('tsconfig.nodenext.json', tsconfig('types.mts', 'nodenext', 'nodenext'))

  let failed = false
  for (const [name, check] of checks) {
    try {
      check()
      console.log(`✓ ${name}`)
    } catch (error) {
      failed = true
      console.error(`✗ ${name}: ${(error as Error).message}`)
    }
  }
  if (failed) process.exitCode = 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}

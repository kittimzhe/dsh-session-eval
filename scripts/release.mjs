#!/usr/bin/env node
/**
 * One-command release for this plugin:
 *   bump -> bundle -> test -> typecheck -> pack (md5) -> publish
 *        -> registry verify -> commit -> push
 *
 * Usage:
 *   node scripts/release.mjs <version|patch|minor|major> [--message <commit message>] [--dry-run]
 *   npm run release -- 1.12.3 --message "chore(release): 1.12.3 — ..."
 *
 * Preconditions:
 * - CHANGELOG.md has an entry for the target version: `## <version> — unreleased`
 *   (an already-dated heading for that version is accepted and left untouched).
 * - src/version.ts, when present, is kept equal to package.json.
 * - npm user matches --owner (default mengzhe.gan) unless --dry-run.
 *
 * Flags:
 *   --message <msg>  commit message (default `chore(release): <version>`)
 *   --owner <name>   expected npm account (default mengzhe.gan)
 *   --dry-run        validate preconditions and print the plan; change nothing
 *   --skip-publish   do not publish or verify the registry (local checks + commit only)
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OWNER = 'mengzhe.gan'
const REGISTRY = 'https://registry.npmjs.org'

function fail(message) {
  console.error(`release: ${message}`)
  process.exit(1)
}

function usage() {
  console.log(`Usage: node scripts/release.mjs <version|patch|minor|major> [options]

Options:
  --message, -m <text>  commit message (default: "chore(release): <version>")
  --owner <name>        expected npm account (default: ${DEFAULT_OWNER})
  --dry-run             validate preconditions and print the plan; change nothing
  --skip-publish        skip npm publish and registry verification
  --help, -h            show this help`)
}

function parseCli(argv) {
  let version
  let message
  let owner = DEFAULT_OWNER
  let dryRun = false
  let skipPublish = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      usage()
      process.exit(0)
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--skip-publish') {
      skipPublish = true
    } else if (arg === '--message' || arg === '-m') {
      message = argv[i + 1]
      if (!message) fail('--message requires a value')
      i += 1
    } else if (arg === '--owner') {
      owner = argv[i + 1]
      if (!owner) fail('--owner requires a value')
      i += 1
    } else if (arg.startsWith('-')) {
      fail(`unknown option: ${arg}`)
    } else if (version === undefined) {
      version = arg
    } else {
      fail(`unexpected argument: ${arg}`)
    }
  }
  if (version === undefined) {
    usage()
    process.exit(1)
  }
  return { version, message, owner, dryRun, skipPublish }
}

function parseSemver(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(value)
  if (!m) fail(`not a stable semver version: ${value} (expected x.y.z)`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

function nextVersion(current, spec) {
  const cur = parseSemver(current)
  if (spec === 'patch' || spec === 'minor' || spec === 'major') {
    if (spec === 'major') return `${cur[0] + 1}.0.0`
    if (spec === 'minor') return `${cur[0]}.${cur[1] + 1}.0`
    return `${cur[0]}.${cur[1]}.${cur[2] + 1}`
  }
  const target = parseSemver(spec)
  if (compareSemver(target, cur) <= 0) fail(`target version ${spec} must be greater than current ${current}`)
  return spec
}

function today() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: options.capture ? 'pipe' : 'inherit', encoding: 'utf8' })
  if (result.error) fail(`could not run ${cmd}: ${result.error.message}`)
  if (result.status !== 0) fail(`${cmd} ${args.join(' ')} failed (exit ${result.status})`)
  return (result.stdout ?? '').trim()
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

const cli = parseCli(process.argv.slice(2))
const pkgPath = join(ROOT, 'package.json')
if (!existsSync(pkgPath)) fail(`no package.json under ${ROOT}`)
const pkg = readJson(pkgPath)
const version = nextVersion(pkg.version, cli.version)
const date = today()
const name = pkg.name

// --- Preconditions (all before any mutation) ---
const changelogPath = join(ROOT, 'CHANGELOG.md')
if (!existsSync(changelogPath)) fail('CHANGELOG.md is missing; add an entry for the target version first')
const changelog = readFileSync(changelogPath, 'utf8')
const changelogLines = changelog.split('\n')
const headingIndex = changelogLines.findIndex((line) => line.startsWith(`## ${version}`))
if (headingIndex === -1) fail(`CHANGELOG.md has no heading for ${version}; add "## ${version} — unreleased" first`)
const heading = changelogLines[headingIndex]
const dated = /[—-]\s*\d{4}-\d{2}-\d{2}/.test(heading)
if (!dated && !/unreleased/i.test(heading)) fail(`CHANGELOG heading for ${version} must be dated or say unreleased: ${heading}`)

const versionFile = join(ROOT, 'src', 'version.ts')
const hasVersionFile = existsSync(versionFile)
if (hasVersionFile) {
  const source = readFileSync(versionFile, 'utf8')
  if (!/export const VERSION = ['"][^'"]+['"]/.test(source)) {
    fail('src/version.ts exists but has no `export const VERSION = ...` literal to bump')
  }
}

const gitRoot = run('git', ['rev-parse', '--show-toplevel'], { capture: true })
if (resolve(gitRoot) !== ROOT) fail(`script must live in the repo root (found ${gitRoot}, expected ${ROOT})`)
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true })
if (branch === 'HEAD') fail('detached HEAD; check out the release branch first')

if (!cli.dryRun) {
  const who = run('npm', ['whoami'], { capture: true }).trim()
  if (who !== cli.owner) fail(`npm user is ${who}, expected ${cli.owner} (use --owner to override)`)
}

const plan = [
  `package:      ${name}`,
  `version:      ${pkg.version} -> ${version}`,
  `changelog:    ${dated ? 'already dated' : `"unreleased" -> ${date}`}`,
  `version.ts:   ${hasVersionFile ? 'bumped' : 'absent'}`,
  `steps:        bundle -> test -> typecheck -> pack -> ${cli.skipPublish ? '(publish skipped)' : 'publish -> registry verify'} -> commit -> push`,
]
console.log(plan.join('\n'))

if (cli.dryRun) {
  console.log('dry-run: no changes made')
  process.exit(0)
}

// --- Bump ---
pkg.version = version
writeJson(pkgPath, pkg)

const lockPath = join(ROOT, 'package-lock.json')
if (existsSync(lockPath)) {
  const lock = readJson(lockPath)
  lock.version = version
  if (lock.packages && lock.packages['']) lock.packages[''].version = version
  writeJson(lockPath, lock)
}

if (hasVersionFile) {
  const source = readFileSync(versionFile, 'utf8')
  writeFileSync(versionFile, source.replace(/(export const VERSION = )['"][^'"]+['"]/, `$1'${version}'`))
}

if (!dated) {
  changelogLines[headingIndex] = heading.replace(/unreleased/i, date)
  writeFileSync(changelogPath, changelogLines.join('\n'))
}

// --- Build, test, typecheck ---
run('npm', ['run', 'bundle'])
run('npm', ['test'])
run('npm', ['run', 'typecheck'])

// --- Pack + md5 ---
const packOut = run('npm', ['pack'], { capture: true })
const tgzName = packOut.split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.tgz')).pop()
if (!tgzName) fail('npm pack did not report a .tgz filename')
const tgzPath = join(ROOT, tgzName)
const tgz = readFileSync(tgzPath)
const md5 = createHash('md5').update(tgz).digest('hex')
console.log(`packed:       ${tgzName} (md5 ${md5})`)

let registryVerified = false
if (!cli.skipPublish) {
  run('npm', ['publish', '--access', 'public'])
  // Registry propagation can lag seconds-to-minutes; poll metadata then compare tarball md5.
  const deadline = Date.now() + 300_000
  let lastReason = 'not queried'
  while (Date.now() < deadline) {
    try {
      const metaRes = await fetch(`${REGISTRY}/${name}`, { signal: AbortSignal.timeout(15_000) })
      if (metaRes.ok) {
        const meta = await metaRes.json()
        const entry = meta.versions && meta.versions[version]
        if (entry && entry.dist && entry.dist.tarball) {
          if (meta['dist-tags'] && meta['dist-tags'].latest === version) {
            const tbRes = await fetch(entry.dist.tarball, { signal: AbortSignal.timeout(30_000) })
            if (tbRes.ok) {
              const remote = Buffer.from(await tbRes.arrayBuffer())
              const remoteMd5 = createHash('md5').update(remote).digest('hex')
              if (remoteMd5 === md5) {
                registryVerified = true
                break
              }
              lastReason = `tarball md5 mismatch (${remoteMd5})`
            } else {
              lastReason = `tarball HTTP ${tbRes.status}`
            }
          } else {
            lastReason = `latest is ${meta['dist-tags'] && meta['dist-tags'].latest}`
          }
        } else {
          lastReason = 'version not in registry metadata yet'
        }
      } else {
        lastReason = `metadata HTTP ${metaRes.status}`
      }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error)
    }
    await new Promise((r) => setTimeout(r, 10_000))
  }
  if (!registryVerified) console.warn(`release: registry verification did not complete within 5 minutes (${lastReason}); publish was accepted, continuing to commit`)
  else console.log(`registry:     latest=${version}, tarball md5 matches`)
}

// Remove the tarball before staging so it never enters the commit.
rmSync(tgzPath, { force: true })

// --- Commit + push ---
const message = cli.message ?? `chore(release): ${version}`
run('git', ['add', '-A'])
run('git', ['commit', '-m', message])
const commit = run('git', ['rev-parse', '--short', 'HEAD'], { capture: true })
run('git', ['push', 'origin', branch])

console.log(`\ndone: ${name}@${version}`)
console.log(`  commit:   ${commit}`)
console.log(`  md5:      ${md5}`)
console.log(`  npm:      https://www.npmjs.com/package/${name}/v/${version}`)
console.log(`  registry: ${registryVerified ? 'verified' : cli.skipPublish ? 'skipped' : 'pending propagation (re-verify manually)'}`)

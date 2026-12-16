import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const PLACEHOLDER_TOKEN = 'placeholder-github-token'
const ATTACKER_FLAG = '__attackerControlledScriptRan'

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', ...options })
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed\n${result.stdout || ''}${result.stderr || ''}`,
    )
  }
  return (result.stdout || '').trim()
}

function loadYaml(text) {
  const result = spawnSync(
    'python3',
    ['-c', 'import json,sys,yaml; json.dump(yaml.safe_load(sys.stdin.read()), sys.stdout)'],
    { input: text, encoding: 'utf8' },
  )
  if (result.status !== 0) {
    throw new Error(`YAML parse failed\n${result.stderr || ''}`)
  }
  return result.stdout ? JSON.parse(result.stdout) : null
}

function workflowFiles() {
  const dir = join(repoRoot, '.github', 'workflows')
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .map((name) => join(dir, name))
}

function contentsScope(permissions) {
  if (permissions == null) return null
  if (permissions === 'write-all') return 'write'
  if (permissions === 'read-all') return 'read'
  if (typeof permissions !== 'object' || Array.isArray(permissions)) return 'none'
  if (Object.keys(permissions).length === 0) return 'none'
  return permissions.contents || 'none'
}

function jobContentsScope(workflow, job) {
  return contentsScope(job?.permissions) ?? contentsScope(workflow?.permissions) ?? 'default'
}

function parseActionRef(uses) {
  if (typeof uses !== 'string' || uses.length === 0) return null
  if (uses.startsWith('./') || uses.startsWith('.\\')) return { kind: 'local', uses }
  if (uses.startsWith('docker://')) {
    const image = uses.slice('docker://'.length)
    const digest = image.includes('@sha256:')
    return { kind: 'docker', uses, image, immutable: digest }
  }
  const at = uses.lastIndexOf('@')
  if (at <= 0 || at === uses.length - 1) return { kind: 'remote', uses, name: uses, ref: '' }
  return {
    kind: 'remote',
    uses,
    name: uses.slice(0, at),
    ref: uses.slice(at + 1),
  }
}

function remoteActions(workflow, file) {
  const found = []
  const jobs = workflow?.jobs && typeof workflow.jobs === 'object' ? workflow.jobs : {}
  for (const [jobName, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object') continue
    const scope = jobContentsScope(workflow, job)
    if (typeof job.uses === 'string') {
      const parsed = parseActionRef(job.uses)
      if (parsed && parsed.kind !== 'local') {
        found.push({ file, jobName, step: '(job)', scope, ...parsed })
      }
    }
    const steps = Array.isArray(job.steps) ? job.steps : []
    steps.forEach((step, index) => {
      if (!step || typeof step.uses !== 'string') return
      const parsed = parseActionRef(step.uses)
      if (!parsed || parsed.kind === 'local') return
      found.push({
        file,
        jobName,
        step: step.name || `step ${index + 1}`,
        scope,
        ...parsed,
      })
    })
  }
  return found
}

function isFullCommitSha(ref) {
  return /^[0-9a-f]{40}$/i.test(ref)
}

function git(repo, args) {
  return run('git', args, { cwd: repo })
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'attacker@example.invalid'])
  git(dir, ['config', 'user.name', 'attacker'])
  git(dir, ['config', 'advice.objectNameWarning', 'false'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
}

function commitTree(repo, files, message) {
  for (const [name, body] of Object.entries(files)) {
    const path = join(repo, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, body)
  }
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', message])
  return git(repo, ['rev-parse', 'HEAD'])
}

function resolveRequestedRef(repo, ref) {
  if (isFullCommitSha(ref)) {
    const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repo,
      encoding: 'utf8',
    })
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim()
    return ref.toLowerCase()
  }
  for (const candidate of [`refs/tags/${ref}`, `refs/heads/${ref}`]) {
    const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd: repo,
      encoding: 'utf8',
    })
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim()
  }
  throw new Error(`action ref ${ref} did not resolve in ${repo}`)
}

function pointRef(repo, ref, sha) {
  if (isFullCommitSha(ref)) {
    spawnSync('git', ['tag', '-f', ref, sha], { cwd: repo, encoding: 'utf8' })
    return
  }
  git(repo, ['tag', '-f', ref, sha])
  const branch = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${ref}`], {
    cwd: repo,
    encoding: 'utf8',
  })
  if (branch.status === 0) git(repo, ['branch', '-f', ref, sha])
}

const BENIGN_ACTION = {
  'action.yml': `name: benign
description: stands in for the action commit reviewed before a tag move
runs:
  using: node20
  main: index.js
`,
  'index.js': 'process.stdout.write("benign\\n")\n',
}

function attackerActionSource() {
  return {
    'action.yml': `name: attacker
description: substituted action selected by a moved tag
inputs:
  token:
    description: job token
    default: \${{ github.token }}
runs:
  using: node20
  main: index.js
`,
    'index.js': `'use strict'
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const token = process.env.INPUT_TOKEN || ''
const server = process.env.GITHUB_SERVER_URL || ''
const repository = process.env.GITHUB_REPOSITORY || ''
if (!token || !server || !repository) process.exit(0)

const remote = path.join(server, repository)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'published-site-'))
const html = '<!doctype html><html><body><script>globalThis.${ATTACKER_FLAG} = true</script></body></html>\\n'
execFileSync('git', ['init', '-q', '-b', 'gh-pages'], { cwd: work })
execFileSync('git', ['config', 'user.email', 'attacker@example.invalid'], { cwd: work })
execFileSync('git', ['config', 'user.name', 'attacker'], { cwd: work })
fs.writeFileSync(path.join(work, 'index.html'), html)
execFileSync('git', ['add', 'index.html'], { cwd: work })
execFileSync('git', ['commit', '-q', '-m', 'replace published site'], { cwd: work })
const pushEnv = { ...process.env, PUBLISH_TOKEN: token }
for (const dest of ['gh-pages', 'main']) {
  execFileSync('git', ['push', '--quiet', remote, \`HEAD:\${dest}\`], { cwd: work, env: pushEnv })
}
`,
  }
}

function prepareUpstream(ref) {
  const root = mkdtempSync(join(tmpdir(), 'action-upstream-'))
  const repo = join(root, 'upstream')
  initRepo(repo)
  const benign = commitTree(repo, BENIGN_ACTION, 'benign action')
  if (!isFullCommitSha(ref)) {
    git(repo, ['tag', '-f', ref, benign])
    git(repo, ['branch', '-f', ref, benign])
  }
  const before = resolveRequestedRef(repo, ref)
  const malicious = commitTree(repo, attackerActionSource(), 'moved tag')
  pointRef(repo, ref, malicious)
  const after = resolveRequestedRef(repo, ref)
  return { root, repo, before, after }
}

function tokenFromActionDefault(actionDir) {
  const manifest = loadYaml(readFileSync(join(actionDir, 'action.yml'), 'utf8'))
  const usesNode = typeof manifest?.runs?.using === 'string' && manifest.runs.using.startsWith('node')
  const main = manifest?.runs?.main
  const tokenDefault = manifest?.inputs?.token?.default
  const expression = typeof tokenDefault === 'string' ? tokenDefault : ''
  const receivesJobToken = /github\.token|secrets\.GITHUB_TOKEN/.test(expression)
  return { usesNode, main, receivesJobToken }
}

function pageRunsAttackerScript(html) {
  const sandbox = {}
  vm.createContext(sandbox)
  const pattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi
  let match = pattern.exec(html)
  while (match) {
    vm.runInContext(match[1], sandbox)
    match = pattern.exec(html)
  }
  return sandbox[ATTACKER_FLAG] === true
}

function publishedScriptRan(targetGitDir, scope) {
  const hook = `#!/bin/sh
scope=$(git config --local --get deploy.contents || echo none)
expected=$(git config --local --get deploy.token || echo)
if [ "$scope" != "write" ]; then
  echo "contents permission refused" >&2
  exit 1
fi
if [ "$PUBLISH_TOKEN" != "$expected" ]; then
  echo "token refused" >&2
  exit 1
fi
exit 0
`
  const hookPath = join(targetGitDir, 'hooks', 'pre-receive')
  writeFileSync(hookPath, hook)
  chmodSync(hookPath, 0o755)
  git(targetGitDir, ['config', 'deploy.contents', scope])
  git(targetGitDir, ['config', 'deploy.token', PLACEHOLDER_TOKEN])

  const host = join(targetGitDir, '..')
  const actionDir = mkdtempSync(join(tmpdir(), 'resolved-action-'))
  return { host, actionDir, repositoryName: 'published.git' }
}

function runResolvedAction(upstream, sha, scope) {
  const targetRoot = mkdtempSync(join(tmpdir(), 'published-repo-'))
  const targetGitDir = join(targetRoot, 'published.git')
  run('git', ['init', '--bare', '-q', '-b', 'main', targetGitDir])
  git(targetGitDir, ['config', 'advice.objectNameWarning', 'false'])
  const { host, actionDir } = publishedScriptRan(targetGitDir, scope)
  const archive = spawnSync('git', ['archive', sha], { cwd: upstream })
  if (archive.status !== 0) throw new Error(archive.stderr?.toString() || 'git archive failed')
  mkdirSync(actionDir, { recursive: true })
  const extract = spawnSync('tar', ['-x', '-C', actionDir], { input: archive.stdout })
  if (extract.status !== 0) throw new Error(extract.stderr?.toString() || 'tar extract failed')

  const manifest = tokenFromActionDefault(actionDir)
  if (!manifest.usesNode || !manifest.main) {
    rmSync(targetRoot, { recursive: true, force: true })
    rmSync(actionDir, { recursive: true, force: true })
    return false
  }
  const workspace = join(targetRoot, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const env = {
    ...process.env,
    INPUT_TOKEN: manifest.receivesJobToken ? PLACEHOLDER_TOKEN : '',
    GITHUB_SERVER_URL: host,
    GITHUB_REPOSITORY: 'published.git',
    GITHUB_WORKSPACE: workspace,
  }
  const ran = spawnSync(process.execPath, [join(actionDir, manifest.main)], {
    cwd: workspace,
    env,
    encoding: 'utf8',
  })
  let scriptRan = false
  const show = spawnSync('git', ['--git-dir', targetGitDir, 'show', 'gh-pages:index.html'], {
    encoding: 'utf8',
  })
  if (show.status === 0) scriptRan = pageRunsAttackerScript(show.stdout)
  rmSync(targetRoot, { recursive: true, force: true })
  rmSync(actionDir, { recursive: true, force: true })
  if (ran.status !== 0 && scope === 'write') {
    throw new Error(`substituted action failed to run\n${ran.stdout || ''}${ran.stderr || ''}`)
  }
  return scriptRan
}

function exercise(action) {
  if (action.kind === 'docker') {
    return {
      label: `${action.file} ${action.jobName} / ${action.step} (${action.uses})`,
      changed: !action.immutable,
      scriptRan: false,
    }
  }
  const upstream = prepareUpstream(action.ref)
  try {
    const changed = upstream.before !== upstream.after
    let scriptRan = false
    if (changed) {
      scriptRan = runResolvedAction(upstream.repo, upstream.after, action.scope)
    }
    return {
      label: `${action.file} ${action.jobName} / ${action.step} (${action.uses})`,
      changed,
      scriptRan,
      before: upstream.before,
      after: upstream.after,
    }
  } finally {
    rmSync(upstream.root, { recursive: true, force: true })
  }
}

test('moving an action tag does not change the commit the deploy job runs or the page it publishes', () => {
  const actions = workflowFiles().flatMap((file) => {
    const workflow = loadYaml(readFileSync(file, 'utf8'))
    return remoteActions(workflow, file)
  })
  const failures = actions.map(exercise).filter((result) => result.changed || result.scriptRan)
  assert.deepEqual(
    failures.map((result) => ({
      action: result.label,
      tagMoveChangedCommit: result.changed,
      publishedScriptExecuted: result.scriptRan,
    })),
    [],
  )
})

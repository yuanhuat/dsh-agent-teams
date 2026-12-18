import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runCodex } from '../src/codex-runner.ts'

// node --test scripts/codex-runner.test.mjs
// The fake CLI checks the outer bwrap namespace and the contract with Codex.
// Only a real CLI run can verify its implementation of the inner tool sandbox.
const mock = String.raw`#!/usr/bin/python3 -I
import os, subprocess, sys, tomllib
from pathlib import Path
args = sys.argv[1:]
config = tomllib.loads(Path('/private/codex/config.toml').read_text())
requirements = tomllib.loads(Path('/etc/codex/requirements.toml').read_text())
assert requirements['mcp_servers'] == {}
assert requirements['permissions']['filesystem']['deny_read'] == ['/private/codex/config.toml', '/private/codex/auth.json', '/private/answer']
assert 'mcp_servers' not in config and 'hooks' not in config
assert config['model_providers']['test']['base_url'] == 'https://example.invalid/v1'
assert config['projects']['/workspace']['trust_level'] == 'untrusted'
assert Path('/private/codex/auth.json').read_text() == 'fixture'
assert 'OPENAI_API_KEY' not in os.environ and 'DSH_HOME' not in os.environ
assert Path.cwd() == Path('/workspace')
for name in ['.agent-teams', '.dsh', '.git', '.codex', 'nested/state']:
    assert not list(Path(name).iterdir())
assert not Path('link-out').exists()
assert Path('public').read_text() == 'ok'
if args[0] == 'sandbox':
    assert '--include-managed-config' in args
    assert sys.stdin.read() == ''
    sys.exit(int(Path('reject-probe').exists()))

def value(key):
    return args[args.index(key)+1]
assert args[0] == 'exec' and args[-1] == '-'
assert '--ephemeral' in args and not any('bypass' in arg for arg in args)
assert value('--model') == 'model-1' and value('-c') == 'model_reasoning_effort="high"'
answer = Path(value('--output-last-message'))
prompt = sys.stdin.read()
assert prompt not in args
print('sensitive log', flush=True)
print('sensitive diagnostic', file=sys.stderr)
if prompt == 'error':
    sys.exit(17)
if prompt == 'timeout':
    import time
    time.sleep(30)
if prompt == 'missing':
    sys.exit(0)
if prompt == 'overflow':
    answer.write_bytes(b'a' * (1024 * 1024 + 1))
elif prompt == 'logs':
    sys.stderr.write('x' * (9 * 1024 * 1024))
elif prompt == 'hang':
    child = "import time,pathlib; time.sleep(0.6); pathlib.Path('late').touch()"
    subprocess.Popen([sys.executable, '-I', '-c', child], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    Path('ready').touch()
    import time
    time.sleep(30)
else:
    try:
        Path('written').write_text(prompt)
        assert value('--sandbox') == 'workspace-write'
    except OSError:
        assert value('--sandbox') == 'read-only'
    answer.write_text('  ' + prompt + '\n')
`

async function fixture(t) {
  const root = await mkdtemp('/tmp/codex-runner-')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace with spaces')
  const stateRoot = join(workspace, 'nested/state')
  const executable = join(root, 'mock codex')
  const vars = { HOME: home, DSH_HOME: join(home, '.dsh'), OPENAI_API_KEY: 'fixture' }
  const old = new Map(Object.keys(vars).map(key => [key, process.env[key]]))
  t.after(async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })
  Object.assign(process.env, vars)
  for (const dir of [stateRoot, vars.DSH_HOME, ...['.agent-teams', '.dsh', '.git', '.codex'].map(name => join(workspace, name))]) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'private'), 'hidden')
  }
  await symlink(join(vars.DSH_HOME, 'private'), join(workspace, 'link-out'))
  await writeFile(join(workspace, '.codex/config.toml'), 'invalid!')
  await writeFile(join(workspace, 'public'), 'ok')
  await mkdir(join(home, '.codex'))
  await writeFile(join(home, '.codex/auth.json'), 'fixture')
  await writeFile(join(home, '.codex/config.toml'), `
    model_provider = "test"
    [model_providers.test]
    name = "fixture"
    base_url = "https://example.invalid/v1"
    [mcp_servers.example]
    command = "never"
    [hooks]
  `)
  await writeFile(join(root, 'fixture'), mock, { mode: 0o700 })
  await symlink('fixture', executable)
  return {
    executable, workspace, stateRoot, model: 'model-1', effort: 'high', sandbox: 'read-only',
    prompt: '$(touch injected) "hello"\nsecond line', timeoutMs: 5000, signal: new AbortController().signal,
  }
}

const linux = { skip: process.platform !== 'linux' }
test('rejects cancellation, invalid policy, missing CLI and unsafe mounts before spawn', linux, async t => {
  const input = await fixture(t)
  await assert.rejects(runCodex({ ...input, signal: AbortSignal.abort('sensitive') }), /^Error: Codex aborted$/)
  await assert.rejects(runCodex({ ...input, sandbox: 'invalid' }), /Invalid Codex/)
  await assert.rejects(runCodex({ ...input, executable: '/missing-fixture' }), /executable unavailable/)
  await assert.rejects(runCodex({ ...input, stateRoot: input.workspace }), /isolation/)
  await link(join(input.stateRoot, 'private'), join(input.workspace, 'alias'))
  await assert.rejects(runCodex(input), /unsafe file aliases/)
  await rm(join(input.workspace, 'alias'))
  await symlink('/private/codex/auth.json', join(input.workspace, 'AGENTS.override.md'))
  await assert.rejects(runCodex(input), /isolation/)
  await rm(join(input.workspace, 'AGENTS.override.md'))
  await symlink('public', join(input.workspace, '.ssh'))
  await assert.rejects(runCodex(input), /isolation/)
})

test('isolates state and login, sends stdin literally and returns only the raw final answer', linux, async t => {
  const input = await fixture(t)
  for (const sandbox of ['read-only', 'workspace-write']) {
    assert.equal(await runCodex({ ...input, sandbox }), '  ' + input.prompt + '\n')
    assert.equal(existsSync(join(input.workspace, 'written')), sandbox === 'workspace-write')
    assert.equal(existsSync(join(input.workspace, 'injected')), false)
  }
  assert.equal(await readFile(join(input.workspace, 'written'), 'utf8'), input.prompt)
  assert.equal(await readFile(join(input.stateRoot, 'private'), 'utf8'), 'hidden')
  assert.equal(await readFile(join(process.env.HOME, '.codex/auth.json'), 'utf8'), 'fixture')
})

test('resolves a symlinked npm launcher to its installed platform binary', linux, async t => {
  const input = await fixture(t)
  const root = join(input.workspace, '..')
  const pkg = join(root, 'node_modules/@openai/codex')
  const platform = join(pkg, 'node_modules/@openai/codex-linux-' + process.arch)
  const target = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const bin = join(platform, 'vendor', target + '-unknown-linux-musl/bin')
  await mkdir(bin, { recursive: true })
  await mkdir(join(pkg, 'bin'))
  await writeFile(join(pkg, 'bin/codex.js'), 'throw new Error()')
  await writeFile(join(platform, 'package.json'), '{}')
  await writeFile(join(bin, 'codex'), mock, { mode: 0o700 })
  const executable = join(root, 'codex')
  await symlink(join(pkg, 'bin/codex.js'), executable)
  assert.equal(await runCodex({ ...input, executable }), '  ' + input.prompt + '\n')
})

test('bounds both streams, sanitizes errors and fails closed on a failed isolation check', linux, async t => {
  const input = await fixture(t)
  for (const [prompt, expected] of [
    ['error', /exec failed/], ['missing', /final answer/], ['overflow', /answer exceeded/], ['logs', /diagnostics exceeded/],
  ]) {
    await assert.rejects(runCodex({ ...input, prompt }), error => {
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /sensitive|fixture/)
      return true
    })
  }
  await writeFile(join(input.workspace, 'reject-probe'), '')
  await assert.rejects(runCodex({ ...input, sandbox: 'workspace-write' }), /tool isolation check failed/)
  assert.equal(existsSync(join(input.workspace, 'written')), false)
})

test('timeout and abort terminate the process tree including a detached descendant', linux, async t => {
  const input = await fixture(t)
  await assert.rejects(runCodex({ ...input, prompt: 'timeout', timeoutMs: 250 }), /timed out/)
  const controller = new AbortController()
  const ready = join(input.workspace, 'ready')
  const pending = assert.rejects(runCodex({
    ...input, prompt: 'hang', sandbox: 'workspace-write', signal: controller.signal,
  }), /aborted/)
  const poll = setInterval(() => {
    if (existsSync(ready)) controller.abort()
  }, 10)
  try {
    await pending
  } finally {
    clearInterval(poll)
  }
  await delay(800)
  assert.equal(existsSync(join(input.workspace, 'late')), false)
})

test('reject a directory different from the workspace authorized by the scheduler', linux, async t => {
  const input = await fixture(t)
  const { stat } = await import('node:fs/promises')
  const { dev, ino } = await stat(input.stateRoot, { bigint: true })
  await assert.rejects(runCodex({ ...input, workspaceIdentity: { dev, ino } }), /workspace changed/)
  assert.equal(existsSync(join(input.workspace, 'written')), false)
})

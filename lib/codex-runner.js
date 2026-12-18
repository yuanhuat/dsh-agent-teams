import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, realpathSync, statSync, } from 'node:fs';
import { lstat, opendir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
const CLI = '/opt/codex/bin/codex';
const MAX_ANSWER = 1024 * 1024;
const MAX_LOG = 8 * MAX_ANSWER;
const SYSTEM = ['/usr/bin', '/usr/lib', '/usr/lib64', '/bin', '/lib', '/lib64',
    '/usr/share/terminfo', '/usr/share/zoneinfo', '/usr/share/git-core'];
const ENV = {
    HOME: '/home/runner', CODEX_HOME: '/private/codex', PATH: '/opt/codex/codex-path:/usr/bin:/bin',
    SHELL: '/bin/bash', LANG: 'C.UTF-8', TERM: 'dumb', USER: 'runner',
};
class RunnerError extends Error {
}
function contains(parent, path) {
    const rel = relative(parent, path);
    return rel !== '..' && !rel.startsWith('../');
}
// Resolve the npm launcher on the host. Mount just the native entry point and
// its packaged helpers, even for installations in a private home directory.
function mountCli(args, executable, workspace) {
    try {
        const path = executable === 'codex'
            ? ['/usr/local/bin/codex', '/usr/bin/codex'].find(p => existsSync(p))
            : executable;
        if (!path || !isAbsolute(path))
            throw new Error();
        let binary = realpathSync(path);
        if (binary.endsWith('/@openai/codex/bin/codex.js')) {
            const target = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
            let root = dirname(dirname(binary));
            try {
                root = dirname(createRequire(binary).resolve('@openai/codex-linux-' + process.arch + '/package.json'));
            }
            catch {
                // Older npm releases shipped vendor/ directly in the launcher package.
            }
            const vendor = join(root, 'vendor', target + '-unknown-linux-musl');
            binary = realpathSync(join(vendor, existsSync(join(vendor, 'bin/codex')) ? 'bin/codex' : 'codex/codex'));
            for (const file of ['codex-package.json', 'bin/codex-code-mode-host', 'codex-path/rg', 'codex-resources/bwrap']) {
                const source = join(vendor, file);
                if (existsSync(source))
                    args.push('--ro-bind', realpathSync(source), join('/opt/codex', file));
            }
        }
        if (contains(workspace, binary) || !statSync(binary).isFile())
            throw new Error();
        accessSync(binary, constants.X_OK);
        args.push('--ro-bind', binary, CLI);
    }
    catch {
        throw new RunnerError('Codex executable unavailable or untrusted');
    }
}
// Reject multiply linked files instead of trusting a pathname mask for an
// inode that also has a name outside it. Do not follow links or cross devices.
async function verifyWorkspace(workspace, fdRoot, device, masks, signal) {
    // Device numbers alone do not distinguish a bind mount on the same FS.
    const mountInfo = await readFile('/proc/self/mountinfo', 'utf8');
    for (const record of mountInfo.trimEnd().split('\n')) {
        const point = record.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, value) => String.fromCharCode(parseInt(value, 8)));
        if (!point || (point !== workspace && contains(workspace, point)))
            throw new RunnerError('Codex workspace contains a nested mount');
    }
    // Resolve every child through the held descriptor, even if the original
    // directory is renamed or another directory takes its place mid-scan.
    async function visit(dir, logical) {
        for await (const entry of await opendir(dir)) {
            if (signal.aborted)
                throw new RunnerError('Codex aborted');
            const path = join(dir, entry.name);
            const name = join(logical, entry.name);
            if (masks.has(name) || entry.isSymbolicLink())
                continue;
            const info = await lstat(path);
            if (info.dev !== device)
                throw new RunnerError('Codex workspace contains a nested filesystem');
            if (!info.isDirectory()) {
                if (!info.isFile() || info.nlink !== 1)
                    throw new RunnerError('Codex workspace contains unsafe file aliases');
                continue;
            }
            // Each child is opened relative to a pinned parent. A directory swap
            // cannot redirect opendir to a different inode or a symlink target.
            let child;
            try {
                child = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            }
            catch (error) {
                const code = error.code;
                if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENOENT')
                    throw new RunnerError('Codex workspace changed');
                throw error;
            }
            try {
                const actual = fstatSync(child);
                if (actual.dev !== info.dev || actual.ino !== info.ino)
                    throw new RunnerError('Codex workspace changed');
                await visit('/proc/self/fd/' + child, name);
                const after = await lstat(path);
                if (after.dev !== info.dev || after.ino !== info.ino || !after.isDirectory())
                    throw new RunnerError('Codex workspace changed');
            }
            finally {
                closeSync(child);
            }
        }
    }
    await visit(fdRoot, workspace);
}
async function mountWorkspace(args, input, home, fds, masked) {
    if (!isAbsolute(input.workspace) || !isAbsolute(input.stateRoot))
        throw new Error();
    const workspace = realpathSync(input.workspace);
    if (contains(workspace, home))
        throw new Error();
    // Hold the selected directory open through validation and the actual bind.
    // Never ask bwrap to look up a mutable workspace alias after approval.
    const fd = openSync(workspace, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    fds.push(fd);
    const fdRoot = '/proc/self/fd/' + fd;
    const identity = fstatSync(fd, { bigint: true });
    const expected = input.workspaceIdentity ?? identity;
    if (identity.dev !== expected.dev || identity.ino !== expected.ino)
        throw new RunnerError('Codex workspace changed');
    // Codex reads project instructions itself, before its tool sandbox applies.
    for (const file of ['AGENTS.md', 'AGENTS.override.md']) {
        const entry = lstatSync(join(fdRoot, file), { throwIfNoEntry: false });
        if (entry && !entry.isFile())
            throw new Error();
    }
    const masks = new Set();
    for (const name of ['.agent-teams', '.dsh', '.codex', '.agents', '.git', '.ssh', '.aws']) {
        masks.add(join(workspace, name));
    }
    const privatePaths = [input.stateRoot, join(home, '.codex'), join(home, '.dsh'), process.env.DSH_HOME];
    for (const path of privatePaths) {
        if (!path)
            continue;
        const canonical = lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : resolve(path);
        if (contains(canonical, workspace))
            throw new Error();
        if (contains(workspace, canonical))
            masks.add(canonical);
        if (SYSTEM.some(dir => contains(dir, canonical) || contains(canonical, dir) || contains(dir, workspace))) {
            throw new Error();
        }
    }
    args.push(input.sandbox === 'workspace-write' ? '--bind-fd' : '--ro-bind-fd', String(2 + fds.length), '/workspace');
    // Never ask bwrap to create a mountpoint in the host checkout or follow
    // project-controlled links while setting up a mask.
    const covered = [];
    for (const path of [...masks].sort()) {
        if (covered.some(parent => contains(parent, path)))
            continue;
        const rel = relative(workspace, path);
        let current = fdRoot;
        for (const component of rel.split('/')) {
            current = join(current, component);
            const entry = lstatSync(current, { throwIfNoEntry: false });
            if (!entry)
                break;
            if (entry.isSymbolicLink())
                throw new Error();
            if (current !== join(fdRoot, rel))
                continue;
            const dest = join('/workspace', rel);
            if (entry.isDirectory())
                args.push('--tmpfs', dest, '--remount-ro', dest);
            else if (entry.isFile())
                args.push('--ro-bind', '/dev/null', dest);
            else
                throw new Error();
            covered.push(path);
            masked.push(dest);
        }
    }
    await verifyWorkspace(workspace, fdRoot, Number(identity.dev), masks, input.signal);
    const current = lstatSync(workspace, { bigint: true });
    if (current.dev !== identity.dev || current.ino !== identity.ino || realpathSync(input.workspace) !== workspace) {
        throw new RunnerError('Codex workspace changed');
    }
    return workspace;
}
// bwrap copies the two regular files into a per-run tmpfs, closes the FDs
// and never mounts the actual home. No host token is passed in argv or env.
function mountLogin(args, fds, home) {
    const dir = join(home, '.codex');
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error();
    for (const name of ['config.toml', 'auth.json']) {
        const path = join(dir, name);
        if (!lstatSync(path, { throwIfNoEntry: false }))
            continue;
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        fds.push(fd);
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > MAX_ANSWER || info.nlink !== 1)
            throw new Error();
        args.push('--perms', '0600', '--file', String(2 + fds.length), name === 'auth.json' ? '/private/codex/auth.json' : '/private/source.toml');
    }
}
// Static Python 3.11+ bootstrap runs *inside* bwrap. Parse TOML with the
// standard library. Retain only the selected HTTP provider, never arbitrary
// commands, credential helpers, hooks, trust records, plugins or MCP servers.
const BOOTSTRAP = String.raw `
import json, os, re, subprocess, sys, tomllib
from pathlib import Path

os.umask(0o077)
cli, mode, limit, masks, *command = sys.argv[1:]
# Inspect the actual mount namespace, not just the host pathname. A renamed
# workspace may have hidden a same-device bind mount from the host scan.
allowed_masks = set(json.loads(masks))
for record in Path('/proc/self/mountinfo').read_bytes().splitlines():
    point = re.sub(rb'\\([0-7]{3})', lambda m: bytes([int(m[1], 8)]), record.split(b' ')[4])
    if not point.startswith(b'/workspace/'):
        continue
    dest = os.fsdecode(point)
    if dest not in allowed_masks:
        sys.exit(76)
    allowed_masks.remove(dest)
if allowed_masks:
    sys.exit(76)
Path('/etc/passwd').write_text(f'runner:x:{os.getuid()}:{os.getgid()}::/home/runner:/bin/bash\n')
Path('/etc/group').write_text(f'runner:x:{os.getgid()}:\n')
Path('/etc/codex/requirements.toml').write_text("""
[mcp_servers]
[permissions.filesystem]
deny_read = ["/private/codex/config.toml", "/private/codex/auth.json", "/private/answer"]
""")

source = Path('/private/source.toml')
settings = tomllib.loads(source.read_text()) if source.exists() else {}
source.unlink(missing_ok=True)
provider = settings.get('model_provider', 'openai')
config = [
    'approval_policy = "never"',
    'cli_auth_credentials_store = "file"',
    'web_search = "disabled"',
    'projects."/workspace".trust_level = "untrusted"',
]
def literal(value):
    if isinstance(value, dict):
        return '{' + ', '.join(literal(k) + ' = ' + literal(v) for k,v in value.items()) + '}'
    if type(value) not in (str, int, bool):
        sys.exit(71)
    return json.dumps(value, ensure_ascii=False)

for key in ('model_provider', 'openai_base_url', 'chatgpt_base_url'):
    if key in settings:
        config.append(key + ' = ' + literal(settings[key]))
providers = settings.get('model_providers', {})
if provider in providers:
    fields = providers[provider]
    if 'auth' in fields or 'env_key' in fields:
        sys.exit(72)
    config.append('[model_providers.' + literal(provider) + ']')
    for key in ('name', 'base_url', 'wire_api', 'requires_openai_auth', 'experimental_bearer_token',
                'http_headers', 'query_params', 'supports_websockets', 'stream_idle_timeout_ms'):
        if key in fields:
            config.append(key + ' = ' + literal(fields[key]))
elif provider != 'openai':
    sys.exit(71)
elif not Path('/private/codex/auth.json').is_file():
    sys.exit(72)
Path('/private/codex/config.toml').write_text('\n'.join(config) + '\n')
del config, providers, settings

# Reject old CLIs or hosts that cannot enforce the inner read restriction.
# Never give the preflight access to the task on stdin.
profile = ':workspace' if mode == 'workspace-write' else ':read-only'
check = """
import glob, os, sys
roots = [''] + glob.glob('/proc/[0-9]*/root')
sys.exit(int(any(os.access(root + '/private/codex/config.toml', os.R_OK) for root in roots)))
"""
probe = [cli, 'sandbox', '--include-managed-config', '-P', profile, '--',
         '/usr/bin/python3', '-I', '-S', '-c', check]
if subprocess.run(probe, stdin=subprocess.DEVNULL, stdout=sys.stderr).returncode:
    sys.exit(73)

answer = Path('/private/answer')
if subprocess.run([cli, *command], stdout=sys.stderr).returncode:
    sys.exit(74)
if not answer.is_file() or answer.is_symlink():
    sys.exit(75)
with answer.open('rb') as stream:
    sys.stdout.buffer.write(stream.read(int(limit) + 1))
`;
async function argumentsFor(input, fds) {
    const home = realpathSync(homedir());
    const args = ['--die-with-parent', '--unshare-all', '--unshare-user', '--uid', '1000', '--gid', '1000', '--share-net', '--cap-drop', 'ALL',
        '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', ENV.HOME,
        '--dir', '/etc/codex', '--size', String(64 * MAX_ANSWER), '--tmpfs', '/private',
        '--perms', '0700', '--dir', ENV.CODEX_HOME];
    for (const path of [...SYSTEM, '/etc/ld.so.cache', '/etc/hosts', '/etc/resolv.conf',
        '/etc/nsswitch.conf', '/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt']) {
        args.push('--ro-bind-try', path, path);
    }
    const masked = [];
    const workspace = await mountWorkspace(args, input, home, fds, masked);
    mountCli(args, input.executable, workspace);
    mountLogin(args, fds, home);
    return [...args, '--chdir', '/workspace', '--', '/usr/bin/python3', '-I', '-S', '-c', BOOTSTRAP,
        CLI, input.sandbox, String(MAX_ANSWER), JSON.stringify(masked), 'exec', '--ephemeral', '--skip-git-repo-check',
        '--sandbox', input.sandbox, '--model', input.model, '-c', 'model_reasoning_effort=' + JSON.stringify(input.effort),
        '--output-last-message', '/private/answer', '-'];
}
const FAILURES = {
    71: 'Codex provider configuration unsupported',
    72: 'Codex file login required or authentication method unsupported',
    73: 'Codex tool isolation check failed',
    74: 'Codex exec failed, check login and model availability',
    75: 'Codex did not produce a final answer',
    76: 'Codex mounted workspace contains an unexpected mount',
};
/** Run one authorized turn. The caller owns result validation and team state. */
export async function runCodex(input) {
    if (process.platform !== 'linux')
        throw new RunnerError('Codex requires Linux isolation');
    if (input.signal.aborted)
        throw new RunnerError('Codex aborted');
    if (!['read-only', 'workspace-write'].includes(input.sandbox)
        || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 2_147_483_647
        || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(input.model) || !/^[a-zA-Z0-9_-]+$/.test(input.effort)) {
        throw new RunnerError('Invalid Codex execution settings');
    }
    const fds = [];
    try {
        const args = await argumentsFor(input, fds);
        if (input.signal.aborted)
            throw new RunnerError('Codex aborted');
        const child = spawn('/usr/bin/bwrap', args, {
            cwd: '/', env: ENV, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe', ...fds],
        });
        return new Promise((resolveAnswer, reject) => {
            let failure;
            const chunks = [];
            let output = 0;
            let log = 0;
            let stdinError = false;
            function stop(message) {
                if (failure)
                    return;
                failure = message;
                // bwrap's PID namespace also tears down processes that called setsid.
                // Wait for close even on cancellation so the scheduler can safely reuse the workspace.
                if (child.pid && child.exitCode === null && child.signalCode === null) {
                    try {
                        process.kill(-child.pid, 'SIGKILL');
                    }
                    catch {
                        child.kill('SIGKILL');
                    }
                }
            }
            const abort = () => stop('Codex aborted');
            const timer = setTimeout(() => stop('Codex timed out'), input.timeoutMs);
            input.signal.addEventListener('abort', abort, { once: true });
            child.once('error', () => stop('Codex isolation unavailable'));
            child.stdin.on('error', () => { stdinError = true; });
            child.stdout.on('error', () => stop('Codex output failed'));
            child.stderr.on('error', () => stop('Codex diagnostics failed'));
            child.stdout.on('data', (chunk) => {
                output += chunk.length;
                if (output > MAX_ANSWER)
                    stop('Codex answer exceeded size limit');
                else
                    chunks.push(chunk);
            });
            child.stderr.on('data', (chunk) => {
                log += chunk.length;
                if (log > MAX_LOG)
                    stop('Codex diagnostics exceeded size limit');
            });
            child.once('close', code => {
                clearTimeout(timer);
                input.signal.removeEventListener('abort', abort);
                if (code !== 0)
                    failure ??= FAILURES[code ?? -1] ?? 'Codex isolation or configuration failed';
                if (stdinError)
                    failure ??= 'Codex input failed';
                if (failure)
                    return reject(new RunnerError(failure));
                try {
                    const answer = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
                    if (!answer.trim())
                        throw new Error();
                    resolveAnswer(answer);
                }
                catch {
                    reject(new RunnerError('Codex final answer empty or invalid'));
                }
            });
            if (input.signal.aborted)
                abort();
            else
                child.stdin.end(input.prompt);
        });
    }
    catch (error) {
        if (error instanceof RunnerError)
            throw error;
        throw new RunnerError('Codex isolation or configuration failed');
    }
    finally {
        for (const fd of fds)
            closeSync(fd);
    }
}

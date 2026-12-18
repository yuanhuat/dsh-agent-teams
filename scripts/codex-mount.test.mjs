// Exercise a real same-device nested bind in a disposable mount namespace.
// The mock hides the mount from the host pre-check only, simulating a rename.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import test from 'node:test'

if (process.argv[2] === '--inside') {
  const base = process.argv[3]
  const workspace = join(base, 'workspace')
  execFileSync('mount', ['--bind',join(base,'outside'),join(workspace,'nested')])
  const mock = 'data:text/javascript,' + encodeURIComponent(`export * from 'node:fs/promises'
    export const readFile = async () => '1 0 0:1 / / rw - tmpfs tmpfs rw'`)
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/codex-runner.ts')) {
      return {url:mock,shortCircuit:true}
    }
    return next(specifier,context)
  } })
  const { runCodex } = await import('../src/codex-runner.ts')
  hook.deregister()
  await assert.rejects(runCodex({ workspace, executable: '/usr/bin/true', stateRoot: join(workspace,'.agent-teams'),
    sandbox:'read-only', model:'fixture', effort:'high', timeoutMs:5000, prompt:'fixture',signal:new AbortController().signal }),
    /mounted workspace contains an unexpected mount/)
} else {
  test('post-bind check rejects a nested mount hidden from the host path scan', {skip:process.platform!=='linux'}, t => {
    const root=mkdtempSync(join(tmpdir(),'agent-teams-mount-'))
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    for (const path of ['workspace/nested','outside','home/.codex']) mkdirSync(join(root,path),{recursive:true})
    writeFileSync(join(root,'home/.codex/auth.json'),'{}')
    const result=spawnSync('unshare',['--mount','--propagation','private','--',process.execPath,fileURLToPath(import.meta.url),'--inside',root],
      {encoding:'utf8',env:{HOME:join(root,'home'),PATH:process.env.PATH,LANG:'C'}})
    if (result.status !== 0 && result.stderr.startsWith('unshare: unshare failed: Operation not permitted')) {
      return t.skip('mount namespace unavailable')
    }
    assert.equal(result.status,0,result.stderr)
  })
}
if (process.argv[2] !== '--inside') test('a directory swapped for a symlink after lstat cannot redirect the scan', {skip:process.platform!=='linux'}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'agent-teams-swap-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const workspace=join(root,'project')
  for(const path of ['project/child','outside']) mkdirSync(join(root,path),{recursive:true})
  const mock='data:text/javascript,' + encodeURIComponent(`export * from 'node:fs/promises'
    import {lstat as inspect,rename,symlink} from 'node:fs/promises'
    export let swapped=false
    export async function lstat(path,...args){
      const info=await inspect(path,...args)
      if (!swapped && path.endsWith('/child')) {
        await rename(path,path+'-original')
        await symlink(${JSON.stringify(join(root,'outside'))},path)
        swapped=true
      }
      return info
    }`)
  const hook=registerHooks({resolve(specifier,context,next){
    if(specifier==='node:fs/promises' && context.parentURL?.endsWith('codex-runner.ts?swap')) return {url:mock,shortCircuit:true}
    return next(specifier,context)
  }})
  const {runCodex}=await import('../src/codex-runner.ts?swap').finally(()=>hook.deregister())
  await assert.rejects(runCodex({workspace,executable:'/usr/bin/true',stateRoot:join(workspace,'.agent-teams'),sandbox:'read-only',model:'test',effort:'high',timeoutMs:3000,prompt:'test',signal:new AbortController().signal}),/^Error: Codex workspace changed$/)
  assert.equal((await import(mock)).swapped,true)
})

/** Real Harness, local deterministic model. No live profiles or provider keys. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, symlinkSync, rmSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runRuntimeScenarios } from './harness-runtime-scenarios.mjs'

const root = resolve(import.meta.dirname,'..')
const folder = mkdtempSync(join(tmpdir(),'dsh-context-test-'))
const modules = join(folder,'node_modules')
try {
  mkdirSync(join(modules,'@nanmicoder'),{ recursive: true })
  const host=process.env.AGENT_TEAMS_TEST_DSH_ROOT
  const scope=join(modules,'@deepseek-ai')
  const plugin=join(modules,'@nanmicoder/dsh-agent-teams')
  if (host) {
    const installed=join(resolve(host),'node_modules/@deepseek-ai')
    mkdirSync(scope)
    symlinkSync(resolve(host),join(scope,'dsh'),'dir')
    for (const name of readdirSync(installed)) if (name !== 'dsh') symlinkSync(join(installed,name),join(scope,name),'dir')
    mkdirSync(plugin)
    for (const name of ['lib','package.json','cordis.patch.yml']) cpSync(join(root,name),join(plugin,name),{recursive:true})
    for (const name of ['cordis','schemastery']) symlinkSync(join(root,'node_modules',name),join(modules,name),'dir')
  } else {
    symlinkSync(join(root,'node_modules/@deepseek-ai'),scope,'dir')
    symlinkSync(root,plugin,'dir')
  }
  const runs = await runRuntimeScenarios({ report: folder, runtime: folder, linkWorkspacePackages:true,
    selectedScenarios: ['progressive-entry'], environment: env => ({ PATH: process.env.PATH, HOME:folder, ...env }),
    command: async ([cmd,...args],cwd,env,_,timeout) => {
      const result=spawnSync(cmd,args,{env,cwd,timeout,encoding:'utf8',maxBuffer:8*1024*1024})
      if(result.status !== 0) console.error(result.stderr.slice(-1100))
      const rows=readFileSync(env.LAB_TRACE,'utf8').trim().split('\n').map(row=>JSON.parse(row))
      const claims=rows.filter(item=>item.event==='materialized-claim-passed').map(e=>e.compact)
      console.log('Claim pairs:',claims.length)
      assert.ok(claims.length >= 6)
      for (const pair of claims) assert.deepEqual(pair,[true,false], 'only an exact current-step delivery can be reused')
      return {...result,code:result.status,timedOut:result.error?.code==='ETIMEDOUT'}
    } })
  console.log(runs.map(run=>run.assertions))
  assert.ok(runs.every(r=>r.passed))
} finally {
  rmSync(folder,{recursive:true,force:true})
}

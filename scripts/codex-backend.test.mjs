import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readTeam, writeTeam, readMailbox } from '../lib/state.js'

const live = process.env.AGENT_TEAMS_LIVE_CODEX === '1'
const model = process.env.AGENT_TEAMS_TEST_MODEL || 'gpt-6.3-astra'
const readerModel = process.env.AGENT_TEAMS_TEST_READER || model
const stub = 'data:text/javascript,' + encodeURIComponent('export const requests = []; export const runCodex = args => new Promise((resolve, reject) => {requests.push({ ...args, resolve, reject }); args.signal.addEventListener("abort", () => reject(new Error("Codex aborted")), { once: true })})')
const { requests } = await import(stub)
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (!live && specifier === './codex-runner.js') return { url: stub, shortCircuit: true }
  return next(specifier, context)
} })
const { registerAgentTeamsTools } = await import('../lib/tools.js')
const { codexRoute, effectiveSandbox, planFingerprint } = await import('../lib/codex-runtime.js')
hooks.deregister()

async function until(probe, timeout = live ? 180000 : 3000) {
  const end = Date.now() + timeout
  do {
    const result = await probe()
    if (result) return result
    await delay(15)
  } while (Date.now() < end)
  assert.fail('Expected worker or durable result not observed')
}

async function mount(t, overrides = {}) {
  requests.length = 0
  const workspace = await mkdtemp(join(tmpdir(),'agent-teams-cli-'))
  const stateRoot = join(workspace,'.agent-teams')
  const captain = { id:'captain-' + workspace.split('/').pop(), status:'idle', options:{provider:'fake',model:'dsh-model'},
    steer() {}, cancel() {}, session:{ header:{cwd:workspace,seedLength:0},events:[],inheritedEventCount:0, append(type,data){ this.events.push({type,data}) },
      requestHeader:()=>({config:{provider:'fake',model:'dsh-model'}}) } }
  captain.session.id = captain.id
  const defs = new Map(), disposers = []
  const runtime = registerAgentTeamsTools({
    on: () => () => {}, effect: setup => { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: {warn() {},debug() {}}, agents:{get:id=>id===captain.id?captain:undefined},
    tools:{register:def=>defs.set(def.name,def)},
    llm:{ listModels:async()=>[{id:'dsh-model'}], resolveCallConfig:async c=>c },
    subagents:{followup:async()=>{},registerContinuableSetup:()=>()=>{},getProvider(){throw Error('unexpected DSH child')}},
  },{stateDir:'.agent-teams',maxMembers:8,memberProvider:'spawn',profiles:{},toolPolicies:{},
    codex:{enabled:true,models:[model,readerModel],efforts:['high'],maxConcurrency:1,writableWorkspaces:[workspace]},...overrides})
  t.after(async()=>{for (const dispose of disposers.reverse()) await dispose(); await rm(workspace,{recursive:true,force:true})})
  const invoke = (name,args) => defs.get('agent_teams_'+name).execute(args,{agent:captain,signal:new AbortController().signal})
  const create = (members,tasks,approval='required') => invoke('create',{name:'sample',approval,plan:{members,tasks}})
  const load = () => readTeam(stateRoot,'sample')
  const control = {workspace,teamId:'sample',captain}
  const approve = async () => runtime.approveStagedTeam(captain,'sample',undefined,planFingerprint(await load()))
  return {runtime,workspace,control,invoke,create,load,approve,captain,stateRoot}
}
const worker = {name:'cli', backend:'codex', model, reasoning_effort:'high'}
const task = {id:'one',assignee:'cli',subject:'inspect'}
const complete = output => JSON.stringify({status:'completed',output})
const fake = {skip:live}

test('Codex is opt-in, routes from owner allowlist, never via DSH catalog',fake, async t=>{
  const f=await mount(t,{codex:undefined})
  await assert.rejects(f.create([worker],[task]),/disabled/)
  const config={enabled:true,models:[model]}
  assert.throws(()=>codexRoute(config,{...worker,model:'other'},f.workspace),/model/)
  assert.throws(()=>codexRoute(config,{...worker,toolPolicy:'restricted'},f.workspace),/tool policies/)
  assert.throws(()=>codexRoute(config,{...worker,sandbox:'workspace-write'},f.workspace),/owner-approved/)
  assert.equal(requests.length,0)
})

test('Web write grants bind the assignment, verification stays read-only',fake,async t=>{
  const f=await mount(t)
  const editor={...worker,sandbox:'workspace-write'}
  await assert.rejects(f.create([editor],[task],'automatic'),/staged/)
  await f.create([editor],[task])
  await assert.rejects(f.runtime.approveStagedTeam(f.captain,'sample'),/Web/)
  assert.equal(requests.length,0)
  await f.approve()
  const request=await until(()=>requests[0]);assert.equal(request.sandbox,'workspace-write')
  const team=await f.load()
  assert.throws(()=>effectiveSandbox(team.members[0],{...team.tasks[0],subject:'changed'}),/approval/)
  assert.equal(effectiveSandbox(team.members[0],{...team.tasks[0],kind:'review'}),'read-only')
  request.resolve(complete('ok'))
  await until(async()=> (await f.load()).tasks[0].status==='completed')
})

test('unread guidance holds settlement, preserves attempt and unblocks direct dependency once',fake,async t=>{
  const f=await mount(t)
  await f.create([worker,{...worker,name:'other'}],[task,{id:'two',subject:'verify',assignee:'other',dependencies:['one']}])
  assert.equal(requests.length,0);await f.approve()
  const first=await until(()=>requests[0]);const attempt=(await f.load()).tasks[0].attemptId
  assert.equal(first.sandbox,'read-only');assert.ok(!first.prompt.includes(attempt))
  await f.invoke('send_message',{to:'cli',content:'check the totals'})
  first.resolve(complete('provisional'))
  const next=await until(()=>requests[1]);assert.match(next.prompt,/check the totals/);assert.match(next.prompt,/provisional/)
  assert.equal((await f.load()).tasks[0].attemptId,attempt)
  next.resolve(complete('final report'))
  const second=await until(()=>requests[2]);assert.match(second.prompt,/final report/)
  assert.ok(!second.prompt.includes(attempt));second.resolve(complete('verified'))
  await until(async()=> (await f.load()).tasks.every(x=>x.status==='completed'))
  assert.equal(requests.length,3);assert.ok((await readMailbox(f.stateRoot,'sample','cli'))[0].readAt)
})

test('invalid result cannot bypass review gate or unlock downstream',fake,async t=>{
  const f=await mount(t);await f.create([worker],[task,{id:'two',subject:'blocked',dependencies:['one'],assignee:'cli'}])
  const team=await f.load();Object.assign(team.tasks[0],{kind:'requirements',objective:'inspect',acceptance:['covered']});await writeTeam(f.stateRoot,team)
  await f.approve();(await until(()=>requests[0])).resolve(complete('no verdict'))
  await until(async()=> (await f.load()).tasks[0].status==='failed')
  assert.equal((await f.load()).tasks[1].status,'pending');assert.equal(requests.length,1)
})

test('pause drains CLI and explicitly resumes the same task; archive aborts it',fake,async t=>{
  const f=await mount(t);await f.create([worker],[task]);await f.approve()
  const first=await until(()=>requests[0]);const attempt=(await f.load()).tasks[0].attemptId
  await f.runtime.pauseTeam(f.control);assert.ok(first.signal.aborted)
  await f.runtime.resumeTeam({...f.control,reason:'test restore'})
  const next=await until(()=>requests[1]);assert.equal((await f.load()).tasks[0].attemptId,attempt)
  await f.runtime.archiveTeam(f.control);assert.ok(next.signal.aborted)
})

test('real CLI reads and writes only with explicit Web approval',{skip:!live,timeout:240000},async t=>{
  const f=await mount(t,{execution:{ceilings:{maxConcurrency:4,timeoutMs:180000,maxTurns:12}}})
  await writeFile(join(f.workspace,'input.txt'),'same-source-42')
  await f.create([{...worker,model:readerModel,timeoutMs:120000},{...worker,name:'writer',sandbox:'workspace-write'}],[
    {...task,subject:'Read input.txt with the shell. Your only job is to return its single line exactly as the JSON output field in your response. Do not create or modify any files.'},
    {id:'two',subject:'Copy the exact input.txt bytes to result.txt in this workspace and verify them. Return completed only if this succeeds.',assignee:'writer',dependencies:['one']},
  ])
  await f.runtime.updateStagedPlan(f.captain,'sample',{action:'update_limits',limits:{maxConcurrency:1,timeoutMs:150000,maxTurns:10}})
  await f.approve()
  const team=await until(async()=>{const s=await f.load();return s.tasks.every(t=>t.status==='completed')||s.tasks.some(t=>t.status==='failed')?s:null})
  const diagnostics=team.tasks.map((task,i)=>team.members[i].lastError ?? (task.status==='failed' ? task.output?.slice(0,240) : '')).join('; ')
  assert.deepEqual(team.tasks.map(x=>x.status),['completed','completed'],diagnostics)
  assert.deepEqual(team.members.map(m=>[m.model,m.reasoningEffort]),[[readerModel,'high'],[model,'high']])
  assert.equal(team.tasks[0].output,'same-source-42')
  assert.equal(await readFile(join(f.workspace,'result.txt'),'utf8'),'same-source-42')
})
test('stale browser plan is rejected; newly added writer tasks wait for fresh approval',fake,async t=>{
  const f=await mount(t)
  await f.create([{...worker,sandbox:'workspace-write'}],[task])
  const old=planFingerprint(await f.load())
  await f.runtime.updateStagedPlan(f.captain,'sample',{action:'update_task',taskId:'t1',subject:'different',assignee:'cli',dependencies:[]})
  await assert.rejects(f.runtime.approveStagedTeam(f.captain,'sample',undefined,old),/fresh Web approval/)
  assert.equal(requests.length,0)
  await f.approve();(await until(()=>requests[0])).resolve(complete('first'))
  await until(async()=> (await f.load()).tasks[0].status==='completed')
  await f.invoke('create_task',{subject:'new task',assignee:'cli'})
  const updated=await f.load();assert.equal(updated.tasks[1].status,'pending');assert.equal(requests.length,1)
  await assert.rejects(f.runtime.approveCodexTask(f.captain,'sample','t2',old),/changed/)
  await f.runtime.approveCodexTask(f.captain,'sample','t2',planFingerprint(updated))
  const next=await until(()=>requests[1]);assert.equal(next.sandbox,'workspace-write')
  next.resolve(complete('second'));await until(async()=> (await f.load()).tasks[1].status==='completed')
})

test('member removal fences task reissue until old CLI has exited',fake,async t=>{
  const f=await mount(t);await f.create([worker,{...worker,name:'new'}],[task]);await f.approve()
  const old=await until(()=>requests[0]);const before=await f.load()
  await f.invoke('remove_member',{name:'cli'})
  assert.ok(old.signal.aborted);old.resolve(complete('stale'))
  const next=await until(()=>requests[1]);const after=await f.load()
  assert.equal(after.tasks[0].assignee,'new');assert.notEqual(before.tasks[0].attemptId,after.tasks[0].attemptId)
  next.resolve(complete('replacement'));await until(async()=> (await f.load()).tasks[0].output==='replacement')
})

test('legacy team adopts runtime ownership and active contract cannot be amended',fake,async t=>{
  const f=await mount(t);await f.invoke('create',{name:'sample',approval:'automatic'})
  const team=await f.load();delete team.runtimeControl;await writeTeam(f.stateRoot,team)
  await f.invoke('add_member',worker)
  assert.ok((await f.load()).runtimeControl.ownerId)
  await f.invoke('create_task',{subject:'requirements',assignee:'cli',kind:'requirements',objective:'assess',acceptance:['tested']})
  const first=await until(()=>requests[0])
  await assert.rejects(f.invoke('amend_task',{task_id:'t1',reason:'test',objective:'changed'}),/drain/)
  first.resolve(JSON.stringify({status:'completed',verdict:'pass',output:'tested'}));await until(async()=> (await f.load()).tasks[0].status==='completed')
})

test('malformed JSON fails once without publishing the raw response',fake,async t=>{
  const f=await mount(t);await f.create([worker],[task],'automatic')
  const first=await until(()=>requests[0]);first.resolve('raw-private-fixture')
  await until(async()=> (await f.load()).tasks[0].status==='failed')
  assert.doesNotMatch(JSON.stringify(await f.load()),/raw-private-fixture/)
  assert.equal(requests.length,1)
})
test('a rejected review automatically creates a repair and another review without escalating writes',fake,async t=>{
  const f=await mount(t)
  await f.invoke('create',{name:'sample',approval:'required'})
  await f.invoke('add_member',{...worker,sandbox:'workspace-write'})
  await f.invoke('add_member',{...worker,name:'reviewer'})
  const impl=await f.invoke('create_task',{subject:'implement',kind:'implementation',assignee:'cli',objective:'edit fixture',acceptance:['ready'],verify:['check'],inScope:['fixture.txt']})
  await f.invoke('create_task',{subject:'review',kind:'review',assignee:'reviewer',reviewedTaskId:impl.task_id,dependencies:[impl.task_id],objective:'check fixture',acceptance:['ready']})
  await f.approve()
  const req=await until(()=>requests[0]);await writeFile(join(f.workspace,'fixture.txt'),'one')
  req.resolve(JSON.stringify({status:'completed',output:'done',changedPaths:['fixture.txt'],acceptanceResults:[{criterion:'ready',status:'passed'}],commandsRun:[{command:'check',status:'passed',exitCode:0}]}))
  const review=await until(()=>requests[1]);assert.equal(review.sandbox,'read-only')
  review.resolve(JSON.stringify({status:'failed',verdict:'needs_revision',output:'fix',findings:[{id:'f1',severity:'high',problem:'incomplete',requiredFix:'complete fixture',file:'fixture.txt'}]}))
  const team=await until(async()=>{const s=await f.load();return s.tasks[1].status==='failed'?s:null})
  assert.equal(team.tasks[1].verdict,'needs_revision')
  assert.deepEqual(team.tasks.slice(2).map(t=>t.kind),['repair','review'])
  assert.equal(team.tasks[2].status,'pending');assert.equal(requests.length,2)
})

test('concurrency is shared and a reissued attempt cannot take the original result',fake,async t=>{
  const f=await mount(t);await f.create([worker,{...worker,name:'other'}],[task,{id:'two',subject:'second',assignee:'other'}]);await f.approve()
  const first=await until(()=>requests[0]);assert.equal(requests.length,1)
  const prior=(await f.load()).tasks[0].attemptId
  await f.runtime.reassignTask({...f.control,taskId:'t1',assignee:'cli',reason:'retry'})
  assert.ok(first.signal.aborted);first.resolve(complete('stale'))
  const second=await until(()=>requests[1]);assert.match(second.prompt,/second/);second.resolve(complete('other'))
  const retry=await until(()=>requests[2]);assert.notEqual((await f.load()).tasks[0].attemptId,prior)
  retry.resolve(complete('new'));await until(async()=> (await f.load()).tasks[0].output==='new')
})
test('failed CLI continuation preserves unread guidance and explicit resume retries the same attempt',fake,async t=>{
  const f=await mount(t);await f.create([worker],[task]);await f.approve()
  const first=await until(()=>requests[0]);const attempt=(await f.load()).tasks[0].attemptId
  await f.invoke('send_message',{to:'cli',content:'one more check'})
  first.resolve(complete('partial'))
  const second=await until(()=>requests[1]);second.resolve('not JSON')
  await until(async()=> (await f.load()).runtimeControl.status==='partial')
  const paused=await f.load();assert.equal(paused.tasks[0].status,'in_progress')
  assert.equal((await readMailbox(f.stateRoot,'sample','cli'))[0].readAt,undefined)
  await f.runtime.resumeTeam({...f.control,reason:'retry'})
  const last=await until(()=>requests[2]);assert.match(last.prompt,/one more check/)
  assert.equal((await f.load()).tasks[0].attemptId,attempt)
  last.resolve(complete('fixed'));await until(async()=> (await f.load()).tasks[0].status==='completed')
  await until(async()=> (await readMailbox(f.stateRoot,'sample','cli'))[0].readAt)
})

test('handoff destination cannot be removed or amended before the source drains',fake,async t=>{
  const f=await mount(t);await f.create([worker,{...worker,name:'target'}],[task])
  const team=await f.load();team.members[0].stopping=true
  Object.assign(team.tasks[0],{reassigning:true,handoffFromMemberId:'codex:cli',handoffId:'handoff',assignee:'target'})
  await writeTeam(f.stateRoot,team)
  await assert.rejects(f.invoke('remove_member',{name:'target'}),/handoff/)
  await assert.rejects(f.invoke('amend_task',{task_id:'t1',reason:'test',objective:'changed'}),/drain/)
  assert.equal((await f.load()).tasks[0].handoffId,'handoff')
})

test('interrupted removal is recoverable by retrying the same named member',fake,async t=>{
  const f=await mount(t);await f.create([worker],[task]);const team=await f.load()
  team.members[0].status='removed';delete team.tasks[0].assignee
  Object.assign(team.tasks[0],{reassigning:true,handoffFromMemberId:'codex:cli',handoffId:'handoff'})
  await writeTeam(f.stateRoot,team)
  await f.invoke('remove_member',{name:'cli'})
  assert.equal((await f.load()).tasks[0].reassigning,false)
})

test('snapshot carries the exact staged contract, fingerprint, model and sandbox',fake,async t=>{
  const f=await mount(t);await f.create([{...worker,sandbox:'workspace-write'}],[task])
  const team=await f.load();Object.assign(team.tasks[0],{objective:'change one file',inScope:['one'],acceptance:['checked'],verify:['check']})
  const {assembleTeamSnapshot}=await import('../lib/snapshot.js')
  const snap=await assembleTeamSnapshot({agents:{get:()=>undefined},logger:{warn(){}}},f.workspace,f.stateRoot,team)
  assert.equal(snap.planFingerprint,planFingerprint(team));assert.equal(snap.members[0].backend,'codex')
  assert.equal(snap.members[0].sandbox,'workspace-write');assert.equal(snap.members[0].model,model)
  const shown=JSON.parse(snap.tasks[0].writeContract)
  for (const key of ['objective','inScope','acceptance','verify']) assert.deepEqual(shown[key],team.tasks[0][key])
})

test('malformed intermediate results cannot consume earlier guidance', fake, async t => {
  const f = await mount(t)
  await f.create([worker], [task]); await f.approve()
  const first = await until(() => requests[0])
  await f.invoke('send_message', {to: 'cli', content: 'instruction A'})
  first.resolve(complete('draft'))
  const follow = await until(() => requests[1])
  await f.invoke('send_message', {to: 'cli', content: 'instruction B'})
  follow.resolve('{"output":""}')
  await until(async () => (await f.load()).runtimeControl.status === 'partial')
  const mail = await readMailbox(f.stateRoot, 'sample', 'cli')
  assert.deepEqual(mail.map(m => m.readAt), [undefined, undefined])
  await f.runtime.resumeTeam({...f.control, reason: 'recover'})
  const retry = await until(() => requests[2])
  assert.match(retry.prompt, /instruction A/); assert.match(retry.prompt, /instruction B/)
  retry.resolve(complete('fixed')); await until(async () => (await f.load()).tasks[0].status === 'completed')
})

for (const via of ['tool', 'web']) test('ownerless handoff resumes through ' + via, fake, async t => {
  const f = await mount(t)
  await f.create([worker], [task])
  const team = await f.load()
  team.phase = 'running'; delete team.planReviewState
  Object.assign(team.tasks[0], {handoffId:'interrupted', reassigning:true})
  await writeTeam(f.stateRoot,team)
  if (via === 'web') await f.runtime.reassignTask({...f.control,taskId:'t1',assignee:'cli',reason:'recover'})
  else await f.invoke('reassign_task',{task_id:'t1',assignee:'cli',reason:'recover'})
  const first = await until(() => requests[0])
  assert.equal((await f.load()).tasks[0].reassigning, false)
  first.resolve(complete('fixed')); await until(async () => (await f.load()).tasks[0].status === 'completed')
})

test('CLI sees only direct inputs and authorized history; observation counts match actual serialized input',fake,async t=>{
  const f=await mount(t,{context:{maxReads:2,maxReadChars:5}})
  await f.create([worker],[task,{id:'middle',subject:'second',assignee:'cli',dependencies:['one']},
    {id:'last',subject:'last',assignee:'cli',dependencies:['middle']}]);await f.approve()
  const a=await until(()=>requests[0]);a.resolve(complete('prior-ancestor'))
  const b=await until(()=>requests[1]);assert.match(b.prompt,/prior-ancestor/)
  b.resolve(JSON.stringify({status:'completed',output:'whole-record',handoffSummary:'just-summary'}))
  const c=await until(()=>requests[2]);assert.doesNotMatch(c.prompt,/prior-ancestor|whole-record/);assert.match(c.prompt,/just-summary/)
  const request=(offset)=>JSON.stringify({contextRequest:{sourceTaskId:'t1',field:'output',offset}})
  c.resolve(request(0));const d=await until(()=>requests[3]);assert.match(d.prompt,/prior/);assert.doesNotMatch(d.prompt,/prior-ancestor/)
  d.resolve(request(5));const e=await until(()=>requests[4]);assert.match(e.prompt,/-ance/);assert.match(e.prompt,/prior/);e.resolve(complete('done'))
  const result=await until(async()=>{const row=(await f.load()).tasks[2];return row.status==='completed'?row:null})
  assert.equal(result.contextReads.pages.length,2)
  assert.deepEqual(result.contextStats.map(s=>s.kind),['assignment','lookup','lookup'])
  for(const [index,s] of result.contextStats.entries()){
    assert.equal(s.totalChars,Array.from(requests[index+2].prompt).length)
    assert.equal(s.totalChars,s.contractChars+s.dependencyChars+s.rulesChars+s.evidenceChars+s.guidanceChars+s.protocolChars+s.lookupChars)
    assert.equal(s.directCount,1)
  }
})

test('a blocked contract skips to an independent assignment without taking the entire team offline',fake,async t=>{
  const f=await mount(t,{context:{maxPromptChars:1800}})
  await f.create([worker],[{...task,description:'X'.repeat(2100)},{id:'two',subject:'second',assignee:'cli'}]);await f.approve()
  const b=await until(()=>requests[0]);assert.match(b.prompt,/second/);assert.doesNotMatch(b.prompt,/X{100}/)
  const {tasks,runtimeControl}=await f.load();assert.equal(tasks[0].status,'pending');assert.equal(tasks[0].attempt,0)
  assert.match(tasks[0].contextBlocked,/maxPromptChars/);assert.equal(runtimeControl.status,'running')
  b.resolve(complete('ok'));await until(async()=> (await f.load()).tasks[1].status==='completed')
})

test('a failed page execution keeps the request pending without spending quota',fake,async t=>{
  const f=await mount(t,{context:{maxReads:1}})
  await f.create([worker],[task,{id:'two',subject:'second',assignee:'cli',dependencies:['one']}]);await f.approve()
  const a=await until(()=>requests[0]);a.resolve(JSON.stringify({status:'completed',output:'long-record',handoffSummary:'short'}))
  const b=await until(()=>requests[1]);b.resolve(JSON.stringify({contextRequest:{sourceTaskId:'t1',field:'output'}}))
  const read=await until(()=>requests[2]);read.reject(new Error('runner failed'))
  await until(async()=> (await f.load()).runtimeControl.status==='partial')
  const paused=(await f.load()).tasks[1];assert.equal(paused.pendingContext.sourceTaskId,'t1');assert.equal(paused.contextReads,undefined)
  await f.runtime.resumeTeam({...f.control,reason:'retry the same page'})
  const invalid=await until(()=>requests[3]);assert.match(invalid.prompt,/long-record/);invalid.resolve('not valid JSON')
  await until(async()=> (await f.load()).runtimeControl.status==='partial')
  const retry=(await f.load()).tasks[1];assert.equal(retry.contextReads,undefined);assert.equal(retry.pendingContext.sourceTaskId,'t1')
  await f.runtime.resumeTeam({...f.control,reason:'retry invalid CLI envelope'})
  const next=await until(()=>requests[4]);assert.match(next.prompt,/long-record/);next.resolve(complete('ok'))
  await until(async()=> (await f.load()).tasks[1].status==='completed')
  const row=(await f.load()).tasks[1];assert.equal(row.contextReads.pages.length,1);assert.equal(row.pendingContext,undefined)
})

test('final turn retrieval waits for explicit resume, never duplicates the page or renews its budget',fake,async t=>{
  const f=await mount(t,{context:{maxReads:1},execution:{defaults:{maxTurns:1}}})
  await f.create([worker],[task,{id:'two',subject:'second',assignee:'cli',dependencies:['one']}]);await f.approve()
  const a=await until(()=>requests[0]);a.resolve(JSON.stringify({status:'completed',output:'private-history',handoffSummary:'short'}))
  const b=await until(()=>requests[1]);const attempt=(await f.load()).tasks[1].attemptId
  const request=JSON.stringify({contextRequest:{sourceTaskId:'t1',field:'output'}})
  b.resolve(request);await until(async()=> (await f.load()).runtimeControl.status==='partial')
  const p=(await f.load()).tasks[1];assert.equal(p.pendingContext.sourceTaskId,'t1');assert.equal(p.contextReads,undefined)
  await f.runtime.resumeTeam({...f.control,reason:'supplement approved'})
  const next=await until(()=>requests[2]);assert.match(next.prompt,/private-history/);assert.doesNotMatch(next.prompt,/Only if needed/)
  next.resolve(request);await until(async()=> (await f.load()).runtimeControl.status==='partial')
  const row=(await f.load()).tasks[1];assert.equal(row.attemptId,attempt);assert.equal(row.contextReads.pages.length,1)
  assert.equal(row.status,'in_progress');assert.equal(requests.length,3)
})

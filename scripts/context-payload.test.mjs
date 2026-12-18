import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buildContext, chars, contextText, contextPolicy, validateContextConfig, defaultContext, dependencyBlock, measure, withoutResidentRules} from '../lib/task-context.js'
import {assignmentPrompt} from '../lib/scheduler.js'
import {codexPrompt} from '../lib/codex-runtime.js'
import {Config} from '../lib/index.js'

const member={name:'worker',role:'reader',id:'member-test-123456',status:'working'}
const source=(id,deps=[],length=1000)=>({id:'t'+id,subject:'work'+id,dependencies:deps.map(n=>'t'+n),status:'completed',attempt:1,output:('RESULT-'+id+'|').padEnd(length,'a')})
function input(sources,deps,patch={}){
  const task={id:'t'+(sources.length+1),dependencies:deps.map(id=>'t'+id),status:'claimed',attempt:1,subject:'current',assignee:member.name,attemptId:'current-attempt-key',...patch}
  const team={id:'demo',description:'fixed business goal',members:[member],tasks:[...sources,task]}
  const context=buildContext(team,task,member,defaultContext)
  const dsh=assignmentPrompt({taskId:task.id,memberName:member.name,subject:task.subject,context,attempt:1,attemptId:task.attemptId},'.agent-teams',team.id)
  const cli=codexPrompt(context,member.name,true)
  assert.ok(!cli.includes(task.attemptId))
  assert.equal(JSON.parse(cli.split('\n').at(-1)).assignment.id,task.id)
  for(const [backend,prompt] of [['dsh',dsh],['codex',cli]]){
    const s=measure(prompt,task,backend,'assignment',context)
    assert.equal(s.totalChars,[...prompt].length)
    assert.equal(s.totalChars,s.contractChars+s.dependencyChars+s.rulesChars+s.guidanceChars+s.evidenceChars+s.protocolChars+s.lookupChars)
    assert.ok(s.protocolChars>0)
  }
  console.log('fixture',JSON.stringify({nodes:team.tasks.length,direct:context.directCount,summary:chars(context.dependencies),assignment:chars(dsh),fullClaimContext:chars(contextText(context)),cli:chars(cli)}))
  return {cli,dsh,context}
}

test('chain and diamond handoffs contain direct predecessors only; obligations remain intact',()=>{
  const rows=Array.from({length:10},(_,i)=>source(i+1,i?[i]:[]))
  const chain=input(rows,[10],{description:'contract-unique',nonGoals:['never-edit'],outOfScope:['vendor/'],deliverables:['result'],verify:['node inspect'],acceptance:['check'],coverageOf:['target']})
  for(const prompt of [chain.cli,chain.dsh]){
    assert.match(prompt,/RESULT-10[|]/);assert.doesNotMatch(prompt,/RESULT-[1-9][|]/)
    for(const key of ['contract-unique','never-edit','vendor/','result','node inspect','check','target'])assert.ok(prompt.includes(key))
  }
  const diamond=input([source(1),source(2,[1]),source(3,[1])],[2,3,2])
  assert.equal(diamond.context.directCount,2);assert.doesNotMatch(diamond.cli,/RESULT-1[|]/)
  assert.equal(diamond.context.dependencies.match(/RESULT-2[|]/g).length,1)
})

test('a long branch never displaces an immediate sibling; all ten wide inputs survive',()=>{
  const unequal=input([source(1,[],2000),...Array.from({length:8},(_,i)=>source(i+2,i?[i+1]:[],2000))],[1,9])
  assert.match(unequal.cli,/RESULT-1[|]/);assert.match(unequal.dsh,/RESULT-9[|]/);assert.doesNotMatch(unequal.cli,/RESULT-[2-8][|]/)
  const wide=input(Array.from({length:10},(_,i)=>source(i+1,[],2000)),[1,2,3,4,5,6,7,8,9,10])
  assert.equal(wide.context.truncatedCount,10);assert.ok(chars(wide.context.dependencies)<=3000)
  for(let i=1;i<=10;i++)assert.ok(wide.context.dependencies.includes('RESULT-'+i+'|'))
})

test('Unicode clipping, required index overflow and member credential containment',()=>{
  const row=source(1);row.output='🧩'.repeat(3000);row.attemptId='source-attempt-token';row.handoffSummary='test source-attempt-token summary'
  const {cli,dsh}=input([row],[1]);for(const p of [cli,dsh]){assert.doesNotMatch(p,/source-attempt-token/);assert.match(p,/redacted/)}
  const clipped=dependencyBlock([row],{...defaultContext,maxPerDependencyChars:60});assert.equal(chars(clipped.text),60);assert.ok(clipped.text.isWellFormed())
  const ids=dependencyBlock([row,source(2)],{...defaultContext,maxDependencyChars:2});assert.equal(ids.over,true);assert.match(ids.text,/t1 completed/);assert.match(ids.text,/t2 completed/);assert.ok(!ids.text.includes('🧩'))
})

test('owner defaults, workspace ceilings, duplicate resident rules, and profile guidance precedence',()=>{
  const workspace=process.cwd()
  const config=Config({context:{maxDependencyChars:2400,maxReads:0},execution:{workspaces:[{path:workspace,context:{maxDependencyChars:1500}}]}})
  validateContextConfig(config);const resolved=contextPolicy(config,workspace);assert.equal(resolved.maxDependencyChars,1500);assert.equal(resolved.maxReads,0)
  assert.throws(()=>validateContextConfig({context:{maxReads:1},execution:{workspaces:[{path:workspace,context:{maxReads:3}}]}}),/escalation/)
  const t=source(1);const worker={...member,executionPrompt:'member-only'}
  const c=buildContext({members:[worker],tasks:[t],description:'shared goal',profile:{protocol:'contract-specific',executionPrompt:'profile-only'}},t,worker,defaultContext,workspace,'owner-only')
  assert.deepEqual(c.rules,{goal:'shared goal',protocol:'contract-specific',executionInstructions:'member-only'})
  const hot=withoutResidentRules(c,{...worker,runtimeSetup:{persona:'shared goal / contract-specific / member-only'}},false)
  assert.deepEqual(hot.rules,{});assert.equal(hot.fingerprint,c.fingerprint)
  assert.deepEqual(withoutResidentRules(c,worker,false).rules,c.rules)
})

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const history = require('../shim/token-history');
const hooks = require('../shim/token-history-cursor-hook');
const memory = require('../shim/memory');
const NOW = Date.parse('2026-12-06T12:00:00Z');
let home: string, state: string, old: any;
beforeEach(() => {
 home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-native-history-')));
 old = Object.fromEntries(['HOME','XDG_CONFIG_HOME','XDG_STATE_HOME'].map(k => [k,process.env[k]]));
 process.env.HOME=home; process.env.XDG_CONFIG_HOME=path.join(home,'config'); process.env.XDG_STATE_HOME=path.join(home,'state');
 state=path.join(memory.stateRoot(),'token-history-v1');
});
afterEach(() => { for(const [k,v] of Object.entries(old)) { if(v===undefined) delete process.env[k]; else process.env[k]=v as string; } rmSync(home,{recursive:true,force:true}); });
function binding(project='*', token='fixture-token',runtime='cursor') { return {runtime,project,token,host:'https://receiver.example',endpoint:'https://receiver.example/mcp',reportAvailable:true}; }
function event(generation: string) { return {conversation_id:'native-conversation',generation_id:generation,input_tokens:10,output_tokens:2,cache_read_tokens:3,cache_write_tokens:4,prompt:'PRIVATE_PROMPT',text:'PRIVATE_RESPONSE'}; }
function deps(bindings: any[], extra: any={}) {
 const requests: any[]=[];
 return {config:{version:1,bindings},now:()=>NOW,requests,fetchImpl:async(url:URL,init:any={})=>{
  requests.push({url:String(url),...init});
  return init.method==='POST' ? Response.json({ok:true}) : Response.json({source:'local-session-logs',workspaceId:init.headers.Authorization==='Bearer other-fixture-token'?8:7});
 },...extra};
}
const posts=(d:any)=>d.requests.filter((x:any)=>x.method==='POST');
const opts=(runtime:string)=>({home,stateRoot:state,runtime});
function allFiles(root:string):string[] { return existsSync(root)?readdirSync(root,{withFileTypes:true}).flatMap(e=>e.isDirectory()?allFiles(path.join(root,e.name)):[path.join(root,e.name)]):[]; }
test('automatic Cursor groups distinct project turns, deduplicates repeated native turns and retries without replay',async()=>{
 const a=binding(path.join(home,'project-a')),b=binding(path.join(home,'project-b'));
 await hooks.queueUsage(a,event('one'),'afterAgentResponse',{now:NOW});
 await hooks.queueUsage(a,event('one'),'stop',{now:NOW});
 await hooks.queueUsage(b,event('one'),'stop',{now:NOW});
 await hooks.queueUsage(b,event('two'),'stop',{now:NOW});
 const d=deps([a,b]);const first=await history.backfill(opts('cursor'),d);
 expect(first.status).toBe('completed');expect(first.tokens).toBe(38);expect(first.sessions).toBe(1);expect(posts(d)).toHaveLength(1);
 const body=JSON.parse(posts(d)[0].body);expect(body.days).toEqual([{date:'2026-12-06',input:20,output:4,cacheRead:6,cacheWrite:8}]);
 for(const secret of ['PRIVATE_PROMPT','PRIVATE_RESPONSE','native-conversation','fixture-token',home]) expect(posts(d)[0].body).not.toContain(secret);
 const retry=deps([a,b]);expect((await history.backfill(opts('cursor'),retry)).tokens).toBe(38);expect(posts(retry)).toHaveLength(0);
});
test('Cursor CSV history and future native turns share one account stream in either registration order',async()=>{
 const b=binding();const csv=path.join(home,'usage.csv');
 writeFileSync(csv,'Date,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output,Total Tokens\n2026-11-04T00:00:00Z,0,10,0,0,10\n2026-12-06T00:00:00Z,4,10,3,2,19\n');
 for(const first of ['hooks','csv']) {
  rmSync(state,{recursive:true,force:true});
  await hooks.queueUsage(b,event('one'),'stop',{now:NOW});await hooks.queueUsage(b,event('two'),'stop',{now:NOW});
  if(first==='csv') await history.importCursor(csv,{...opts('cursor'),cwd:home},deps([b]));
  await history.backfill(opts('cursor'),deps([b]));
  if(first==='hooks') await history.importCursor(csv,{...opts('cursor'),cwd:home},deps([b]));
  const result=await history.backfill(opts('cursor'),deps([b]));
  expect(result.tokens).toBe(48);expect(result.sessions).toBe(1);expect(result.datedTokens).toBe(48);
 }
});
test('Cursor native queues stay pinned to each exact receiver and do not follow a changed workspace identity',async()=>{
 const a=binding(path.join(home,'a')),b=binding(path.join(home,'b'),'other-fixture-token');
 await hooks.queueUsage(a,event('a'),'stop',{now:NOW});await hooks.queueUsage(b,event('b'),'stop',{now:NOW});
 const d=deps([a,b]);expect((await history.backfill(opts('cursor'),d)).sessions).toBe(2);
 expect(posts(d)).toHaveLength(2);expect(new Set(posts(d).map((r:any)=>r.headers.Authorization)).size).toBe(2);
 await hooks.queueUsage(a,event('new'),'stop',{now:NOW});
 const wrong=deps([a,b],{workspaceIdentity:async()=>9});const r=await history.backfill(opts('cursor'),wrong);
 expect(r.skippedRouteChanged).toBeGreaterThan(0);expect(posts(wrong)).toHaveLength(0);
 const restored=deps([a,b]);expect((await history.backfill(opts('cursor'),restored)).tokens).toBe(57);
});
test('Hermes polling persists a numeric backlog before upload and retries after native source deletion',async()=>{
 const folder=path.join(home,'.hermes');mkdirSync(folder);const db=path.join(folder,'state.db');writeFileSync(db,'fixture-store');
 const remoteReader={spawnSync:()=>({status:0,stdout:JSON.stringify({version:1,rows:[{session:'a'.repeat(64),input:10,output:2,cacheRead:3,cacheWrite:4}]})})};
 const b=binding('*','fixture-token','hermes');const failed=deps([b],{remoteReader,fetchImpl:async(_u:any,i:any={})=>i.method==='POST'?Response.json({}, {status:503}):Response.json({source:'local-session-logs',workspaceId:7})});
 const r=await history.backfill(opts('hermes'),failed);expect(r.batchesFailed).toBe(1);expect(r.tokens).toBe(19);expect(r.datedTokens).toBe(0);
 expect(allFiles(path.join(state,'native'))).toHaveLength(1);rmSync(db);
 const retry=deps([b],{remoteReader});expect((await history.backfill(opts('hermes'),retry)).tokens).toBe(19);expect(posts(retry)).toHaveLength(1);expect(JSON.parse(posts(retry)[0].body).days).toEqual([]);
});
test('unbound remote stores never execute a native usage command',async()=>{
 const folder=path.join(home,'.openclaw');mkdirSync(folder);writeFileSync(path.join(folder,'openclaw.json'),'{}');let calls=0;
 const r=await history.backfill(opts('openclaw'),deps([],{remoteReader:{spawnSync:()=>{calls++;throw Error('must not call');}}}));
 expect(r).toMatchObject({files:0,skippedUnbound:0});expect(calls).toBe(0);
});
test('OpenClaw retains one opaque source identity after a crash between indexed counts and native cursor persistence',async()=>{
 const folder=path.join(home,'.openclaw');mkdirSync(folder);writeFileSync(path.join(folder,'openclaw.json'),'{}');
 const remoteReader={spawnSync:()=>({status:0,stdout:JSON.stringify({updatedAt:NOW,totals:{input:10,output:2,cacheRead:3,cacheWrite:4},daily:[{date:'2026-12-06',input:10,output:2,cacheRead:3,cacheWrite:4}],cacheStatus:{status:'fresh'}})})};
 const b=binding('*','fixture-token','openclaw');const first=deps([b],{remoteReader});
 const original=memory.internals.writePrivate;let interrupted=false;
 const write=spyOn(memory.internals,'writePrivate').mockImplementation((file:any,value:any,...rest:any[])=>{
  if(!interrupted && String(file).includes(path.join(state,'native')+path.sep)) {interrupted=true;throw Error('fixture interrupted numeric cursor write');}
  return original(file,value,...rest);
 });
 try {await expect(history.backfill(opts('openclaw'),first)).rejects.toThrow('fixture interrupted numeric cursor write');}
 finally {write.mockRestore();}
 expect(interrupted).toBe(true);expect(posts(first)).toHaveLength(0);
 expect(Object.keys(JSON.parse(readFileSync(path.join(state,'index.json'),'utf8')).streams)).toHaveLength(1);
 const retry=deps([b],{remoteReader});const result=await history.backfill(opts('openclaw'),retry);
 expect(result.status).toBe('completed');expect(result.tokens).toBe(19);expect(result.sessions).toBe(1);expect(posts(retry)).toHaveLength(1);
 expect(Object.keys(JSON.parse(readFileSync(path.join(state,'index.json'),'utf8')).streams)).toHaveLength(1);
 expect(JSON.parse(posts(retry)[0].body).days).toEqual([{date:'2026-12-06',input:10,output:2,cacheRead:3,cacheWrite:4}]);
});
test('registered custom Hermes homes both keep syncing through one collector without dating polling increments',async()=>{
 const registry=require('../shim/token-history-sources');
 for(const name of ['custom-one','custom-two']) { const dir=path.join(home,name);mkdirSync(dir);writeFileSync(path.join(dir,'state.db'),'fixture-store');registry.register('hermes',dir,{home}); }
 let growth=0;
 const remoteReader={spawnSync:(_program:string,args:string[])=>{
  const first=args.at(-2)!.includes('custom-one');
  return {status:0,stdout:JSON.stringify({version:1,rows:[{session:(first?'a':'b').repeat(64),input:first?10+growth:20,output:2,cacheRead:3,cacheWrite:4}]})};
 }};
 const b=binding('*','fixture-token','hermes');
 const initial=await history.backfill(opts('hermes'),deps([b],{remoteReader}));
 expect(initial).toMatchObject({status:'completed',files:2,sessions:2,tokens:48,datedTokens:0});
 growth=5;
 const changed=deps([b],{remoteReader,now:()=>NOW+86400000});
 expect(await history.backfill(opts('hermes'),changed)).toMatchObject({tokens:53,datedTokens:0});
 expect(posts(changed)).toHaveLength(1);expect(JSON.parse(posts(changed)[0].body).days).toEqual([]);
});

test('automatic OpenClaw forwards a live clock so each freshly refreshed native summary can be ingested',async()=>{
 const dir=path.join(home,'.openclaw');mkdirSync(dir);writeFileSync(path.join(dir,'openclaw.json'),'{}');
 let clock=NOW, input=10;
 const b=binding('*','fixture-token','openclaw');
 const remoteReader={spawnSync:()=>{clock+=2000;return {status:0,stdout:JSON.stringify({updatedAt:clock-1,totals:{input,output:2,cacheRead:3,cacheWrite:4},daily:[{date:'2026-12-06',input,output:2,cacheRead:3,cacheWrite:4}],cacheStatus:{status:'fresh'}})};}};
 expect(await history.backfill(opts('openclaw'),deps([b],{remoteReader,now:()=>clock}))).toMatchObject({status:'completed',tokens:19});
 input=20;
 expect(await history.backfill(opts('openclaw'),deps([b],{remoteReader,now:()=>clock}))).toMatchObject({status:'completed',tokens:29});
});

test('connected runtime filtering does not parse unbound legacy logs or borrow its connected peer receiver',async()=>{
 const old=path.join(home,'.claude/projects/old');mkdirSync(old,{recursive:true});writeFileSync(path.join(old,'session.jsonl'),'PRIVATE_UNBOUND_CONTENT');
 const dir=path.join(home,'.openclaw');mkdirSync(dir);writeFileSync(path.join(dir,'openclaw.json'),'{}');
 const parse=spyOn(require('../shim/token-history-readers'),'readSnapshot').mockImplementation(()=>{throw Error('Unbound legacy log must not be read');});
 try {
  const b=binding('*','fixture-token','openclaw'), remoteReader={spawnSync:()=>({status:0,stdout:JSON.stringify({updatedAt:NOW-1,totals:{input:10,output:2,cacheRead:3,cacheWrite:4},daily:[]})})};
  const d=deps([b],{remoteReader});expect(await history.backfill(opts('all'),d)).toMatchObject({status:'completed',files:1,tokens:19,skippedUnbound:0});
  expect(parse).not.toHaveBeenCalled();expect(posts(d)).toHaveLength(1);expect(JSON.parse(posts(d)[0].body).harness).toBe('openclaw');
 }finally{parse.mockRestore();}
});
test('project-only explicit connections retain native log discovery and exact project routing',async()=>{
 const project=path.join(home,'project');mkdirSync(project);const dir=path.join(home,'.claude/projects/fixture');mkdirSync(dir,{recursive:true});
 writeFileSync(path.join(dir,'session.jsonl'),JSON.stringify({type:'assistant',sessionId:'native-project-session',cwd:project,timestamp:'2026-12-05T10:00:00Z',message:{id:'provider-message',usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:3,cache_creation_input_tokens:4}}})+'\n');
 const b=binding(project,'fixture-token','claude');const d=deps([b]);
 expect(await history.backfill(opts('claude'),d)).toMatchObject({status:'completed',files:1,tokens:19});expect(posts(d)).toHaveLength(1);
 expect(JSON.parse(posts(d)[0].body).harness).toBe('claude-code');
});

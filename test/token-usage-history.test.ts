import { describe,expect,test } from "bun:test";
import type postgres from "postgres";
import { normalizeToken,DEFAULT_POLICIES } from "../gateway/src/policies";
import { runWithContext } from "../gateway/src/context";
import { BillingError } from "../gateway/src/billing";
import { parseTokenHistory,recordTokenHistory,handleTokenHistoryRequest,TOKEN_HISTORY_BODY_LIMIT,TOKEN_HISTORY_NEW_SESSIONS_PER_HOUR } from "../gateway/src/token-usage-history";
import { publicTokens } from "../gateway/src/showcase-view";

const now=new Date("2026-12-06T08:00:00Z");
const counts={input:100,output:20,cacheRead:3000,cacheWrite:40};
const day={date:"2025-02-03",...counts};
const report={harness:"codex",session:"a".repeat(64),totals:counts,days:[day]};
const actor=normalizeToken({name:"fixture-agent",orgId:7,kind:"token",role:"agent"});
const org={id:7,name:"Fixture",slug:"fixture",kind:"team" as const,brainDb:"brain_org_7",dataDb:"brain_org_7",homeDir:"org-7",policies:DEFAULT_POLICIES,createdAt:now.toISOString(),provisioningStatus:"ready" as const,provisioningError:null};
function database(options:{known?:boolean;recent?:number;datedInput?:number;previous?:Record<string,number>}={}) {
  const calls:{query:string;values:any[]}[]=[]; let known=options.known===true;
  const db:any=(strings:TemplateStringsArray,...values:any[])=>{
    const query=strings.join("?");calls.push({query,values});
    if(query.includes("FOR UPDATE")) return Promise.resolve(known?[{harness:"codex",input:0,output:0,cache_read:0,cache_write:0,...options.previous}]:[]);
    if(query.includes("SELECT count(*)::int AS count")) return Promise.resolve([{count:options.recent??0}]);
    if(query.includes("INSERT INTO token_usage_sessions")) known=true;
    if(query.includes("coalesce(sum(input),0)::text")) return Promise.resolve([{input:String(options.datedInput??0),output:"0",cache_read:"0",cache_write:"0"}]);
    return Promise.resolve([]);
  };
  db.begin=async(work:Function)=>work(db);
  return {db:db as postgres.Sql,calls};
}
function deps(db=database().db) {
  return {db,now:()=>now,authenticate:async()=>actor,resolveOrg:async()=>org,withOrg:(_org:any,_actor:any,work:Function)=>work(),entitlement:async()=>{}} as any;
}
const request=(body=JSON.stringify(report))=>new Request("https://engram.example/api/usage/history",{method:"POST",body});

describe("original-date token history",()=>{
  test("accepts known harnesses, v1 hashes, actual UTC dates and honest undated lifetime totals",()=>{
    expect(parseTokenHistory(report,now)).toEqual(report);
    for(const harness of ["claude-code","cursor","gemini-cli","antigravity","opencode","hermes"]) expect(parseTokenHistory({...report,harness},now).harness).toBe(harness);
    expect(parseTokenHistory({...report,days:[]},now).days).toEqual([]);
    expect(parseTokenHistory({...report,days:[{...day,date:"2024-02-29"}]},now).days[0].date).toBe("2024-02-29");
    const invalid=[null,[],{}, {...report,agent:"spoof"},{...report,model:"private-model"},{...report,harness:"private-agent"},{...report,harness:"other"},{...report,session:"A".repeat(64)},
      {...report,totals:{...counts,extra:1}}, {...report,totals:{...counts,input:-1}}, {...report,totals:{...counts,output:1.5}}, {...report,totals:{...counts,input:1e12+1}},
      {...report,days:Array(129).fill(day)}, {...report,days:[day,day]}, {...report,days:[{...day,input:101}]}, {...report,days:[{...day,path:"/private/path"}]},
      ...["2026-02-29","2026-02-30","2026-12-07","2026-12-06T08:00:00Z"].map(date=>({...report,days:[{...day,date}]}))];
    for(const value of invalid) expect(()=>parseTokenHistory(value,now)).toThrow("invalid_usage_history");
  });
  test("preserves v1 lifetime identity without creating receipt/hourly/window growth",async()=>{
    const store=database();await recordTokenHistory(actor,parseTokenHistory(report,now),{db:store.db,now});
    const write=store.calls.find(call=>call.query.includes("INSERT INTO token_usage_history_daily"))!;
    expect(write.values.slice(0,5)).toEqual([7,"fixture-agent","codex","a".repeat(64),"2025-02-03"]);
    expect(store.calls.some(call=>/INSERT INTO token_usage_(hourly|receipts|windows)/.test(call.query))).toBe(false);
    expect(store.calls.find(call=>call.query.includes("UPDATE token_usage_sessions"))!.query).toContain("GREATEST(input");
    expect(store.calls[0].query).toContain("pg_advisory_xact_lock");
    await expect(runWithContext({org:{...org,id:8},token:{...actor,orgId:8}},()=>recordTokenHistory(actor,parseTokenHistory(report,now),{db:store.db,now}))).rejects.toThrow("Organization mismatch");
    await expect(recordTokenHistory(actor,parseTokenHistory(report,now),{db:database({datedInput:101}).db,now})).rejects.toThrow("invalid_usage_history");
  });
  test("bounds new sessions while preserving retries and validates authority before touching request data",async()=>{
    const full=database({recent:TOKEN_HISTORY_NEW_SESSIONS_PER_HOUR});
    await expect(recordTokenHistory(actor,parseTokenHistory(report,now),{db:full.db,now})).rejects.toMatchObject({code:"rate_limited",status:429});
    expect(full.calls.some(call=>call.query.includes("INSERT"))).toBe(false);
    await recordTokenHistory(actor,parseTokenHistory(report,now),{db:database({known:true,recent:TOKEN_HISTORY_NEW_SESSIONS_PER_HOUR}).db,now});
    let reads=0;const noRead=()=>{const req=request();Object.defineProperty(req,"body",{get(){reads++;throw Error("must not read");}});return req;};
    expect((await handleTokenHistoryRequest(noRead(),{...deps(),authenticate:async()=>null})).status).toBe(401);
    expect((await handleTokenHistoryRequest(noRead(),{...deps(),authenticate:async()=>({...actor,canWrite:false})})).status).toBe(403);
    expect((await handleTokenHistoryRequest(noRead(),{...deps(),entitlement:async()=>{throw new BillingError("expired",402);}})).status).toBe(403);
    expect(reads).toBe(0);
  });
  test("bounds positive lifetime growth while allowing old large floors and date-only batches",async()=>{
    const large={input:50_000_000_000,output:1,cacheRead:0,cacheWrite:0};
    const rejected=database();
    await expect(recordTokenHistory(actor,parseTokenHistory({...report,totals:large,days:[]},now),{db:rejected.db,now})).rejects.toThrow("invalid_usage_history");
    expect(rejected.calls.some(call=>/UPDATE token_usage_sessions|INSERT INTO token_usage_history_daily/.test(call.query))).toBe(false);
    const oldFloor=database({known:true,previous:{input:1_000_000_000_000}});
    await recordTokenHistory(actor,parseTokenHistory({...report,totals:{input:1_000_000_000_000,output:0,cacheRead:0,cacheWrite:0},days:[]},now),{db:oldFloor.db,now});
    const floor=35_000_000_000, below={input:floor+50_000_000_000,output:0,cacheRead:0,cacheWrite:0};
    await recordTokenHistory(actor,parseTokenHistory({...report,totals:below,days:[]},now),{db:database({known:true,previous:{input:floor}}).db,now});
    await recordTokenHistory(actor,parseTokenHistory({...report,totals:{input:floor,output:0,cacheRead:0,cacheWrite:0},days:[{date:"2025-02-03",input:floor,output:0,cacheRead:0,cacheWrite:0}]},now),{db:database({known:true,previous:{input:floor},datedInput:floor}).db,now});
  });
  test("GET verifies only receiving workspace; POST remains bounded and errors stay private",async()=>{
    const store=database();let entitlement=0;
    const verified=await handleTokenHistoryRequest(new Request("https://engram.example/api/usage/history"),{...deps(store.db),authenticate:async()=>({...actor,canWrite:false}),entitlement:async()=>{entitlement++;}});
    expect(await verified.json()).toEqual({workspaceId:7,source:"local-session-logs"});expect(store.calls).toHaveLength(0);expect(entitlement).toBe(0);
    expect(verified.headers.get("cache-control")).toBe("no-store");
    const saved=await handleTokenHistoryRequest(request(),deps());expect(saved.status).toBe(200);expect(await saved.json()).toEqual({ok:true});
    expect((await handleTokenHistoryRequest(request(" ".repeat(TOKEN_HISTORY_BODY_LIMIT+1)),deps())).status).toBe(400);
    expect((await handleTokenHistoryRequest(new Request("https://engram.example/api/usage/history",{method:"PUT"}),deps())).status).toBe(405);
    const limited=await handleTokenHistoryRequest(request(),deps(database({recent:TOKEN_HISTORY_NEW_SESSIONS_PER_HOUR}).db));expect(limited.status).toBe(429);expect(limited.headers.get("retry-after")).toBe("60");
    const failed=await handleTokenHistoryRequest(request(),deps({begin:async()=>{throw Error("PRIVATE infrastructure");}} as any));expect(failed.status).toBe(503);expect(await failed.text()).not.toContain("PRIVATE");
  });
  test("separates original usage dates from unchanged receipt windows and preserves undated legacy floors",()=>{
    const projected=publicTokens(true,{input:100,output:20,cache_read:35000000000,cache_write:0,today:17,last_two_hours:17,
      history_available:true,history_dated_tokens:25000000100,history_today:5000000020,history_first_day:"2025-02-03",history_last_day:"2026-12-06",history_updated_at:now.toISOString(),
      history_daily:[{date:"2026-12-06",count:5000000020}]},new Date("2026-12-06T00:00:00Z"));
    expect(projected.total).toBe(35000000120);expect(projected.today).toBe(17);expect(projected.lastTwoHours).toBe(17);
    expect(projected.history).toMatchObject({available:true,datedTokens:25000000100,undatedTokens:10000000020,today:5000000020,firstDay:"2025-02-03",lastDay:"2026-12-06"});
    expect(projected.history.daily).toHaveLength(84);expect(projected.history.daily.at(-1)).toEqual({date:"2026-12-06",count:5000000020});
    expect(publicTokens(false,null,now).history).toMatchObject({available:false,datedTokens:0,undatedTokens:0,daily:[]});
    expect(publicTokens(true,{input:55},now).history).toMatchObject({available:false,datedTokens:0,undatedTokens:55,daily:[]});
  });
});

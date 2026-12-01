import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createProxy} from './deploy/cloud-functions/[[path]].js';
const keys=[1,2,3].map(n=>({id:'k'+n,key:'fake'+n,group:'g'+n,enabled:true}));
const req=()=>({request:new Request('https://proxy/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json'},body:JSON.stringify({model:'example',messages:[]})})});
function memoryStore(){const data=new Map();return {data,async get(key,options){assert.equal(options.consistency,'strong');return data.get(key)??null;},async setJSON(key,value){data.set(key,structuredClone(value));}};}
function setup(fetcher,extra={}){return createProxy({keys,token:'test',fetcher,random:()=>0,log:()=>{},quotaStore:memoryStore(),...extra});}
test('round robin preserves body and replaces auth',async()=>{const seen=[];const p=setup(async(u,o)=>{seen.push(o.headers.get('authorization'));assert.equal(JSON.parse(new TextDecoder().decode(o.body)).model,'example');return new Response('ok');});for(let i=0;i<3;i++)assert.equal((await p(req())).status,200);assert.deepEqual(seen,['Bearer fake1','Bearer fake2','Bearer fake3']);});
test('quota isolates group and fails over with redacted log',async()=>{const logs=[];let calls=0;const p=setup(async()=>++calls===1?Response.json({error:{type:'insufficient_quota',code:'credit_balance_exhausted',message:'fake1'}},{status:429}):new Response('ok'),{log:x=>logs.push(x)});assert.equal((await p(req())).status,200);assert.equal(calls,2);assert.equal(logs[0].event,'quota_exhausted');assert.ok(!JSON.stringify(logs).includes('fake1'));});
test('rate limit honors Retry-After without replay',async()=>{let calls=0;const p=setup(async()=>{calls++;return Response.json({error:{code:'rate_limit_exceeded'}},{status:429,headers:{'retry-after':'80'}});});const r=await p(req());assert.equal(r.status,429);assert.equal(r.headers.get('retry-after'),'80');assert.equal(calls,1);});
test('same group cooldown and local pacing',async()=>{const p=setup(async()=>new Response('ok'),{keys:keys.map(k=>({...k,group:'same'}))});assert.equal((await p(req())).status,200);assert.equal((await p(req())).status,429);});
test('invalid credentials fail over; exhausted pool reports 503',async()=>{const p=setup(async()=>Response.json({error:{code:'invalid_api_key'}},{status:401}));assert.equal((await p(req())).status,503);});
test('network failure never replays',async()=>{let n=0;const p=setup(async()=>{n++;throw Error('secret');});assert.equal((await p(req())).status,502);assert.equal(n,1);});
test('authentication and unconfigured placeholders fail closed',async()=>{assert.equal((await createProxy({token:'REPLACE_ME'})(req())).status,503);const p=setup(()=>{throw Error('should not call');});const r=req();r.request.headers.set('authorization','Bearer wrong');assert.equal((await p(r)).status,401);});
test('SSE stream forwarded immediately',async()=>{const p=setup(async()=>new Response('data: hello\n\n',{headers:{'content-type':'text/event-stream'}}));const r=await p(req());assert.equal(await r.text(),'data: hello\n\n');assert.equal(r.headers.get('content-type'),'text/event-stream');});

const exhausted=()=>Response.json({error:{code:'insufficient_quota'}},{status:429});
test('exhausted group is shared by warm and newly created instances',async()=>{
  const store=memoryStore();let time=Date.parse('2026-11-17T04:00:00Z');const seen=[];
  const warm=setup(async(u,o)=>{seen.push(o.headers.get('authorization'));return new Response('ok');},{quotaStore:store,now:()=>time});
  await warm(req()); // A previous healthy read must not become a negative cache.
  time+=2000;
  const p=setup(async(u,o)=>o.headers.get('authorization')==='Bearer fake1'?exhausted():new Response('ok'),{quotaStore:store,now:()=>time});
  assert.equal((await p(req())).status,200);
  const fresh=setup(async(u,o)=>{seen.push(o.headers.get('authorization'));return new Response('ok');},{quotaStore:store,now:()=>time});
  await fresh(req());await warm(req());
  assert.deepEqual(seen,['Bearer fake1','Bearer fake2','Bearer fake2']);
  assert.equal(store.data.size,1);
  assert.ok(!JSON.stringify([...store.data]).includes('fake1'));
});
test('Beijing midnight restores key in both warm and fresh instances',async()=>{
  let time=Date.parse('2026-11-17T15:59:58Z');const store=memoryStore();const seen=[];let first=true;
  const fetcher=async(u,o)=>{seen.push(o.headers.get('authorization'));if(first){first=false;return exhausted();}return new Response('ok');};
  const p=setup(fetcher,{keys:[keys[0]],quotaStore:store,now:()=>time});
  assert.equal((await p(req())).status,503);assert.equal((await p(req())).status,503);
  assert.equal([...store.data.values()][0].expires_at,'2026-11-17T16:00:00.000Z');
  time=Date.parse('2026-11-17T16:00:00Z');
  assert.equal((await p(req())).status,200);
  const fresh=setup(fetcher,{keys:[keys[0]],quotaStore:store,now:()=>time});
  assert.equal((await fresh(req())).status,200);assert.equal(seen.length,3);
});
test('all keys in the exhausted account group are skipped globally',async()=>{
  const store=memoryStore();const grouped=[keys[0],{...keys[1],group:keys[0].group},keys[2]];
  const p=setup(async()=>exhausted(),{keys:[keys[0]],quotaStore:store});await p(req());
  const seen=[];const other=setup(async(u,o)=>{seen.push(o.headers.get('authorization'));return new Response('ok');},{keys:grouped,quotaStore:store});
  assert.equal((await other(req())).status,200);assert.deepEqual(seen,['Bearer fake3']);
});
test('storage read failure fails closed before contacting upstream',async()=>{
  let calls=0;const logs=[];
  const p=setup(async()=>{calls++;return new Response('ok');},{quotaStore:{get:async()=>{throw Error('secret');}},log:x=>logs.push(x)});
  assert.equal((await p(req())).status,503);assert.equal(calls,0);assert.equal(logs[0].operation,'read');assert.ok(!JSON.stringify(logs).includes('secret'));
});
test('storage write failure is reported and does not claim global success',async()=>{
  let calls=0;const logs=[];
  const p=setup(async()=>{calls++;return exhausted();},{quotaStore:{get:async()=>null,setJSON:async()=>{throw Error('secret');}},log:x=>logs.push(x)});
  assert.equal((await p(req())).status,503);assert.equal(calls,1);
  assert.ok(logs.some(x=>x.event==='quota_exhausted'));assert.ok(logs.some(x=>x.operation==='write'));
  assert.ok(!logs.some(x=>x.event==='quota_globally_disabled'));
});
test('temporary rate limiting does not persist a daily disable record',async()=>{
  const store=memoryStore();const p=setup(async()=>Response.json({error:{code:'rate_limit_exceeded'}},{status:429}),{quotaStore:store});
  assert.equal((await p(req())).status,429);assert.equal(store.data.size,0);
});
test('read crossing Beijing midnight is retried for the new day',async()=>{
  let time=Date.parse('2026-11-17T15:59:59Z');const paths=[];let calls=0;
  const store={async get(path){paths.push(path);if(paths.length===1){time+=1000;return null;}return {day:'2026-11-18'};}};
  const p=setup(async()=>{calls++;return new Response('ok');},{keys:[keys[0]],quotaStore:store,now:()=>time});
  assert.equal((await p(req())).status,503);assert.equal(calls,0);
  assert.deepEqual(paths,['exhausted/2026-11-17/g1.json','exhausted/2026-11-18/g1.json']);
});

const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const quotaEvent = {type:'error',error:{type:'insufficient_quota',code:'credit_balance_exhausted',message:'You have no credits remaining.'}};
function sse(text, split=false) {
 const bytes=new TextEncoder().encode(text);
 return new Response(new ReadableStream({start(c){if(split)for(const byte of bytes)c.enqueue(new Uint8Array([byte]));else c.enqueue(bytes);c.close();}}),{headers:{'content-type':'text/event-stream'}});
}
test('HTTP 200 Responses SSE credit exhaustion fails over before exposing lifecycle ids',async()=>{
 const logs=[],seen=[],store=memoryStore();
 const bad=frame({type:'response.created',response:{id:'failed-response-id'}})+frame({type:'response.in_progress'})+frame(quotaEvent)+frame({type:'response.failed',response:{error:quotaEvent.error}});
 const good=frame({type:'response.created',response:{id:'good-response-id'}})+frame({type:'response.output_text.delta',delta:'OK'})+frame({type:'response.completed'});
 const p=setup(async(u,o)=>{seen.push(o.headers.get('authorization'));return seen.length===1?sse(bad,true):sse(good);},{quotaStore:store,log:x=>logs.push(x)});
 const r=await p(req());assert.equal(r.status,200);assert.equal(await r.text(),good);
 assert.deepEqual(seen,['Bearer fake1','Bearer fake2']);assert.equal(store.data.size,1);
 assert.ok(logs.some(x=>x.event==='quota_failover_retry'&&x.source==='sse_before_output'));
 assert.ok(!JSON.stringify(logs).includes('You have no credits'));
 const freshSeen=[];const fresh=setup(async(u,o)=>{freshSeen.push(o.headers.get('authorization'));return new Response('ok');},{quotaStore:store});
 await fresh(req());assert.deepEqual(freshSeen,['Bearer fake2']);
});
test('response.failed with nested quota error also retries',async()=>{
 let calls=0;const p=setup(async()=>++calls===1?sse(frame({type:'response.failed',response:{error:quotaEvent.error}})):new Response('ok'));
 assert.equal(await (await p(req())).text(),'ok');assert.equal(calls,2);
});
test('quota after tool or text output persists disable but never replays or changes bytes',async()=>{
 for(const output of [{type:'response.output_text.delta',delta:'已有内容'},{type:'response.output_item.added',item:{type:'function_call',name:'tool'}}]){
  const store=memoryStore(),logs=[];let calls=0;
  const text=frame({type:'response.created'})+frame(output)+frame(quotaEvent)+frame({type:'response.failed',response:{error:quotaEvent.error}});
  const p=setup(async()=>{calls++;return sse(text,true);},{quotaStore:store,log:x=>logs.push(x)});
  assert.equal(await (await p(req())).text(),text);assert.equal(calls,1);assert.equal(store.data.size,1);
  assert.equal(logs.filter(x=>x.event==='quota_globally_disabled').length,1);
  assert.ok(logs.some(x=>x.event==='quota_retry_skipped'));
 }
});
test('SSE rate limit does not disable account or retry',async()=>{
 const store=memoryStore();let calls=0;const text=frame({type:'error',code:'rate_limit_exceeded',message:'slow down'});
 const p=setup(async()=>{calls++;return sse(text);},{quotaStore:store});
 assert.equal(await (await p(req())).text(),text);assert.equal(calls,1);assert.equal(store.data.size,0);
});
test('all three keys exhausted in SSE returns pool_exhausted instead of last raw error',async()=>{
 let calls=0;const store=memoryStore();const p=setup(async()=>{calls++;return sse(frame(quotaEvent));},{quotaStore:store});
 const r=await p(req());assert.equal(r.status,503);assert.equal((await r.json()).error.code,'pool_exhausted');assert.equal(calls,3);assert.equal(store.data.size,3);
});
test('SSE global write failure returns explicit storage error and does not replay',async()=>{
 let calls=0;const p=setup(async()=>{calls++;return sse(frame(quotaEvent));},{quotaStore:{get:async()=>null,setJSON:async()=>{throw Error('unavailable');}}});
 const r=await p(req());assert.equal(r.status,503);assert.equal((await r.json()).error.code,'quota_state_unavailable');assert.equal(calls,1);
});
test('initial stream transport failure is not retried',async()=>{
 let calls=0;const p=setup(async()=>{calls++;return new Response(new ReadableStream({start(c){c.error(Error('socket closed'));}}),{headers:{'content-type':'text/event-stream'}});});
 const r=await p(req());assert.equal(r.status,502);assert.equal(calls,1);
});

test('four-key pool reaches the fourth key after three quota failures over HTTP and SSE',async()=>{
 for(const fail of [exhausted,()=>sse(frame(quotaEvent))]){
  const pool=[...keys,{id:'k4',key:'fake4',group:'g4',enabled:true}];
  const seen=[],store=memoryStore();
  const p=setup(async(u,o)=>{
   const auth=o.headers.get('authorization');seen.push(auth);
   return auth==='Bearer fake4'?new Response('fourth key OK'):fail();
  },{keys:pool,quotaStore:store});
  const r=await p(req());
  assert.equal(r.status,200);assert.equal(await r.text(),'fourth key OK');
  assert.deepEqual(seen,['Bearer fake1','Bearer fake2','Bearer fake3','Bearer fake4']);
  assert.equal(store.data.size,3);
 }
});

test('unfilled fourth-key placeholder is skipped and exhausted pool terminates',async()=>{
 const seen=[];
 const p=setup(async(u,o)=>{seen.push(o.headers.get('authorization'));return exhausted();},{
  keys:[...keys,{id:'k4',key:'sk-REPLACE_ME_KEY_4',group:'g4',enabled:true}],
 });
 const r=await p(req());
 assert.equal(r.status,503);assert.equal((await r.json()).error.code,'pool_exhausted');
 assert.deepEqual(seen,['Bearer fake1','Bearer fake2','Bearer fake3']);
});

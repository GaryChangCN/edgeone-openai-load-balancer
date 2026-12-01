import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectQuotaStream,createEventParser} from './stream-quota.mjs';
const enc=new TextEncoder();
const isQuota=e=>e?.code==='credit_balance_exhausted';
test('SSE parser handles CRLF and multiline JSON split across byte boundaries',()=>{
 const parser=createEventParser(),events=[];
 const text=': ping\r\n\r\nevent: error\r\ndata: {"type":"error",\r\ndata: "message":"你好","code":"credit_balance_exhausted"}\r\n\r\n';
 for(const b of enc.encode(text))events.push(...parser(new Uint8Array([b])));
 assert.deepEqual(events,[{type:'error',message:'你好',code:'credit_balance_exhausted'}]);
});
test('normal output is delivered before the upstream completes',async()=>{
 let controller,cancelled=false;
 const r=new Response(new ReadableStream({start(c){controller=c;c.enqueue(enc.encode('data: {"type":"response.output_text.delta","delta":"OK"}\n\n'));},cancel(){cancelled=true;}}));
 const result=await inspectQuotaStream(r,{isQuota,onLateQuota:async()=>{}});
 const reader=result.response.body.getReader();assert.match(new TextDecoder().decode((await reader.read()).value),/OK/);await reader.cancel();assert.equal(cancelled,true);
});
test('prelude timeout forwards metadata and treats later quota error as non-replayable',async()=>{
 let controller;const late=[];
 const r=new Response(new ReadableStream({start(c){controller=c;c.enqueue(enc.encode('data: {"type":"response.created"}\n\n'));}}));
 const result=await inspectQuotaStream(r,{isQuota,onLateQuota:async e=>late.push(e),preludeTimeoutMs:10});
 assert.ok(result.response);const reader=result.response.body.getReader();await reader.read();
 controller.enqueue(enc.encode('data: {"type":"error","code":"credit_balance_exhausted"}\n\n'));controller.close();
 while(!(await reader.read()).done){}assert.equal(late.length,1);
});
test('oversized prelude is flushed and a later quota is observed without replay',async()=>{
 const late=[];let controller;
 const text=': '+ 'x'.repeat(100)+'\n\n';
 const r=new Response(new ReadableStream({start(c){controller=c;c.enqueue(enc.encode(text));}}));
 const result=await inspectQuotaStream(r,{isQuota,onLateQuota:async e=>late.push(e),maxPreludeBytes:20});
 controller.enqueue(enc.encode('data: {"type":"error","code":"credit_balance_exhausted"}\n\n'));controller.close();await result.response.text();assert.equal(late.length,1);
});

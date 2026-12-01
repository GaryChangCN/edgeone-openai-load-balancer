import { inspectQuotaStream } from '../../stream-quota.mjs';
import { readConfig } from '../../config.mjs';
const { keys: API_KEYS, token: PROXY_TOKEN } = readConfig({
  OPENAI_API_KEYS_JSON: process.env.OPENAI_API_KEYS_JSON,
  PROXY_TOKEN: process.env.PROXY_TOKEN,
});
const REVISION = process.env.PROXY_REVISION || 'local';
const CORS = { 'X-Proxy-Revision': REVISION, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Proxy-Key-Id', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Expose-Headers': 'Retry-After, X-Request-Id', 'Cache-Control': 'no-store' };
const QUOTA = new Set(['insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_usage_limit_exceeded']);
const json = (status, code, message, headers={}) => new Response(JSON.stringify({error:{type:'proxy_error',code,message}}), {status,headers:{...CORS,'Content-Type':'application/json',...headers}});
// Shared quota state uses strong reads; never cache a missing record locally.
let sharedQuotaStore;
async function defaultQuotaStore() {
  if (!sharedQuotaStore) {
    const { getStore } = await import('@edgeone/pages-blob');
    sharedQuotaStore = getStore({ name: 'openai-quota-state', consistency: 'strong' });
  }
  return sharedQuotaStore;
}
const DAY_MS = 86400000;
const BEIJING_OFFSET_MS = 8 * 3600000;
export const quotaDay = ms => new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
const quotaExpiry = ms => (Math.floor((ms + BEIJING_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - BEIJING_OFFSET_MS;
const quotaPath = (group, day) => `exhausted/${day}/${encodeURIComponent(group)}.json`;
async function storageDeadline(operation) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('quota_storage_timeout')), 5000); }),
    ]);
  } finally { clearTimeout(timer); }
}

export function createProxy({keys=API_KEYS,token=PROXY_TOKEN,fetcher=fetch,now=Date.now,log=x=>console.log(JSON.stringify(x)),random=Math.random,quotaStore=defaultQuotaStore}={}) {
  const state = new Map(); let cursor = Math.floor(random()*Math.max(1,keys.length));
  const get = g => { if(!state.has(g)) state.set(g,{until:0,disabled:false,failures:0,next:0}); return state.get(g); };
  const emit = (event,k,extra={}) => log({time:new Date(now()).toISOString(),event,key_id:k?.id,...extra});
  const storageError = (k, operation) => {
    emit('quota_state_unavailable', k, { operation });
    return json(503, 'quota_state_unavailable', 'Shared quota state unavailable; retry later', {'Retry-After':'5'});
  };
  const storeCall = op => storageDeadline(async () => op(await (typeof quotaStore === 'function' ? quotaStore() : quotaStore)));
  const isQuota = e => !!e && (QUOTA.has(e.code) || e.type==='insufficient_quota');
  async function disableQuota(k,e,rid,status,source) {
    const detected=now(),day=quotaDay(detected),expiresAt=quotaExpiry(detected);
    get(k.group).quotaDay=day;
    const code=QUOTA.has(e.code)?e.code:'insufficient_quota';
    emit('quota_exhausted',k,{status,code,source,upstream_request_id:rid,disabled_until:new Date(expiresAt).toISOString()});
    try {
      await storeCall(store=>store.setJSON(quotaPath(k.group,day),{
        day,group:k.group,key_id:k.id,reason:code,
        detected_at:new Date(detected).toISOString(),expires_at:new Date(expiresAt).toISOString(),
      }));
    } catch { emit('quota_state_unavailable',k,{operation:'write'}); return false; }
    emit('quota_globally_disabled',k,{day,source,disabled_until:new Date(expiresAt).toISOString()});
    return true;
  }
  function delay(headers, failures) {
    const value=headers.get('retry-after');
    let ms=value ? (/^\d+(\.\d+)?$/.test(value) ? Number(value)*1000 : Date.parse(value)-now()) : 0;
    for(const name of ['requests','tokens','project-tokens']) {
      const s=headers.get('x-ratelimit-reset-'+name)||'';
      const parts=[...s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
      if(parts.length && parts.map(p=>p[0]).join('')===s) ms=Math.max(ms,parts.reduce((v,p)=>v+Number(p[1])*({ms:1,s:1000,m:60000,h:3600000}[p[2]]),0));
    }
    return Math.max(Number.isFinite(ms)?ms:0,Math.min(60000,1000*2**Math.min(failures,6))*(1+random()*.25));
  }
  return async ({request}) => {
    const url=new URL(request.url);
    if(url.pathname==='/health') return new Response(JSON.stringify({status:'ok',configured:!!token && keys.some(k=>k.enabled&&!k.key.includes('REPLACE'))}),{headers:{...CORS,'Content-Type':'application/json'}});
    if(request.method==='OPTIONS') return new Response(null,{status:204,headers:CORS});
    if(!token || token.includes('REPLACE')) return json(503,'proxy_not_configured','Configure server-side proxy token and API_KEYS first');
    if(request.headers.get('authorization')!==`Bearer ${token}`) return json(401,'invalid_proxy_token','Invalid proxy token');
    // Stateful resources need project affinity; deliberately expose stateless inference only.
    const allowed = request.method==='GET' && url.pathname==='/v1/models' || request.method==='POST' && ['/v1/chat/completions','/v1/responses','/v1/embeddings','/v1/moderations','/v1/audio/speech'].includes(url.pathname);
    if(!allowed) return json(404,'unsupported_endpoint','This pool supports stateless inference endpoints only');
    if(request.headers.get('upgrade')) return json(400,'unsupported_transport','Use HTTP/SSE');
    let body;
    if(request.method==='POST') {
      body=new Uint8Array(await request.arrayBuffer());
      if(body.byteLength>6*1024*1024) return json(413,'body_too_large','Maximum body size is 6 MB');
      try { const b=JSON.parse(new TextDecoder().decode(body)); if(b.previous_response_id || b.conversation || b.background || b.store===true) return json(400,'stateful_request','Use full conversation input and store:false for pooled requests'); if(url.pathname==='/v1/responses'){b.store=false;body=new TextEncoder().encode(JSON.stringify(b));} } catch {return json(400,'invalid_json','Expected JSON');}
    }
    const usable=keys.filter(k=>k.enabled && !k.key.includes('REPLACE'));
    if(!usable.length) return json(503,'no_keys_configured','Fill API_KEYS and redeploy');
    const tried=new Set();
    for(let attempt=0;attempt<usable.length;attempt++) {
      let k;
      for(let n=0;n<usable.length;n++) {
        const candidate=usable[(cursor+n)%usable.length],s=get(candidate.group);
        if(tried.has(candidate.id)||s.quotaDay===quotaDay(now())||s.until>now()||s.next>now()||get(candidate.id+'-key').disabled) continue;
        // Repeat if midnight passes during the read. Date-scoped objects cannot
        // let a slow write from yesterday overwrite today's exhausted state.
        let day, blocked;
        try {
          do {
            day=quotaDay(now());
            blocked=await storeCall(store=>store.get(quotaPath(candidate.group,day),{type:'json',consistency:'strong'}));
          } while(day!==quotaDay(now()));
        } catch { return storageError(candidate,'read'); }
        if(blocked!==null) {s.quotaDay=day;continue;}
        // Another request in this instance may have updated state while awaiting.
        if(s.quotaDay===day||s.until>now()||s.next>now()||get(candidate.id+'-key').disabled) continue;
        k=candidate;cursor=(cursor+n+1)%usable.length;break;
      }
      if(!k) break;
      tried.add(k.id);const s=get(k.group); s.next=now()+1000; // at most one dispatch/sec/group/instance
      const h=new Headers({'Authorization':`Bearer ${k.key}`,'Accept-Encoding':'identity'});
      for(const name of ['content-type','accept']) if(request.headers.has(name)) h.set(name,request.headers.get(name));
      let r;
      try {r=await fetcher('https://api.openai.com'+url.pathname+url.search,{method:request.method,headers:h,body,redirect:'manual',signal:AbortSignal.timeout(110000)});} catch {emit('upstream_transport_error',k);return json(502,'upstream_transport_error','Upstream connection failed; request was not replayed');}
      const rid=r.headers.get('x-request-id');
      if(r.status===429||r.status===401||r.status===503) {
        let e={};try{e=(await r.json()).error||{};}catch{}
        if(isQuota(e)) {
          if(!await disableQuota(k,e,rid,r.status,'http_error')) return json(503,'quota_state_unavailable','Shared quota state unavailable; retry later',{'Retry-After':'5'});
          emit('quota_failover_retry',k,{attempt:attempt+1,source:'http_error'});
          continue;
        }
        if(r.status===401) {get(k.id+'-key').disabled=true;emit('key_disabled',k,{status:401,upstream_request_id:rid});continue;}
        s.failures++;const wait=delay(r.headers,s.failures);s.until=now()+wait;
        emit('rate_or_overload_cooldown',k,{status:r.status,retry_after_ms:wait,upstream_request_id:rid});
        // Do not amplify throttling by retrying the same request across accounts.
        return json(r.status,'upstream_temporarily_unavailable','Upstream throttled or overloaded; retry after cooldown',{'Retry-After':String(Math.ceil(wait/1000))});
      }
      if(r.ok && (r.headers.get('content-type')||'').toLowerCase().includes('text/event-stream')) {
        let inspected;
        try {
          inspected=await inspectQuotaStream(r,{
            isQuota,
            onLateQuota:async e=>{
              await disableQuota(k,e,rid,r.status,'sse_after_output');
              emit('quota_retry_skipped',k,{reason:'stream_already_committed',upstream_request_id:rid});
            },
          });
        } catch {
          emit('upstream_stream_error',k,{upstream_request_id:rid});
          return json(502,'upstream_stream_error','Upstream stream failed; request was not replayed');
        }
        if(inspected.quota) {
          if(!await disableQuota(k,inspected.quota,rid,r.status,'sse_before_output')) return json(503,'quota_state_unavailable','Shared quota state unavailable; retry later',{'Retry-After':'5'});
          emit('quota_failover_retry',k,{attempt:attempt+1,source:'sse_before_output'});
          continue;
        }
        r=inspected.response;
      }
      emit('upstream_response',k,{status:r.status,upstream_request_id:rid});
      if(r.status>=300&&r.status<400) {await r.body?.cancel();return json(502,'upstream_redirect','Unexpected upstream redirect');}
      s.failures=0;
      if(['requests','tokens','project-tokens'].some(n=>r.headers.get('x-ratelimit-remaining-'+n)==='0')) s.until=Math.max(s.until,now()+delay(r.headers,0));
      const out=new Headers(CORS);for(const name of ['content-type','x-request-id','retry-after']) if(r.headers.has(name))out.set(name,r.headers.get(name));
      // Only initial SSE lifecycle events are buffered; committed output is never replayed.
      return new Response(r.body,{status:r.status,headers:out});
    }
    const active=usable.filter(k=>get(k.group).quotaDay!==quotaDay(now())&&!get(k.id+'-key').disabled);
    if(!active.length) return json(503,'pool_exhausted','All upstream credentials need operator attention');
    const wait=Math.max(1,Math.ceil(Math.min(...active.map(k=>Math.max(get(k.group).until,get(k.group).next)-now()))/1000));
    return json(429,'pool_cooling_down','No key is currently ready',{'Retry-After':String(wait)});
  };
}
const handler = createProxy();
export default async function onRequest(context) { return handler(context); }

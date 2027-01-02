import {DIGEST,CANARY,Unsafe,requireSafe,dayOf,runSlot,decide,requestKey,CAP} from './core.mjs';
import {GitHub} from './github.mjs';
import {latestSlotAt} from './slot-key.mjs';
const WEEK=7*86400000;
const verified=s=>['VERIFIED_PRIMARY','VERIFIED_LATE_PRIMARY','VERIFIED_LATE_PRIMARY_AFTER_CUTOFF','VERIFIED_RECOVERY','VERIFIED_LATE_RECOVERED','VERIFIED_RECOVERY_REQUESTED','VERIFIED_MANUAL','VERIFIED_OFF_SLOT'].includes(s);
const intentKey=(scope,day)=>'intents:'+scope+':'+day;
const randomId=()=>crypto.randomUUID().replaceAll('-','');
// storage is strongly consistent, single SQLite-backed Durable Object namespace.
// No HTTP request is made inside a transaction; uncertain writes are never blindly retried.
export async function runTick({storage,env,scheduledTime,clock=Date.now,apiFactory=(token,authority)=>new GitHub(token,fetch,{dispatchAuthority:authority}),uuid=randomId}){
  const now=clock(),s=latestSlotAt(now),mode=env.P0_MODE??'shadow';
  requireSafe(['shadow','canary','apply'].includes(mode),'INVALID_MODE');
  const authority=env.P0_DISPATCH_AUTHORITY??'none';
  requireSafe(['none','cloudflare'].includes(authority),'DISPATCH_AUTHORITY_INVALID');
  if(mode!=='shadow')requireSafe(authority==='cloudflare','DISPATCH_AUTHORITY_REQUIRED');
  requireSafe(Number.isSafeInteger(scheduledTime)&&scheduledTime<=now+30000&&now-scheduledTime<=15*60000&&latestSlotAt(scheduledTime).key===s.key,'STALE_CRON_EVENT');
  // The prior slot remains readable until the next scheduled instant; decide() never dispatches after cutoff.
  if(mode==='canary'&&dayOf(now)!==s.day)return {status:'SLOT_EXPIRED_NO_BACKFILL',day:s.day,slotKey:s.key,mode,paidRequests:0};
  if(now<s.grace)return {status:'WITHIN_GRACE',day:s.day,slotKey:s.key,mode};
  const scope=mode==='canary'?'canary':'digest';
  const result=(status,more={})=>({status,day:s.day,slotKey:s.key,mode,paidRequests:0,...more});
  if(mode==='apply'){
    requireSafe(env.P0_LIVE_RECOVERY_APPROVED==='yes'&&env.P0_SINGLE_AUTHORITY_CONFIRMED==='yes','ACTIVATION_APPROVAL_REQUIRED');
    // Initial activation needs recent authenticated canary and production shadow proof.
    // Once activated, keep the admission record; do not expire a healthy system at day seven.
    const [canary,shadow,activation]=await Promise.all([storage.get('canary-proof'),storage.get('shadow-proof'),storage.get('activation')]);
    requireSafe(canary?.status==='VERIFIED_CANARY'&&shadow?.status&&verified(shadow.status)&&Number.isFinite(canary.verifiedAt)&&Number.isFinite(shadow.verifiedAt)&&canary.verifiedAt<=now&&shadow.verifiedAt<=now,'ACTIVATION_GATES_NOT_MET');
    if(!activation){
      requireSafe(now-canary.verifiedAt<=WEEK&&now-shadow.verifiedAt<=WEEK,'ACTIVATION_PROOF_STALE');
      await storage.put('activation',{activatedAt:now,canaryRunId:canary.runId,shadowRunId:shadow.runId,workflowBlob:DIGEST.blob});
      await storage.sync();
    }else requireSafe(activation.workflowBlob===DIGEST.blob&&activation.canaryRunId===canary.runId&&Number.isFinite(activation.activatedAt)&&activation.activatedAt<=now,'ACTIVATION_RECORD_INVALID');
  }
  const api=apiFactory(env.P0_GITHUB_TOKEN,mode==='shadow'?'none':authority);
  const spec=await api.config(scope==='canary'?CANARY:DIGEST);
  // Preserve the existing physical reservation key; the day is derived only from the canonical slot, never from calendar time. Retains prior reservations across deploys.
  const key=intentKey(scope,s.day);
  const intents=await storage.get(key)??[];
  requireSafe(Array.isArray(intents)&&intents.length<=CAP&&new Set(intents.map(x=>x.id)).size===intents.length,'JOURNAL_INVALID');
  const evaluate=async()=>{
    if(scope==='digest'){
      const receipt=await api.receipt(s);
      if(receipt){
        let proof=await api.verifyReceipt(receipt,s,spec);
        if(proof.status==='VERIFIED_RECOVERY_REQUESTED'&&intents.some(i=>i.id===proof.requestId&&(!i.runId||i.runId===proof.runId)&&i.state!=='rejected'))proof={...proof,status:Date.parse(proof.completedAt)<=s.target?'VERIFIED_RECOVERY':'VERIFIED_LATE_RECOVERED'};
        if(mode==='shadow'&&verified(proof.status))await storage.put('shadow-proof',{...proof,verifiedAt:clock(),day:s.day});
        return {proof};
      }
    }
    const runs=await api.runs(spec,s);
    if(scope==='canary'){
      const matches=runs.filter(r=>r.status==='completed'&&r.conclusion==='success'&&intents.some(i=>i.id===requestKey(r,s.day,spec.prefix)&&(!i.runId||i.runId===r.id)));
      requireSafe(matches.length<=1,'CANARY_DUPLICATE_SUCCESS');
      if(matches.length===1){
        const proof=await api.verifyCanary(matches[0],s,spec);
        await storage.put('canary-proof',{...proof,verifiedAt:clock()});return {proof};
      }
      const proof=await storage.get('canary-proof');
      // Do not dispatch a new daily canary once a live canary has been verified.
      if(proof?.status==='VERIFIED_CANARY'&&Number.isFinite(proof.verifiedAt)&&proof.verifiedAt<=now&&now-proof.verifiedAt<=WEEK)return {proof};
    }
    const retryable=new Set();
    // Only inspect failure logs if a retry could actually be contemplated.
    let d=decide({slot:s,now:clock(),runs,intents,prefix:spec.prefix,cap:scope==='canary'?1:CAP,retryable});
    if(d.reason==='UNCLASSIFIED_OR_INTEGRITY_FAILURE'&&scope==='digest'){
      for(const r of runs.filter(r=>r.status==='completed'&&r.conclusion!=='success'&&runSlot(r).key===s.key&&['schedule','workflow_dispatch'].includes(r.event))){
        if(await api.transient(r))retryable.add(r.id);
      }
      d=decide({slot:s,now:clock(),runs,intents,prefix:spec.prefix,retryable});
    }
    return {d,runs,retryable};
  };
  const first=await evaluate();
  if(first.proof)return result(first.proof.status,{proof:first.proof});
  if(first.d.action!=='DISPATCH')return result(first.d.reason,{action:first.d.action});
  if(mode==='shadow')return result('SHADOW_WOULD_DISPATCH',{reason:first.d.reason});
  if(scope==='canary')requireSafe(env.P0_CANARY_APPROVED==='yes','CANARY_APPROVAL_REQUIRED');
  // Recheck actual GitHub state immediately before reserving; if budget is exceeded,
  // fail closed. The second check may see a late primary or a newly sealed receipt.
  const second=await evaluate();
  if(second.proof)return result(second.proof.status,{proof:second.proof});
  if(second.d.action!=='DISPATCH')return result(second.d.reason,{action:second.d.action});
  const id=uuid();
  requireSafe(/^[a-f0-9]{32}$/.test(id),'REQUEST_ID_INVALID');
  const reserved=await storage.transaction(async txn=>{
    const at=clock();requireSafe(latestSlotAt(at).key===s.key&&at>=s.grace&&at<s.cutoff,'WINDOW_CHANGED');
    const current=await txn.get(key)??[];
    requireSafe(Array.isArray(current)&&!current.some(i=>i.id===id),'JOURNAL_INVALID');
    const d=decide({slot:s,now:at,runs:second.runs,intents:current,prefix:spec.prefix,cap:scope==='canary'?1:CAP,retryable:second.retryable});
    if(d.action!=='DISPATCH')return false;
    await txn.put(key,[...current,{id,at,slotKey:s.key,state:'reserved'}]);return true;
  });
  if(!reserved)return result('RESERVATION_DENIED');
  // Ensure durable persistence before any external side effect.
  await storage.sync();
  const before=clock();requireSafe(latestSlotAt(before).key===s.key&&before<s.cutoff,'WINDOW_CHANGED_AFTER_RESERVATION');
  const update=async next=>storage.transaction(async txn=>{
    const current=await txn.get(key);
    requireSafe(Array.isArray(current)&&current.some(i=>i.id===id),'RESERVATION_LOST');
    await txn.put(key,current.map(i=>i.id===id?{...i,...next}:i));
  });
  try{
    const response=await api.dispatch(spec,s,id);
    await update(response);
    return result(response.state==='rejected'?'DISPATCH_RATE_LIMITED':'DISPATCH_ACCEPTED_UNVERIFIED',{requestId:id,runId:response.runId??null});
  }catch(e){
    // A timeout or a 5xx is ambiguous; preserve intent and never send a second
    // dispatch unless GitHub history proves the first run and its retryability.
    await update({state:'uncertain'});
    throw e;
  }
}

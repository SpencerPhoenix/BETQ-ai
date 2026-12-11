// Worker-side receipt metadata matcher. No archive download, hashing, network
// or authority to certify custody. Any receipt with uncertain provenance blocks
// blind retry. Only the independent byte audit can close acceptance.
const SHA=/^[a-f0-9]{40}$/, HASH=/^[a-f0-9]{64}$/, ID=/^[a-f0-9]{32}$/;
const positive=x=>Number.isSafeInteger(x)&&x>0;
const instant=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const answer=(status,reason,extra={})=>({status,reason,blockDispatch:true,independentBytesVerified:false,...extra});
export function matchCaptureReceipt({receipt,run,jobs,expected,authenticated=false,now}){
 if(!authenticated)return answer('ALERT','RECEIPT_READ_UNVERIFIED');
 if(receipt===null)return {status:'ABSENT',reason:'AUTHENTICATED_RECEIPT_ABSENT',blockDispatch:false,independentBytesVerified:false}; // planner must still check history/intents
 const r=receipt,e=expected;
 if(!r||!e||!run||!Array.isArray(jobs)||jobs.length>12||!Array.isArray(e.windows)||e.windows.length<1||e.windows.length>32||!Number.isSafeInteger(now))return answer('ALERT','RECEIPT_METADATA_INVALID');
 if(r.schema!==1||r.kind!=='BETQ_MODEL_WINDOW_RECEIPT_V1'||r.groupId!==e.groupId||!ID.test(r.requestId)||r.requestId!==e.requestId||r.releaseSha!==e.releaseSha||!SHA.test(r.releaseSha)||r.manifestSha!==e.manifestSha||!HASH.test(r.manifestSha)||r.priorLedgerHead!==e.priorLedgerHead||!SHA.test(r.priorLedgerHead)||!SHA.test(r.ledgerCommit)||!HASH.test(r.ledgerSha256)||!HASH.test(r.artifactSha256)||!positive(r.artifactId)||!positive(r.runId)||!positive(r.attempt)||r.paidRequests!==0||r.bytesVerifiedInJob!==true)return answer('ALERT','RECEIPT_IDENTITY_MISMATCH');
 if(run.id!==r.runId||run.run_attempt!==r.attempt||run.workflow_id!==e.workflowId||run.head_branch!=='main'||run.event!=='workflow_dispatch'||run.head_sha!==e.workflowHeadSha||(e.runId?run.id!==e.runId:run.display_title!=='BETQ window #'+r.requestId))return answer('ALERT','RECEIPT_RUN_MISMATCH');
 if(run.status!=='completed')return answer('WAIT','PUBLICATION_IN_PROGRESS');
 if(run.conclusion!=='success')return answer('ALERT','RECEIPT_RUN_NOT_SUCCESSFUL');
 if(!instant(run.run_started_at)||!instant(r.publishedAt)||Date.parse(r.publishedAt)>now)return answer('ALERT','RECEIPT_TIME_INVALID');
 const required=['prepare','capture','publish'];
 const selected=required.map(n=>jobs.filter(j=>j.name===n));
 if(selected.some(a=>a.length!==1||a[0].conclusion!=='success'||!instant(a[0].started_at)||!instant(a[0].completed_at)||Date.parse(a[0].started_at)>Date.parse(a[0].completed_at)))return answer('ALERT','RECEIPT_JOB_MISMATCH');
 const [prepare,capture,publish]=selected.map(a=>a[0]),at=Date.parse(r.publishedAt);
 if(Date.parse(prepare.started_at)<Date.parse(run.run_started_at)||Date.parse(capture.started_at)<Date.parse(prepare.completed_at)||Date.parse(publish.started_at)<Date.parse(capture.completed_at)||at<Date.parse(publish.started_at)||at>Date.parse(publish.completed_at))return answer('ALERT','RECEIPT_TIME_INVALID');
 if(!Array.isArray(r.results)||r.results.length!==e.windows.length)return answer('ALERT','RECEIPT_COVERAGE_MISMATCH');
 const seen=new Set(),allowed=new Map(e.windows.map(w=>[w.key,w]));
 if(allowed.size!==e.windows.length)return answer('ALERT','RECEIPT_COVERAGE_MISMATCH');
 for(const x of r.results){
  const w=allowed.get(x.windowKey);
  if(!w||seen.has(x.windowKey))return answer('ALERT','RECEIPT_COVERAGE_MISMATCH');
  seen.add(x.windowKey);
  if(x.status==='CUSTODY_CONFIRMED'){
   if(!HASH.test(x.captureId)||!instant(x.readbackAt)||!instant(x.capturedAt)||Date.parse(x.capturedAt)<w.open||Date.parse(x.capturedAt)>w.close||Date.parse(x.readbackAt)<Date.parse(x.capturedAt)||Date.parse(x.readbackAt)>=w.custodyDeadline||Date.parse(x.readbackAt)>at)return answer('ALERT','RECEIPT_CUSTODY_TIME_INVALID');
  }else if(!['MISSED','FAILED_VERIFICATION','NO_RUNWAY','SKIPPED_ALREADY_CAPTURED','WINDOW_REVISED','NO_ARCHIVE'].includes(x.status)||typeof x.reason!=='string'||!x.reason||x.reason.length>100)return answer('ALERT','RECEIPT_OUTCOME_INVALID');
 }
 const needsAttention=r.results.some(x=>!['CUSTODY_CONFIRMED','SKIPPED_ALREADY_CAPTURED'].includes(x.status));
 return answer('MATCHED_PENDING_INDEPENDENT_AUDIT',needsAttention?'RECEIPT_HAS_NAMED_FAILURES':'RECEIPT_METADATA_MATCH',{runId:r.runId,attempt:r.attempt,ledgerCommit:r.ledgerCommit,artifactId:r.artifactId,artifactSha256:r.artifactSha256,needsAttention});
}
// Every dispatch intent and result must be journaled before/after transport.
// Only identifiers, timestamps and fixed reason codes go into public logs.
export function dispatchLog({target,requestId,groupId,at,state,runId=null}){
 if(!['model-window','digest','isolated-canary'].includes(target)||!ID.test(requestId)||typeof groupId!=='string'||groupId.length>4096||!instant(at)||!['RESERVED','ACCEPTED','REJECTED','UNCERTAIN'].includes(state)||(runId!==null&&!positive(runId)))throw Error('DISPATCH_LOG_INVALID');
 return {target,requestId,groupId,at,state,runId};
}

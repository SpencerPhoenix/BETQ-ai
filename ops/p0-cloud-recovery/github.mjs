import {REPO,EVIDENCE,SOURCE,DIGEST,CANARY,Unsafe,requireSafe,utc,dayOf,expectedSeason,requestKey,positive,isHash,decode,bounded,verifyDigestArchive,verifyCanaryArchive} from './core.mjs';
import {assertSlotObservation,validateSlotMetadata,classifyPublication} from './slot-key.mjs';
const ROOT='https://api.github.com/repos/'+REPO;
const API_VERSION='2026-03-10';
export class GitHub{
  #dispatchPath=null;
  constructor(token,fetcher=fetch,{dispatchAuthority='none'}={}){requireSafe(typeof token==='string'&&token.length>0,'TOKEN_MISSING');requireSafe(['none','cloudflare'].includes(dispatchAuthority),'DISPATCH_AUTHORITY_INVALID');this.token=token;this.fetcher=fetcher;this.calls=0;this.dispatchAuthority=dispatchAuthority;}
  async request(path,{method='GET',payload,allowed=[200]}={}){
    requireSafe(path===''||path.startsWith('/'),'BAD_API_PATH');
    requireSafe(method==='GET'||(method==='POST'&&this.dispatchAuthority==='cloudflare'&&this.#dispatchPath===path),'GITHUB_WRITE_AUTHORITY_REQUIRED');
    requireSafe(++this.calls<=38,'API_REQUEST_BUDGET');
    let r;
    try{r=await this.fetcher(ROOT+path,{method,redirect:'manual',headers:{Authorization:'Bearer '+this.token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':API_VERSION,'User-Agent':'BETQ-P0-cloud-recovery','Content-Type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});}
    catch{throw new Unsafe('PLATFORM_UNAVAILABLE_OR_TRANSPORT_UNCERTAIN');}
    if(!allowed.includes(r.status)){
      const rate=r.status===429||(r.status===403&&(r.headers.get('x-ratelimit-remaining')==='0'||r.headers.has('retry-after')));
      throw new Unsafe(rate?'GITHUB_RATE_LIMITED':r.status>=500?'PLATFORM_UNAVAILABLE':'GITHUB_HTTP_'+r.status);
    }
    return r;
  }
  async get(path,missing=false){const r=await this.request(path,{allowed:missing?[200,404]:[200]});if(r.status===404)return null;return JSON.parse(decode(await bounded(r.body,4000000)));}
  async pages(path,key){
    const rows=[];let expected=null;
    for(let page=1;page<=4;page++){
      const d=await this.get(path+(path.includes('?')?'&':'?')+'per_page=100&page='+page);
      requireSafe(Number.isSafeInteger(d.total_count)&&d.total_count>=0&&Array.isArray(d[key]),'INCOMPLETE_HISTORY');
      if(expected===null)expected=d.total_count;requireSafe(expected===d.total_count,'HISTORY_CHANGED_DURING_READ');
      rows.push(...d[key]);
      if(rows.length>=expected){
        requireSafe(rows.length===expected&&new Set(rows.map(r=>r.id)).size===expected&&rows.every(r=>positive(r.id)),'INCOMPLETE_HISTORY');return rows;
      }
      requireSafe(d[key].length===100,'INCOMPLETE_HISTORY');
    }throw new Unsafe('INCOMPLETE_HISTORY');
  }
  async config(spec){
    const repository=await this.get('');requireSafe(repository.full_name===REPO&&repository.default_branch==='main','REPOSITORY_SCOPE_CHANGED');
    const meta=await this.get('/actions/workflows/'+(spec.id??spec.path));
    requireSafe(positive(meta.id)&&meta.path==='.github/workflows/'+spec.path&&meta.state==='active'&&(!spec.id||meta.id===spec.id),'WORKFLOW_UNVERIFIED');
    const file=await this.get('/contents/.github/workflows/'+spec.path+'?ref=main');
    requireSafe(typeof file.sha==='string'&&(!spec.blob||file.sha===spec.blob),'WORKFLOW_CHANGED_REVIEW_REQUIRED');
    if(spec===CANARY){
      const s=decode(Uint8Array.from(atob(file.content.replace(/\s/g,'')),c=>c.charCodeAt(0)));
      requireSafe(s.includes('P0 canary')&&s.includes('contents: read')&&!/contents:\s*write|secrets\.|^\s*schedule:/m.test(s),'CANARY_SCOPE_CHANGED');
    }
    return {...spec,id:meta.id};
  }
  async receipt(s){
    await this.get('/git/ref/heads/'+EVIDENCE);
    const raw=await this.get('/contents/'+s.day.replaceAll('-','/')+'-nflverse.json?ref='+encodeURIComponent(EVIDENCE),true);
    if(!raw)return null;
    requireSafe(raw.encoding==='base64'&&typeof raw.content==='string'&&raw.content.length<32000,'BAD_RECEIPT_ENCODING');
    return JSON.parse(decode(Uint8Array.from(atob(raw.content.replace(/\s/g,'')),c=>c.charCodeAt(0))));
  }
  async runs(spec,s){
    // Include prior UTC day, since shared concurrency spans dates.
    const prior=dayOf(s.start-86400000),through=dayOf(s.start+86400000);
    const rows=await this.pages('/actions/workflows/'+spec.id+'/runs?branch=main&created='+prior+'..'+through,'workflow_runs');
    requireSafe(rows.every(r=>r.workflow_id===spec.id&&r.head_branch==='main'&&typeof r.status==='string'&&typeof r.event==='string'&&Number.isFinite(utc(r.created_at))),'RUN_SCOPE_MISMATCH');return rows;
  }
  async resource(path,max=1000000){
    const r=await this.request(path,{allowed:[200,302,303,307]});
    if(r.status===200)return bounded(r.body,max);
    const url=new URL(r.headers.get('location')??'https://invalid.invalid');
    requireSafe(url.protocol==='https:'&&!url.username&&!url.password&&(!url.port||url.port==='443')&&(url.hostname.endsWith('.blob.core.windows.net')||url.hostname.endsWith('.actions.githubusercontent.com')||url.hostname==='objects.githubusercontent.com'),'ARTIFACT_REDIRECT_UNVERIFIED');
    requireSafe(++this.calls<=38,'API_REQUEST_BUDGET');
    // Signed storage URL is not logged; no GitHub auth is forwarded.
    const download=await this.fetcher(url.href,{redirect:'error',signal:AbortSignal.timeout(20000)});
    requireSafe(download.ok,'ARTIFACT_DOWNLOAD_FAILED');return bounded(download.body,max);
  }
  async jobs(run){return this.pages('/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs','jobs');}
  async artifact(run,name){
    const rows=await this.pages('/actions/runs/'+run.id+'/artifacts','artifacts');
    const a=rows.filter(a=>a.name===name&&!a.expired);
    requireSafe(a.length===1&&/^sha256:[a-f0-9]{64}$/.test(a[0].digest??'')&&(!a[0].workflow_run||a[0].workflow_run.id===run.id),'ARTIFACT_MISSING_OR_AMBIGUOUS');
    return [a[0],await this.resource('/actions/artifacts/'+a[0].id+'/zip')];
  }
  async verifyReceipt(r,s,spec){
    const v2=r.schema===2&&r.kind==='P0_LICENSED_SCHEDULE_DIGEST_V2';
    requireSafe((v2||(r.schema===1&&r.kind==='P0_LICENSED_SCHEDULE_DIGEST_V1'))&&r.utcDay===s.day&&r.sourceUrl===SOURCE&&r.evidenceBranch===EVIDENCE&&r.paidOddsRequests===0&&r.forecastLedgerModified===false&&r.sourcePublicationTimeVerified===false&&r.independentExternalTimestamp===false&&r.fixtureCount===272&&r.season===expectedSeason(s.day)&&positive(r.githubRunId)&&positive(r.runAttempt)&&isHash(r.snapshotSha256)&&(v2||dayOf(utc(r.observedAt))===s.day),'BAD_PUBLISHED_RECEIPT');
    if(v2)requireSafe(assertSlotObservation(r,r.observedAt).key===s.key&&r.observationUtcDay===dayOf(utc(r.observedAt)),'BAD_PUBLISHED_RECEIPT');
    const run=await this.get('/actions/runs/'+r.githubRunId+'/attempts/'+r.runAttempt);
    requireSafe(run.id===r.githubRunId&&run.run_attempt===r.runAttempt&&run.workflow_id===spec.id&&run.head_branch==='main'&&['schedule','workflow_dispatch'].includes(run.event)&&(v2||dayOf(utc(run.created_at))===s.day),'RECEIPT_RUN_MISMATCH');
    if(v2){const id=validateSlotMetadata(r);requireSafe(id.event===run.event&&id.started===utc(run.run_started_at)&&id.slot.key===s.key&&(id.trigger!=='recovery'||requestKey(run,s.day,spec.prefix)===r.requestId),'RECEIPT_RUN_MISMATCH');}
    if(run.status!=='completed')return {status:'PUBLICATION_IN_PROGRESS',runId:run.id};
    requireSafe(run.conclusion==='success'&&utc(run.run_started_at)>=utc(run.created_at)&&utc(r.observedAt)>=utc(run.run_started_at)&&utc(r.observedAt)<=utc(run.updated_at),'RECEIPT_RUN_UNVERIFIED');
    const jobs=await this.jobs(run);
    requireSafe(['snapshot','publish'].every(n=>jobs.filter(j=>j.name===n&&j.conclusion==='success').length===1),'RECEIPT_JOB_MISMATCH');
    const [a,bytes]=await this.artifact(run,'betq-p0-licensed-schedule-'+run.id+'-'+run.run_attempt);
    const digest=await verifyDigestArchive(bytes,a,r,s);
    const snapshotJob=jobs.find(j=>j.name==='snapshot'),publishJob=jobs.find(j=>j.name==='publish');
    const completed=Math.max(utc(snapshotJob.completed_at),utc(publishJob.completed_at));
    requireSafe(utc(snapshotJob.started_at)<=utc(r.observedAt)&&utc(r.observedAt)<=utc(snapshotJob.completed_at)&&utc(publishJob.started_at)>=utc(snapshotJob.completed_at)&&completed<=utc(run.updated_at),'JOB_TIMING_MISMATCH');
    let status=run.event==='schedule'?(utc(run.created_at)<s.start?'VERIFIED_OFF_SLOT':utc(run.run_started_at)<=s.grace&&completed<=s.grace?'VERIFIED_PRIMARY':'VERIFIED_LATE_PRIMARY'):requestKey(run,s.day,spec.prefix)?'VERIFIED_RECOVERY_REQUESTED':'VERIFIED_MANUAL';
    if(v2){const classification=classifyPublication({slot:s,trigger:r.trigger,observedAt:r.observedAt,completedAt:new Date(completed).toISOString(),receiptVerified:true});status=classification==='ON_TIME_PRIMARY'?'VERIFIED_PRIMARY':classification==='LATE_PRIMARY'?'VERIFIED_LATE_PRIMARY':classification==='LATE_PRIMARY_AFTER_CUTOFF'?'VERIFIED_LATE_PRIMARY_AFTER_CUTOFF':r.trigger==='recovery'?'VERIFIED_RECOVERY_REQUESTED':'VERIFIED_MANUAL';}
    return {status,runId:run.id,attempt:run.run_attempt,artifactId:a.id,digest,observedAt:r.observedAt,completedAt:new Date(completed).toISOString(),requestId:v2?r.requestId:requestKey(run,s.day,spec.prefix),slotKey:s.key,fixtureCoverage:'STRUCTURAL_ONLY'};
  }
  async verifyCanary(run,s,spec){
    const key=requestKey(run,s.day,spec.prefix);
    requireSafe(key&&run.workflow_id===spec.id&&run.head_branch==='main'&&run.status==='completed'&&run.conclusion==='success'&&dayOf(utc(run.created_at))===s.day,'CANARY_RUN_MISMATCH');
    const jobs=await this.jobs(run);requireSafe(jobs.length===1&&jobs[0].name==='canary'&&jobs[0].conclusion==='success','CANARY_JOB_MISMATCH');
    const [a,bytes]=await this.artifact(run,'betq-p0-recovery-canary-'+run.id+'-'+run.run_attempt);
    return {status:'VERIFIED_CANARY',day:s.day,runId:run.id,attempt:run.run_attempt,artifactId:a.id,requestId:key,digest:await verifyCanaryArchive(bytes,a,run,s,key)};
  }
  async transient(run){
    const jobs=await this.jobs(run);
    if(!jobs.length)return ['cancelled','startup_failure','stale'].includes(run.conclusion);
    const allowed=/^(?:P0_VINTAGE_SOURCE_HTTP_|P0_DIGEST_GITHUB_(?:READ|WRITE)_)(?:429|500|502|503|504)$/;
    const benign=new Set(['P0_RECOVERY_EXISTING_RECEIPT_NO_OP','P0_RECOVERY_MISSING_RECEIPT']);let found=false;
    for(const j of jobs){
      if(!['snapshot','publish'].includes(j.name)||j.status!=='completed')return false;
      if(j.conclusion==='skipped')continue;
      if(!['success','failure','cancelled','timed_out','startup_failure','stale'].includes(j.conclusion))return false;
      if(['startup_failure','stale'].includes(j.conclusion)&&!j.started_at){found=true;continue;}
      const log=decode(await this.resource('/actions/jobs/'+j.id+'/logs',1500000));
      const markers=(log.match(/\bP0_(?:VINTAGE|DIGEST|RECOVERY)_[A-Z0-9_]+\b/g)??[]).filter(x=>!benign.has(x));
      if(markers.some(x=>!allowed.test(x)))return false;
      if(j.conclusion!=='success'){if(!markers.length)return false;found=true;}
    }return found;
  }
  async dispatch(spec,s,key){
    // POST may succeed despite response loss. The reservation is already durable.
    requireSafe(this.dispatchAuthority==='cloudflare','GITHUB_WRITE_AUTHORITY_REQUIRED');
    requireSafe((spec.id===DIGEST.id&&spec.path===DIGEST.path&&spec.blob===DIGEST.blob)||(spec.id===444204065&&spec.path===CANARY.path&&spec.blob===CANARY.blob),'DISPATCH_SCOPE_UNVERIFIED');
    const dispatchPath='/actions/workflows/'+spec.id+'/dispatches';
    requireSafe(!this.#dispatchPath,'DISPATCH_IN_PROGRESS');
    this.#dispatchPath=dispatchPath;
    let r;
    try{r=await this.request(dispatchPath,{method:'POST',payload:{ref:'main',inputs:spec.id===DIGEST.id?{slot_key:s.key,request_id:key}:{recovery_day:s.day,recovery_request_id:key}},allowed:[200,204,429]});}
    finally{this.#dispatchPath=null;}
    if(r.status===429)return {state:'rejected'};
    if(r.status===204)return {state:'accepted'};
    const d=JSON.parse(decode(await bounded(r.body,16000)));
    requireSafe(positive(d.workflow_run_id),'DISPATCH_RESPONSE_UNCERTAIN');
    return {state:'accepted',runId:d.workflow_run_id};
  }
}

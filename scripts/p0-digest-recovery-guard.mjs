// Read-only daily preflight, inside the shared workflow concurrency group.
import {appendFile,readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {identifyRunSlot,validateSlotMetadata,assertSlotObservation,assertSameSlotMetadata,captureAllowed,SLOT_METADATA_FIELDS} from '../ops/p0-cloud-recovery/slot-key.mjs';
import {GitHub} from '../ops/p0-cloud-recovery/github.mjs';
import {DIGEST} from '../ops/p0-cloud-recovery/core.mjs';
const REPO='SpencerPhoenix/BETQ-ai';
const BRANCH='evidence/p0-schedule-digests';
const ROOT=`https://api.github.com/repos/${REPO}`;
const SOURCE='https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv';
const validDay=day=>typeof day==='string' && /^20\d{2}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day+'T00:00:00Z')) && new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;
const validTime=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value.replace(/(\d{2}:\d{2}:\d{2})Z$/,'$1.000Z');
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const expectedSeason=day=>Number(day.slice(0,4))-(Number(day.slice(5,7))<3?1:0);
export async function preflight({day,token,now=new Date(),fetchImpl=fetch,event='workflow_dispatch',recovery=true}) {
  if (!validDay(day) || day!==now.toISOString().slice(0,10)) throw Error('P0_RECOVERY_WRONG_DAY');
  const time=now.toISOString().slice(11,16);
  if (recovery && (time<'10:12' || time>='23:00')) throw Error('P0_RECOVERY_OUTSIDE_WINDOW');
  if (event==='schedule' && time<'08:12') throw Error('P0_RECOVERY_OFF_SLOT');
  if (!token) throw Error('P0_RECOVERY_TOKEN_MISSING');
  const headers={Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'};
  const get=path=>fetchImpl(ROOT+path,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
  const branch=await get('/git/ref/heads/'+BRANCH);
  if (!branch.ok) throw Error('P0_RECOVERY_BRANCH_UNVERIFIED');
  const path=day.replaceAll('-','/')+'-nflverse.json';
  const res=await get(`/contents/${path}?ref=${encodeURIComponent(BRANCH)}`);
  if(res.status===404) return false;
  if(!res.ok) throw Error('P0_RECOVERY_RECEIPT_READ_FAILED');
  const raw=await res.json();
  if(raw.encoding!=='base64'||typeof raw.content!=='string') throw Error('P0_RECOVERY_BAD_RECEIPT');
  const receipt=JSON.parse(Buffer.from(raw.content,'base64').toString('utf8'));
  if(receipt.kind!=='P0_LICENSED_SCHEDULE_DIGEST_V1'||receipt.utcDay!==day||receipt.evidenceBranch!==BRANCH||!Number.isSafeInteger(receipt.githubRunId)||receipt.githubRunId<1||!Number.isSafeInteger(receipt.runAttempt)||receipt.runAttempt<1||!hash(receipt.snapshotSha256)||!validTime(receipt.observedAt)||receipt.observedAt.slice(0,10)!==day||receipt.paidOddsRequests!==0||receipt.forecastLedgerModified!==false) throw Error('P0_RECOVERY_BAD_RECEIPT');
  if((receipt.schema!==1||receipt.sourceUrl!==SOURCE||!hash(receipt.upstreamBodySha256)||receipt.season!==expectedSeason(day)||receipt.fixtureCount!==272||receipt.sourcePublicationTimeVerified!==false||receipt.independentExternalTimestamp!==false)) throw Error('P0_RECOVERY_BAD_RECEIPT');
  // No-op never claims this run published. The external verifier checks exact bytes.
  return true;
}
export async function resolveRunDay({runId,event,requestedDay='',requestId='',token,now=new Date(),fetchImpl=fetch}) {
  if(!/^[1-9]\d*$/.test(runId??'')||!token||!['schedule','workflow_dispatch'].includes(event)) throw Error('P0_RECOVERY_SCOPE');
  if(requestedDay && (event!=='workflow_dispatch'||!validDay(requestedDay)||!/^[a-f0-9]{32}$/.test(requestId))) throw Error('P0_RECOVERY_REQUEST_INVALID');
  if(!requestedDay&&requestId) throw Error('P0_RECOVERY_REQUEST_INVALID');
  const res=await fetchImpl(`${ROOT}/actions/runs/${runId}`,{headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!res.ok) throw Error('P0_RECOVERY_RUN_UNVERIFIED');
  const r=await res.json();
  if(String(r.id)!==runId||r.workflow_id!==437800152||r.head_branch!=='main'||r.event!==event||!validTime(r.created_at)) throw Error('P0_RECOVERY_RUN_UNVERIFIED');
  const day=r.created_at.slice(0,10);
  if(day!==now.toISOString().slice(0,10)||(requestedDay&&requestedDay!==day)) throw Error('P0_RECOVERY_WRONG_DAY');
  if(event==='schedule'&&r.created_at.slice(11,16)<'08:12') throw Error('P0_RECOVERY_OFF_SLOT');
  return day;
}
export async function verifyCaptureDay(dir,day){
  if(!validDay(day)) throw Error('P0_RECOVERY_WRONG_DAY');
  const snapshot=JSON.parse(await readFile(join(dir,'schedule.json'),'utf8'));
  const receipt=JSON.parse(await readFile(join(dir,'receipt.json'),'utf8'));
  if(!validTime(snapshot.capturedAt)||snapshot.capturedAt.slice(0,10)!==day||receipt.utcDay!==day||receipt.sourceObservedAt!==snapshot.capturedAt||snapshot.season!==expectedSeason(day)) throw Error('P0_RECOVERY_CAPTURE_DAY_MISMATCH');
}
// Resolve the exact attempt's authenticated start. github.event.schedule is
// supplied by the reviewed workflow, not inferred from the calendar day.
export async function resolveRunIdentity({runId,attempt,event,schedule='',requestedSlotKey='',requestId='',token,now=new Date(),fetchImpl=fetch}){
 if(!/^[1-9]\d*$/.test(String(runId))||!/^[1-9]\d*$/.test(String(attempt))||!token)throw Error('P0_RECOVERY_SCOPE');
 const res=await fetchImpl(ROOT+'/actions/runs/'+runId+'/attempts/'+attempt,{headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(15000)});
 if(!res.ok)throw Error('P0_RECOVERY_RUN_UNVERIFIED');
 const r=await res.json();
 if(String(r.id)!==String(runId)||String(r.run_attempt)!==String(attempt)||r.workflow_id!==DIGEST.id||r.head_branch!=='main'||r.event!==event||!validTime(r.created_at)||!validTime(r.run_started_at)||Date.parse(r.run_started_at)<Date.parse(r.created_at)||Date.parse(r.run_started_at)>now.getTime())throw Error('P0_RECOVERY_RUN_UNVERIFIED');
 const identity=identifyRunSlot({event,schedule,runStartedAt:r.run_started_at,requestedSlotKey,requestId});
 return {slotKey:identity.slot.key,trigger:identity.trigger,eventName:identity.event,schedule:identity.schedule,requestId:identity.requestId,executionStartedAt:r.run_started_at,githubRunId:Number(runId),runAttempt:Number(attempt)};
}
export async function preflightSlot({metadata,token,now=new Date(),api=new GitHub(token)}){
 const id=validateSlotMetadata(metadata),s=id.slot;
 // A verified existing receipt wins even if a later run arrived after cutoff.
 // The artifact/readback verifier is used here, not a shallow JSON shape check.
 const existing=await api.receipt(s);
 if(existing!==null){
  const proof=await api.verifyReceipt(existing,s,DIGEST);
  if(!proof.status.startsWith('VERIFIED_')||proof.status==='VERIFIED_OFF_SLOT')throw Error('P0_RECOVERY_EXISTING_RECEIPT_UNVERIFIED');
  return true;
 }
 if(!captureAllowed(s,now.getTime(),id.trigger)||(id.trigger==='recovery'&&now.getTime()<s.grace))throw Error('P0_RECOVERY_OUTSIDE_WINDOW');
 return false;
}
export async function verifySlotCapture(dir,metadata){
 const snapshot=JSON.parse(await readFile(join(dir,'schedule.json'),'utf8'));
 const receipt=JSON.parse(await readFile(join(dir,'receipt.json'),'utf8'));
 const s=assertSlotObservation(metadata,snapshot.capturedAt);
 assertSameSlotMetadata(metadata,receipt);
 if(receipt.utcDay!==s.day||receipt.observationUtcDay!==snapshot.capturedAt.slice(0,10)||receipt.sourceObservedAt!==snapshot.capturedAt||snapshot.season!==expectedSeason(s.day))throw Error('P0_RECOVERY_CAPTURE_DAY_MISMATCH');
}
async function main() {
 const event=process.env.GITHUB_EVENT_NAME;
 if(process.env.GITHUB_REPOSITORY!==REPO||process.env.GITHUB_REF!=='refs/heads/main'||!['schedule','workflow_dispatch'].includes(event))throw Error('P0_RECOVERY_SCOPE');
 if(process.argv[2]==='verify-capture'){
  const metadata=JSON.parse(process.env.P0_SLOT_METADATA||'null');
  await verifySlotCapture(process.env.P0_SNAPSHOT_DIR,metadata);return;
 }
 const token=process.env.GITHUB_TOKEN;
 const metadata=await resolveRunIdentity({runId:process.env.GITHUB_RUN_ID,attempt:process.env.GITHUB_RUN_ATTEMPT,event,schedule:process.env.P0_SCHEDULE??'',requestedSlotKey:process.env.P0_REQUESTED_SLOT_KEY??'',requestId:process.env.P0_REQUEST_ID??'',token});
 const skip=await preflightSlot({metadata,token});
 const day=metadata.slotKey.slice(0,10);
 await appendFile(process.env.GITHUB_OUTPUT,'skip='+skip+'\nday='+day+'\nslot_metadata='+JSON.stringify(metadata)+'\n');
 console.log(skip?'SKIPPED_ALREADY_PUBLISHED':'P0_RECOVERY_MISSING_RECEIPT');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) main().catch(e=>{console.error(/^(?:P0_RECOVERY_|SLOT_)/.test(e.message)?e.message:'P0_RECOVERY_GUARD_FAILED');process.exitCode=1;});

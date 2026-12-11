// Portable decision rule for a single independent recovery authority.
import {slotForDay,latestSlotAt,assertSlotObservation,assertSameSlotMetadata} from './slot-key.mjs';
export const REPO='SpencerPhoenix/BETQ-ai';
export const EVIDENCE='evidence/p0-schedule-digests';
export const SOURCE='https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv';
export const DIGEST={id:437800152,path:'p0-licensed-schedule-digest.yml',blob:'cbf4cdb2a827dbb192b29a87e78a57e18f1b2ab7',prefix:'P0 recovery'};
export const CANARY={path:'p0-recovery-canary.yml',blob:'b48826e3bfa57ae44475218c6393c9ad053235f5',prefix:'P0 canary'};
export const COOLDOWN=45*60*1000, CAP=2, STUCK=2*60*60*1000;
export class Unsafe extends Error { constructor(code){super(code);this.code=code;} }
export const requireSafe=(x,code)=>{if(!x)throw new Unsafe(code);};
export function utc(s){
  requireSafe(typeof s==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(s),'INVALID_TIMESTAMP');
  const n=Date.parse(s);
  requireSafe(Number.isFinite(n)&&new Date(n).toISOString()===s.replace(/(\d{2}:\d{2}:\d{2})Z$/,'$1.000Z'),'INVALID_TIMESTAMP');
  return n;
}
export function dayOf(n){return new Date(n).toISOString().slice(0,10);}
export function slot(day){return slotForDay(day);}
export function runSlot(run){return latestSlotAt(utc(run.run_started_at));}
export function expectedSeason(day){return Number(day.slice(0,4))-(Number(day.slice(5,7))<3?1:0);}
export function requestKey(run,day,prefix){
  if(run.event!=='workflow_dispatch')return null;
  const title=run.display_title;
  const canonical=prefix+' '+slotForDay(day).key+' #';
  const lead=typeof title==='string'&&title.startsWith(canonical)?canonical:prefix+' '+day+' #';
  return typeof title==='string'&&title.startsWith(lead)&&/^[a-f0-9]{32}$/.test(title.slice(lead.length))?title.slice(lead.length):null;
}
const terminal=new Set(['failure','cancelled','timed_out','startup_failure','stale']);
export function decide({slot:s,now,runs,intents,receiptStatus=null,retryable=new Set(),prefix=DIGEST.prefix,cap=CAP}){
  if(receiptStatus)return {action:'NONE',reason:receiptStatus};
  if(now<s.grace)return {action:'WAIT',reason:'WITHIN_GRACE'};
  if(now>=s.cutoff)return {action:'ALERT',reason:'SLOT_EXPIRED_NO_BACKFILL'};
  // Any non-completed status, including pending/requested/waiting, is in flight.
  const active=runs.filter(r=>r.status!=='completed');
  if(active.length){
    const oldest=Math.min(...active.map(r=>utc(r.created_at)));
    return {action:now-oldest>STUCK?'ALERT':'WAIT',reason:now-oldest>STUCK?'RUN_STUCK':'RUN_IN_FLIGHT'};
  }
  // Do not substitute creation date for missing run start. An unassignable
  // completed execution is a visibility problem, not a reason to dispatch.
  if(runs.some(r=>!r.run_started_at))return {action:'ALERT',reason:'RUN_SLOT_UNVERIFIED'};
  const today=runs.filter(r=>runSlot(r).key===s.key);
  if(today.some(r=>r.conclusion==='success'))return {action:'ALERT',reason:'SUCCESS_WITHOUT_VALID_EVIDENCE'};
  // Push/PR failures are not schedule executions, but unclassified failures are not ignored.
  if(today.some(r=>!['schedule','workflow_dispatch'].includes(r.event)||!terminal.has(r.conclusion)))
    return {action:'ALERT',reason:'UNKNOWN_RUN_STATE'};
  const history=new Map();
  for(const r of today){
    const key=requestKey(r,s.day,prefix);
    if(key){if(history.has(key))return {action:'ALERT',reason:'DUPLICATE_REQUEST_ID'};history.set(key,utc(r.created_at));}
    // Ordinary manual work is not an autonomous attempt and must be reviewed.
    else if(r.event==='workflow_dispatch')return {action:'ALERT',reason:'UNRECOGNIZED_MANUAL_RUN'};
  }
  const all=new Map(history);
  for(const i of intents){
    requireSafe(/^[a-f0-9]{32}$/.test(i.id)&&Number.isFinite(i.at)&&i.at<=now&&latestSlotAt(i.at).key===s.key&&(!i.slotKey||i.slotKey===s.key),'BAD_RESERVATION');
    if(!history.has(i.id)&&i.state!=='rejected'){
      // A crash or ambiguous POST may have created a run not yet visible.
      return {action:now-i.at>=COOLDOWN?'ALERT':'WAIT',reason:'UNRECONCILED_DISPATCH_INTENT'};
    }
    if(history.has(i.id)&&i.runId&& !today.some(r=>r.id===i.runId&&requestKey(r,s.day,prefix)===i.id))return {action:'ALERT',reason:'DISPATCH_RUN_ID_MISMATCH'};
    all.set(i.id,Math.max(i.at,all.get(i.id)??0));
  }
  if(all.size>=cap)return {action:'ALERT',reason:'RECOVERY_CAP_REACHED'};
  if(all.size&&now-Math.max(...all.values())<COOLDOWN)return {action:'WAIT',reason:'RECOVERY_COOLDOWN'};
  if(today.some(r=>!retryable.has(r.id)))return {action:'ALERT',reason:'UNCLASSIFIED_OR_INTEGRITY_FAILURE'};
  return {action:'DISPATCH',reason:today.length?'RETRY_VERIFIED_TRANSIENT':'PRIMARY_MISSING'};
}
export const positive=n=>Number.isSafeInteger(n)&&n>0;
export const isHash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
export function validateInventory(games,season){
  const teams=new Set('ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LA LAC LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS'.split(' '));
  requireSafe(Number.isInteger(season)&&season>=2021&&season<=2100&&Array.isArray(games)&&games.length===272,'INCOMPLETE_FIXTURE_STRUCTURE');
  const ids=new Set(),weeks=new Set(),seen=new Set(),counts=new Map();
  for(const g of games){
    const {gameId,week,away,home,sourceGameType,sourceGameDate,sourceGameTime}=g??{};
    requireSafe(Number.isInteger(week)&&week>=1&&week<=18&&teams.has(away)&&teams.has(home)&&away!==home&&
      gameId===season+'_'+String(week).padStart(2,'0')+'_'+away+'_'+home&&!ids.has(gameId)&&sourceGameType==='REG'&&
      typeof sourceGameDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(sourceGameDate)&&
      typeof sourceGameTime==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sourceGameTime),'FIXTURE_IDENTITY_INVALID');
    utc(sourceGameDate+'T00:00:00Z');
    requireSafe(g.sourceClockTimezone==='NOT_VERIFIED'&&g.sourceKickoffUtc==='NOT_VERIFIED','UNVERIFIED_KICKOFF_UPGRADED');
    ids.add(gameId);weeks.add(week);
    for(const team of [away,home]){
      const key=week+':'+team;requireSafe(!seen.has(key),'DUPLICATE_TEAM_WEEK');seen.add(key);counts.set(team,(counts.get(team)??0)+1);
    }
  }
  requireSafe(weeks.size===18&&[...teams].every(t=>counts.get(t)===17),'INCOMPLETE_FIXTURE_STRUCTURE');
}
export async function sha256(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');}
export const decode=b=>new TextDecoder('utf-8',{fatal:true}).decode(b);
export const encode=s=>new TextEncoder().encode(s);
export async function bounded(stream,limit){
  requireSafe(stream,'EMPTY_BODY');const reader=stream.getReader(),parts=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;requireSafe(size<=limit,'BODY_LIMIT');parts.push(value);}}
  catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
  const out=new Uint8Array(size);let offset=0;for(const p of parts){out.set(p,offset);offset+=p.length;}return out;
}
// Strict bounded, non-extracting ZIP reader; GitHub uses ordinary ZIP entries.
export async function unzip(bytes,names){
  requireSafe(bytes.length>=22&&bytes.length<=1000000,'ZIP_SIZE');
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=o=>v.getUint16(o,true),u32=o=>v.getUint32(o,true);
  let e=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(u32(i)===0x06054b50&&i+22+u16(i+20)===bytes.length){e=i;break;}
  requireSafe(e>=0&&u16(e+4)===0&&u16(e+6)===0&&u16(e+8)===names.length&&u16(e+10)===names.length,'ZIP_DIRECTORY');
  const begin=u32(e+16),size=u32(e+12);
  requireSafe(begin+size===e,'ZIP_DIRECTORY_BOUNDS');
  let pos=begin;const result=new Map(),ranges=[];
  for(let k=0;k<names.length;k++){
    requireSafe(pos+46<=e&&u32(pos)===0x02014b50,'ZIP_CENTRAL_ENTRY');
    const flag=u16(pos+8),method=u16(pos+10),packed=u32(pos+20),plain=u32(pos+24),nl=u16(pos+28),xl=u16(pos+30),cl=u16(pos+32),off=u32(pos+42);
    requireSafe(!(flag&1)&&(method===0||method===8)&&packed<=1000000&&plain<=4000000&&u16(pos+34)===0&&pos+46+nl+xl+cl<=e,'ZIP_ENTRY_BOUNDS');
    const name=decode(bytes.subarray(pos+46,pos+46+nl));
    requireSafe(names.includes(name)&&!result.has(name)&&off+30<=begin&&u32(off)===0x04034b50,'ZIP_MEMBER');
    const localName=u16(off+26),localExtra=u16(off+28),start=off+30+localName+localExtra;
    requireSafe(start+packed<=begin&&u16(off+6)===flag&&u16(off+8)===method&&decode(bytes.subarray(off+30,off+30+localName))===name,'ZIP_LOCAL_MISMATCH');
    requireSafe(!ranges.some(([a,b])=>off<b&&start+packed>a),'ZIP_OVERLAP');ranges.push([off,start+packed]);
    const raw=bytes.subarray(start,start+packed);
    const data=method===0?raw:await bounded(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')),4000000);
    requireSafe(data.length===plain,'ZIP_UNCOMPRESSED_LENGTH');result.set(name,data);pos+=46+nl+xl+cl;
  }
  requireSafe(pos===e&&result.size===names.length,'ZIP_MEMBER_COUNT');return result;
}
export async function verifyDigestArchive(bytes,artifact,receipt,s){
  requireSafe(artifact.digest==='sha256:'+await sha256(bytes),'ZIP_DIGEST_MISMATCH');
  const z=await unzip(bytes,['schedule.json','SHA256SUMS.txt','receipt.json']);
  const snapshot=z.get('schedule.json'),digest=await sha256(snapshot);
  const obj=JSON.parse(decode(snapshot)),local=JSON.parse(decode(z.get('receipt.json')));
  requireSafe(decode(z.get('SHA256SUMS.txt'))===digest+'  schedule.json\n'&&receipt.snapshotSha256===digest&&local.snapshotSha256===digest,'SNAPSHOT_HASH_MISMATCH');
  const v2=receipt.schema===2;
  if(v2){assertSameSlotMetadata(receipt,local);requireSafe(assertSlotObservation(receipt,obj.capturedAt).key===s.key&&receipt.observationUtcDay===dayOf(utc(obj.capturedAt))&&local.observationUtcDay===receipt.observationUtcDay,'OBSERVATION_IDENTITY_MISMATCH');}
  else requireSafe(receipt.schema===1&&receipt.kind==='P0_LICENSED_SCHEDULE_DIGEST_V1'||receipt.schema===undefined,'BAD_PUBLISHED_RECEIPT');
  requireSafe(obj.kind==='BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1'&&obj.schema===1&&obj.capturedAt===receipt.observedAt&&local.sourceObservedAt===obj.capturedAt&&(v2||dayOf(utc(obj.capturedAt))===s.day)&&local.utcDay===s.day&&obj.season===receipt.season&&obj.season===expectedSeason(s.day)&&obj.source?.url===SOURCE&&local.source==='nflverse'&&obj.source.bodySha256===receipt.upstreamBodySha256&&local.upstreamBodySha256===receipt.upstreamBodySha256&&isHash(receipt.upstreamBodySha256)&&local.fixtureCount===receipt.fixtureCount&&obj.games?.length===receipt.fixtureCount,'OBSERVATION_IDENTITY_MISMATCH');
  requireSafe(local.qualifiedAsOfficial===false&&obj.completeLeagueCoverageVerified===false&&obj.forecastReconstruction===false&&obj.paidRequests===0&&local.paidRequests===0&&obj.source.rightsBeyondUpstreamGrantVerified===false&&obj.source.sourcePublishedAt===null&&obj.source.licenseUrl==='https://creativecommons.org/licenses/by/4.0/'&&receipt.licenseUrl===obj.source.licenseUrl&&typeof receipt.attribution==='string'&&receipt.attribution.length>0&&receipt.attribution===obj.source.attribution,'SOURCE_OR_PAID_SCOPE_VIOLATION');
  validateInventory(obj.games,obj.season);
  return digest;
}
export async function verifyCanaryArchive(bytes,artifact,run,s,key){
  requireSafe(artifact.digest==='sha256:'+await sha256(bytes),'ZIP_DIGEST_MISMATCH');
  const z=await unzip(bytes,['canary.json','SHA256SUMS.txt']),data=z.get('canary.json'),digest=await sha256(data);
  requireSafe(decode(z.get('SHA256SUMS.txt'))===digest+'  canary.json\n','CANARY_DIGEST_MISMATCH');
  const r=JSON.parse(decode(data));
  requireSafe(r.kind==='P0_RECOVERY_CANARY_V1'&&r.day===s.day&&r.requestId===key&&r.runId===run.id&&r.attempt===run.run_attempt&&r.paidRequests===0&&r.productionEvidenceModified===false&&dayOf(utc(r.observedAt))===s.day&&utc(r.observedAt)>=utc(run.run_started_at)&&utc(r.observedAt)<=utc(run.updated_at),'CANARY_RECEIPT_MISMATCH');
  return digest;
}

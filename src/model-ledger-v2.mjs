/** Versioned ledger migration primitives. Offline only; no I/O, network or publisher.
 * V1 bytes remain an immutable embedded archive; original event IDs and artifacts
 * are not reserialized or rewritten. New records are a separate append-only suffix.
 */
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateModelLedger,assertLedgerAppend,LEDGER_POLICY} from './scheduled-model-ledger.mjs';
import {receiptDigest} from './model-only-receipt.mjs';
import {gameScope} from './on-demand-game.mjs';
import {officialWeeklyUrl} from './nfl-official-finality.mjs';
const SHA=/^[a-f0-9]{40}$/, HASH=/^[a-f0-9]{64}$/, MIN=60000, LIMIT=8*1024*1024;
const fail=(code)=>{throw Error(code);};
const require=(ok,code)=>{if(!ok)fail(code);};
const hash=(bytes,algorithm='sha256')=>createHash(algorithm).update(bytes).digest('hex');
const gitBlob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const instant=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const clone=structuredClone;
function rawLedger(bytes){
 require(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=LIMIT,'V2_LEGACY_BYTES_INVALID');
 const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
 require(Buffer.from(text,'utf8').equals(bytes),'V2_LEGACY_BYTES_INVALID');
 return validateModelLedger(JSON.parse(text));
}
function legacyIndex(l){
 const windows=new Map();
 for(const e of l.events){
  if(e.gameId===null)continue;
  const old=windows.get(e.gameId)??{gameId:e.gameId,windowVersion:1,providerGameId:null,kickoff:null};
  const k=e.type==='RESERVED'?e.payload.game.kickoff:e.type==='MISSED'?e.payload.kickoff:e.type==='CAPTURED'?e.payload.record.kickoff:null;
  const provider=e.type==='RESERVED'?e.payload.game.providerGameId:null;
  require(!k||instant(k),'V2_LEGACY_WINDOW_UNVERIFIED');
  // Never silently infer an official provider identity for a miss-only record.
  require(!k||!old.kickoff||old.kickoff===k,'V2_LEGACY_WINDOW_CONFLICT');
  require(!provider||!old.providerGameId||old.providerGameId===provider,'V2_LEGACY_WINDOW_CONFLICT');
  windows.set(e.gameId,{...old,kickoff:old.kickoff??k,providerGameId:old.providerGameId??provider});
 }
 return {events:l.events.map(e=>({eventId:e.id,gameId:e.gameId,windowVersion:1})),windows:[...windows.values()].sort((a,b)=>a.gameId.localeCompare(b.gameId))};
}
function pinBytes(bytes,pin){
 require(pin&&SHA.test(pin.sourceCommit)&&SHA.test(pin.blobSha)&&HASH.test(pin.sha256)&&Number.isSafeInteger(pin.byteLength),'V2_LEGACY_PIN_REQUIRED');
 require(bytes.length===pin.byteLength&&gitBlob(bytes)===pin.blobSha&&hash(bytes)===pin.sha256,'V2_LEGACY_BYTES_CHANGED');
}
export function makeLegacyPin(bytes,{sourceCommit,blobSha}){
 require(Buffer.isBuffer(bytes)&&SHA.test(sourceCommit)&&SHA.test(blobSha)&&gitBlob(bytes)===blobSha,'V2_LEGACY_BLOB_MISMATCH');
 rawLedger(bytes);return {sourceCommit,blobSha,sha256:hash(bytes),byteLength:bytes.length};
}
// Caller must establish authenticated immutable commit/blob readback first.
// Do not manufacture a pin from an untrusted candidate.
export function migrateLegacyLedger(bytes,pin){
 pinBytes(bytes,pin);const old=rawLedger(bytes);
 const out={schema:2,policy:'BETQ_SCHEDULED_MODEL_ONLY_V2',legacy:{...pin,bytesBase64:bytes.toString('base64'),index:legacyIndex(old)},bindings:[],windows:[],records:[],artifacts:{}};
 validateVersionedLedger(out,pin);return out;
}
function getLegacy(l,pin){
 require(l?.schema===2&&l.policy==='BETQ_SCHEDULED_MODEL_ONLY_V2'&&l.legacy&&typeof l.legacy.bytesBase64==='string'&&l.legacy.bytesBase64.length<=Math.ceil(LIMIT/3)*4,'V2_LEDGER_INVALID');
 const bytes=Buffer.from(l.legacy.bytesBase64,'base64');
 require(bytes.toString('base64')===l.legacy.bytesBase64,'V2_LEGACY_ENCODING_INVALID');
 pinBytes(bytes,pin);
 for(const field of ['sourceCommit','blobSha','sha256','byteLength'])require(l.legacy[field]===pin[field],'V2_LEGACY_PIN_CHANGED');
 const old=rawLedger(bytes);require(isDeepStrictEqual(l.legacy.index,legacyIndex(old)),'V2_LEGACY_INDEX_CHANGED');
 return old;
}
const key=(gameId,version)=>gameId+'|v'+version;
function validateBinding(b){
 require(b&&typeof b.slateKey==='string'&&/^[A-Za-z0-9_.:-]{1,100}$/.test(b.slateKey)&&SHA.test(b.releaseSha)&&HASH.test(b.manifestSha)&&instant(b.boundAt)&&instant(b.firstOpen)&&Date.parse(b.boundAt)<=Date.parse(b.firstOpen),'V2_RELEASE_BINDING_INVALID');
}
function validateWindow(w,previous,binding){
 const g=w.game,scope=gameScope(g?.gameId);
 require(w.gameId===g.gameId&&g.season===scope.season&&g.week===scope.week&&g.gameId===scope.season+'_'+String(scope.week).padStart(2,'0')+'_'+g.away+'_'+g.home&&typeof g.providerGameId==='string'&&g.providerGameId.length>0&&g.providerGameId.length<100&&instant(g.kickoff)&&typeof g.neutralSite==='boolean'&&g.final===false&&g.scheduleStatus==='SCHEDULED'&&g.summaryPhase==='PREGAME','V2_OFFICIAL_FIXTURE_INVALID');
 require(w.source?.url===officialWeeklyUrl(g.season,g.week)&&HASH.test(w.source.bodySha256)&&instant(w.source.observedAt)&&instant(w.admittedAt)&&Date.parse(w.source.observedAt)<=Date.parse(w.admittedAt)&&Date.parse(w.admittedAt)-Date.parse(w.source.observedAt)<5*MIN,'V2_OFFICIAL_SOURCE_UNVERIFIED');
 require(binding&&binding.slateKey===w.slateKey&&Date.parse(binding.boundAt)<=Date.parse(w.admittedAt)&&Date.parse(binding.firstOpen)<=Date.parse(g.kickoff)-90*MIN&&Date.parse(w.admittedAt)<Date.parse(g.kickoff)-45*MIN,'V2_WINDOW_OR_BINDING_INVALID');
 require(Number.isSafeInteger(w.windowVersion)&&w.windowVersion===(previous?previous.windowVersion+1:1)&&w.windowKey===key(w.gameId,w.windowVersion),'V2_WINDOW_VERSION_INVALID');
 if(previous){
  require(previous.providerGameId&&previous.providerGameId===g.providerGameId&&previous.kickoff&&previous.kickoff!==g.kickoff&&Date.parse(w.source.observedAt)<Date.parse(previous.kickoff)&&w.supersedes===key(w.gameId,previous.windowVersion),'V2_WINDOW_REVISION_UNVERIFIED');
 }else require(w.supersedes===null,'V2_WINDOW_REVISION_UNVERIFIED');
}
function registry(l,old){
 const bindings=new Map(),latest=new Map(),all=new Map();
 for(const b of l.bindings){validateBinding(b);require(!bindings.has(b.slateKey),'V2_RELEASE_BINDING_FROZEN');bindings.set(b.slateKey,b);}
 for(const w of legacyIndex(old).windows){const v={...w,legacy:true};latest.set(w.gameId,v);all.set(key(w.gameId,1),v);}
 for(const w of l.windows){
  const previous=latest.get(w.gameId);validateWindow(w,previous,bindings.get(w.slateKey));
  if(previous&&!previous.legacy)require(Date.parse(w.admittedAt)>=Date.parse(previous.admittedAt),'V2_REVISION_ORDER_INVALID');
  const v={...w,kickoff:w.game.kickoff,providerGameId:w.game.providerGameId,legacy:false};latest.set(w.gameId,v);all.set(w.windowKey,v);
 }
 return {bindings,latest,all};
}
function projectVersion(l,old,w,records){
 const events=w.legacy?old.events.filter(e=>e.gameId===w.gameId):[];
 return {schema:1,policy:{...LEDGER_POLICY},createdAt:old.createdAt,artifacts:{...old.artifacts,...l.artifacts},events:[...events,...records.map(r=>r.event)]};
}
export function validateVersionedLedger(l,pin){
 const old=getLegacy(l,pin);
 require(Buffer.byteLength(JSON.stringify(l))<=LIMIT,'V2_LEDGER_SIZE_INVALID');
 require(Array.isArray(l.bindings)&&Array.isArray(l.windows)&&Array.isArray(l.records)&&l.artifacts&&l.records.length+old.events.length<=20000,'V2_LEDGER_INVALID');
 require(Object.keys(l.artifacts).length+Object.keys(old.artifacts).length<=1000,'V2_ARTIFACT_LIMIT');
 for(const [k,v] of Object.entries(l.artifacts))require(receiptDigest(v)===k&&!Object.hasOwn(old.artifacts,k),'V2_ARTIFACT_CHANGED');
 const {bindings,all}=registry(l,old),seen=new Set(old.events.map(e=>e.id)),byWindow=new Map();
 for(const r of l.records){
  const {id,...body}=r,w=all.get(r.windowKey),e=r.event;
  require(w&&e&&e.gameId===w.gameId&&r.windowVersion===w.windowVersion&&r.windowKey===key(e.gameId,r.windowVersion)&&id===receiptDigest(body)&&!seen.has(id)&&!seen.has(e.id),'V2_RECORD_ID_INVALID');
  const b=bindings.get(r.slateKey);
  require(b&&r.releaseSha===b.releaseSha&&r.manifestSha===b.manifestSha&&instant(e.at)&&Date.parse(e.at)>=Date.parse(b.boundAt),'V2_RELEASE_BINDING_MISMATCH');
  const prior=byWindow.get(r.windowKey)??[],historical=w.legacy?old.events.filter(x=>x.gameId===w.gameId):[],events=[...historical,...prior.map(x=>x.event)];
  const previous=events.filter(x=>x.type!=='RUN'),has=type=>previous.some(x=>x.type===type);
  require(!prior.length||Date.parse(e.at)>=Date.parse(prior.at(-1).event.at),'V2_EVENT_ORDER_INVALID');
  if(w.legacy)require(['FINAL','RESULT_CONFLICT'].includes(e.type)&&has('CUSTODY'),'V2_LEGACY_WINDOW_FROZEN');
  else require(r.slateKey===w.slateKey&&Date.parse(e.at)>=Date.parse(w.admittedAt),'V2_WINDOW_BINDING_MISMATCH');
  if(['RESERVED','CAPTURED','CAPTURE_FAILED','CUSTODY'].includes(e.type)){
   // After an authenticated revision, old-window capture or custody cannot be admitted.
   const revision=l.windows.find(x=>x.supersedes===r.windowKey&&Date.parse(x.admittedAt)<=Date.parse(e.at));
   require(!revision,'V2_WINDOW_REVISED');
   require(!has('MISSED'),'V2_MISS_IMMUTABLE');
  }
  if(e.type==='RESERVED'){
   require(!has('RESERVED')&&!has('CUSTODY')&&e.payload.game.kickoff===w.kickoff&&e.payload.game.providerGameId===w.providerGameId,'V2_RESERVATION_INVALID');
  }
  if(e.type==='MISSED')require(!has('MISSED')&&!has('CUSTODY'),'V2_MISS_IMMUTABLE');
  if(e.type==='CAPTURE_FAILED')require(!has('CAPTURE_FAILED'),'V2_DUPLICATE_FAILURE');
  if(e.type==='CUSTODY'){
   require(instant(w.kickoff)&&Date.parse(e.at)<Date.parse(w.kickoff)-10*MIN,'V2_CUSTODY_DEADLINE_ELAPSED');
  }
  const projection=projectVersion(l,old,w,[...prior,r]);
  validateModelLedger(projection);seen.add(id);seen.add(e.id);byWindow.set(r.windowKey,[...prior,r]);
 }
 return l;
}
export function assertVersionedAppend(previous,next,pin){
 validateVersionedLedger(previous,pin);validateVersionedLedger(next,pin);
 require(isDeepStrictEqual(previous.legacy,next.legacy),'V2_LEGACY_BYTES_CHANGED');
 for(const name of ['bindings','windows','records'])require(next[name].length>=previous[name].length&&previous[name].every((v,i)=>isDeepStrictEqual(v,next[name][i])),'V2_HISTORY_CHANGED');
 require(Object.entries(previous.artifacts).every(([k,v])=>isDeepStrictEqual(v,next.artifacts[k])),'V2_HISTORY_CHANGED');
 // A revision cannot be inserted retrospectively to invalidate a prior accepted event.
 for(const w of next.windows.slice(previous.windows.length))for(const r of previous.records)if(r.windowKey===w.supersedes)require(Date.parse(w.admittedAt)>Date.parse(r.event.at),'V2_RETROACTIVE_REVISION');
 return next;
}
export function appendBinding(l,b,pin){const next=clone(l);next.bindings.push(clone(b));return assertVersionedAppend(l,next,pin);}
export function appendWindow(l,w,pin){const next=clone(l);next.windows.push(clone(w));return assertVersionedAppend(l,next,pin);}
export function appendWindowRecord(l,{windowKey,windowVersion,slateKey,releaseSha,manifestSha,event,artifacts={}},pin){
 const next=clone(l);
 for(const [k,v] of Object.entries(artifacts)){
  if(Object.hasOwn(next.artifacts,k))require(isDeepStrictEqual(next.artifacts[k],v),'V2_ARTIFACT_CHANGED');
  else if(!Object.hasOwn(JSON.parse(Buffer.from(next.legacy.bytesBase64,'base64')).artifacts,k))next.artifacts[k]=clone(v);
  else require(isDeepStrictEqual(JSON.parse(Buffer.from(next.legacy.bytesBase64,'base64')).artifacts[k],v),'V2_ARTIFACT_CHANGED');
 }
 const body={windowKey,windowVersion,slateKey,releaseSha,manifestSha,event:clone(event)};
 next.records.push({...body,id:receiptDigest(body)});return assertVersionedAppend(l,next,pin);
}
export function historicalLedgerBytes(l,pin){getLegacy(l,pin);return Buffer.from(l.legacy.bytesBase64,'base64');}
export function historicalEventIndex(l,pin){getLegacy(l,pin);return clone(l.legacy.index);}

// Source spans (JSON has already been validated). Compare the actual historical
// record/artefact value bytes, not just reserialized or canonical object hashes.
const ws=(t,i)=>{while(i<t.length&&/[\t\n\r ]/.test(t[i]))i++;return i;};
function stringEnd(t,i){require(t[i]==='"','V2_JSON_SPAN_INVALID');for(let j=i+1;j<t.length;j++){if(t[j]==='\\'){j++;continue;}if(t[j]==='"')return j+1;}fail('V2_JSON_SPAN_INVALID');}
function endValue(t,i){
 const start=ws(t,i),first=t[start];
 if(first==='"')return stringEnd(t,start);
 if(first==='{'||first==='['){
  const stack=[first==='{'?'}':']'];
  for(let j=start+1;j<t.length;j++){
   if(t[j]==='"'){j=stringEnd(t,j)-1;continue;}
   if(t[j]==='{'||t[j]==='[')stack.push(t[j]==='{'?'}':']');
   else if(t[j]==='}'||t[j]===']'){require(stack.pop()===t[j],'V2_JSON_SPAN_INVALID');if(!stack.length)return j+1;}
  }fail('V2_JSON_SPAN_INVALID');
 }
 let j=start;while(j<t.length&&!/[\t\n\r ,}\]]/.test(t[j]))j++;
 require(j>start,'V2_JSON_SPAN_INVALID');return j;
}
function spans(t,i,object){
 i=ws(t,i);require(t[i]===(object?'{':'['),'V2_JSON_SPAN_INVALID');i=ws(t,i+1);
 const out=object?new Map():[],close=object?'}':']';
 while(t[i]!==close){
  let key=null;
  if(object){const end=stringEnd(t,i);key=JSON.parse(t.slice(i,end));require(!out.has(key),'V2_JSON_DUPLICATE_KEY');i=ws(t,end);require(t[i]===':','V2_JSON_SPAN_INVALID');i=ws(t,i+1);}
  const end=endValue(t,i),range=[i,end];
  if(object)out.set(key,range);else out.push(range);
  i=ws(t,end);if(t[i]===close)break;require(t[i]===',','V2_JSON_SPAN_INVALID');i=ws(t,i+1);
 }
 return out;
}
function rawRecordSpans(bytes){
 const text=bytes.toString('utf8'),root=spans(text,0,true);
 require(root.has('events')&&root.has('artifacts'),'V2_JSON_SPAN_INVALID');
 const events=spans(text,root.get('events')[0],false).map(([a,b])=>Buffer.from(text.slice(a,b),'utf8'));
 const artifacts=new Map([...spans(text,root.get('artifacts')[0],true)].map(([k,[a,b]])=>[k,Buffer.from(text.slice(a,b),'utf8')]));
 return {events,artifacts};
}
// At cutover, a newer authenticated V1 head may have been appended over the
// weekend. Re-pin it only if every prior event and artifact is byte-identical.
export function verifyLegacyExtension(previousBytes,latestBytes){
 const previous=rawLedger(previousBytes),latest=rawLedger(latestBytes);
 assertLedgerAppend(previous,latest);
 const p=rawRecordSpans(previousBytes),n=rawRecordSpans(latestBytes);
 require(p.events.length===previous.events.length&&n.events.length===latest.events.length&&p.events.every((v,i)=>n.events[i]?.equals(v)),'V2_LEGACY_EVENT_BYTES_CHANGED');
 require(p.artifacts.size===Object.keys(previous.artifacts).length&&n.artifacts.size===Object.keys(latest.artifacts).length&&[...p.artifacts].every(([k,v])=>n.artifacts.get(k)?.equals(v)),'V2_LEGACY_ARTIFACT_BYTES_CHANGED');
 return {historicalEventsVerified:p.events.length,historicalArtifactsVerified:p.artifacts.size,newEvents:n.events.length-p.events.length};
}
// A new reader can consume V1 or V2. V1 is not auto-migrated or rewritten.
export function readLedgerVersion(bytes,pin){
 require(Buffer.isBuffer(bytes)&&bytes.length<=LIMIT,'V2_LEDGER_SIZE_INVALID');
 const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
 if(parsed.schema===1)return {schema:1,legacy:rawLedger(bytes),records:[]};
 validateVersionedLedger(parsed,pin);return {schema:2,legacy:getLegacy(parsed,pin),records:parsed.records,windows:parsed.windows,bindings:parsed.bindings};
}

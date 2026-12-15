import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {emptyModelLedger,validateModelLedger,ledgerEvent} from '../src/scheduled-model-ledger.mjs';
import {receiptDigest} from '../src/model-only-receipt.mjs';
import {makeLegacyPin,migrateLegacyLedger,validateVersionedLedger,assertVersionedAppend,appendBinding,appendWindow,appendWindowRecord,historicalLedgerBytes,historicalEventIndex,verifyLegacyExtension,readLedgerVersion} from '../src/model-ledger-v2.mjs';
const bytes=await readFile(new URL('./fixtures/p0-ledger-v1-migration-baseline.json',import.meta.url));
const sourceCommit='fadb291a1bf9c54995e82b400a3f9064943c7f02',blobSha='7cdec5d0decaa7e47edf9524c7a6e1caaddd1843';
const pin=makeLegacyPin(bytes,{sourceCommit,blobSha});
const original=JSON.parse(bytes.toString('utf8')),MIN=60000;
const hash=x=>createHash('sha256').update(x).digest('hex');
const git=x=>createHash('sha1').update('blob '+x.length+'\0').update(x).digest('hex');
const stamp=t=>new Date(t).toISOString();
const sha='a'.repeat(40),manifest='b'.repeat(64);
test('real authenticated V1 fixture is byte-identical and all 341 records map to v1',()=>{
 assert.equal(git(bytes),blobSha);assert.equal(bytes.length,325375);
 const v2=migrateLegacyLedger(bytes,pin);
 assert.equal(v2.legacy.sha256,hash(bytes));assert.ok(historicalLedgerBytes(v2,pin).equals(bytes));
 const idx=historicalEventIndex(v2,pin);
 assert.equal(idx.events.length,341);assert.equal(idx.windows.length,58);
 assert.ok(idx.events.every((r,i)=>r.windowVersion===1&&r.eventId===original.events[i].id&&r.gameId===original.events[i].gameId));
 assert.equal(original.events.filter(x=>x.type==='MISSED').length,42);
 assert.equal(original.events.filter(x=>x.type==='CUSTODY').length,15);
 assert.equal(Object.keys(original.artifacts).length,4);
 assert.equal(v2.records.length,0);
 console.log('P0_V1_MIGRATION_BASELINE_SHA256='+pin.sha256);
});
test('reserialization, pin drift, index alteration, and old-byte mutation fail closed',()=>{
 assert.throws(()=>migrateLegacyLedger(Buffer.from(JSON.stringify(original)),pin),/V2_LEGACY_BYTES_CHANGED/);
 const v2=migrateLegacyLedger(bytes,pin),altered=structuredClone(v2);
 altered.legacy.index.events[0].windowVersion=2;
 assert.throws(()=>validateVersionedLedger(altered,pin),/V2_LEGACY_INDEX_CHANGED/);
 const wrong=structuredClone(v2);wrong.legacy.bytesBase64=Buffer.concat([bytes,Buffer.from(' ')]).toString('base64');
 assert.throws(()=>validateVersionedLedger(wrong,pin),/V2_LEGACY_BYTES_CHANGED/);
 assert.throws(()=>validateVersionedLedger(v2,{...pin,sourceCommit:'0'.repeat(40)}),/V2_LEGACY_PIN_CHANGED/);
});
test('historical missed-only fixture is not promoted to official identity or reopened',()=>{
 const l=migrateLegacyLedger(bytes,pin),miss=original.events.find(e=>e.type==='MISSED');
 const mapped=l.legacy.index.windows.find(w=>w.gameId===miss.gameId);
 assert.equal(mapped.providerGameId,null);assert.equal(mapped.windowVersion,1);
 const bad=structuredClone(l);bad.legacy.index.events=bad.legacy.index.events.filter(x=>x.eventId!==miss.id);
 assert.throws(()=>assertVersionedAppend(l,bad,pin),/V2_LEGACY_INDEX_CHANGED/);
});
/* Use an existing, verified receipt only as an offline test vector; this
   does not publish a new historical forecast or fabricate a live observation. */
const res=original.events.find(x=>x.type==='RESERVED'&&original.events.some(e=>e.type==='CUSTODY'&&e.gameId===x.gameId));
const cap=original.events.find(e=>e.type==='CAPTURED'&&e.gameId===res.gameId);
const cust=original.events.find(e=>e.type==='CUSTODY'&&e.gameId===res.gameId);
const g=res.payload.game,K=Date.parse(g.kickoff);
const empty=Buffer.from(JSON.stringify(emptyModelLedger(Date.parse(original.createdAt)),null,2)+'\n');
const ep=makeLegacyPin(empty,{sourceCommit:'c'.repeat(40),blobSha:git(empty)});
const binding={slateKey:'offline-test',releaseSha:sha,manifestSha:manifest,boundAt:stamp(K-180*MIN),firstOpen:stamp(K-90*MIN)};
const window={gameId:g.gameId,windowVersion:1,windowKey:g.gameId+'|v1',game:g,source:res.payload.source,admittedAt:res.at,slateKey:binding.slateKey,supersedes:null};
const rinput=(e,extra={})=>({windowKey:window.windowKey,windowVersion:1,slateKey:binding.slateKey,releaseSha:sha,manifestSha:manifest,event:e,...extra});
function start(){return appendWindow(appendBinding(migrateLegacyLedger(empty,ep),binding,ep),window,ep);}
function captured(){
 let l=appendWindowRecord(start(),rinput(res),ep);
 const artifacts=Object.fromEntries([cap.payload.artifactKey,cap.payload.challengerKey].filter(Boolean).map(k=>[k,original.artifacts[k]]));
 return appendWindowRecord(l,rinput(cap,{artifacts}),ep);
}
function eventAt(e,at){const {id,...body}=e,b={...body,at,payload:{...e.payload,remoteObservedAt:at}};return {...b,id:receiptDigest(b)};}
test('new V2 records use existing receipt validation and strictly enforce K-10',()=>{
 const l=captured(),good=eventAt(cust,stamp(K-10*MIN-1));
 const next=appendWindowRecord(l,rinput(good),ep);assert.equal(next.records.at(-1).event.type,'CUSTODY');
 assert.throws(()=>appendWindowRecord(l,rinput(eventAt(cust,stamp(K-10*MIN))),ep),/V2_CUSTODY_DEADLINE_ELAPSED/);
 assert.throws(()=>appendWindowRecord(l,rinput(eventAt(cust,stamp(K-1))),ep),/V2_CUSTODY_DEADLINE_ELAPSED/);
 assert.throws(()=>appendWindowRecord(l,rinput(good,{releaseSha:'d'.repeat(40)}),ep),/V2_RELEASE_BINDING_MISMATCH/);
 assert.throws(()=>appendWindowRecord(next,rinput(good),ep),/V2_RECORD_ID_INVALID/);
});
test('binding frozen; old miss and record prefix cannot be modified',()=>{
 const l=start();
 assert.throws(()=>appendBinding(l,{...binding,releaseSha:'d'.repeat(40)},ep),/V2_RELEASE_BINDING_FROZEN/);
 const body={type:'MISSED',gameId:g.gameId,at:stamp(K-45*MIN+1),payload:{kickoff:g.kickoff,reason:'WINDOW_ELAPSED'}},miss={...body,id:receiptDigest(body)};
 const missed=appendWindowRecord(l,rinput(miss),ep);
 assert.throws(()=>appendWindowRecord(missed,rinput(res),ep),/V2_(EVENT_ORDER_INVALID|MISS_IMMUTABLE)/);
 const cut=structuredClone(missed);cut.records=[];
 assert.throws(()=>assertVersionedAppend(missed,cut,ep),/V2_HISTORY_CHANGED/);
});
test('verified flex creates a new version; prior window cannot capture after revision',()=>{
 const l=start(),at=stamp(Date.parse(window.admittedAt)+1000);
 const revised={...window,windowVersion:2,windowKey:g.gameId+'|v2',game:{...g,kickoff:stamp(K+60*MIN)},source:{...window.source,observedAt:at},admittedAt:at,supersedes:window.windowKey};
 const next=appendWindow(l,revised,ep);assert.equal(next.windows.length,2);
 const {id,...body}=res,b={...body,at,payload:{...body.payload,source:{...body.payload.source,observedAt:at}}};
 assert.throws(()=>appendWindowRecord(next,rinput({...b,id:receiptDigest(b)}),ep),/V2_WINDOW_REVISED/);
 assert.throws(()=>appendWindow(l,{...revised,game:{...revised.game,providerGameId:'wrong-provider'}},ep),/V2_WINDOW_REVISION_UNVERIFIED/);
 assert.throws(()=>appendWindow(l,{...revised,windowVersion:1},ep),/V2_WINDOW_VERSION_INVALID/);
});

test('cutover can re-pin a newer V1 ledger only after exact historical record verification',()=>{
 const newer=structuredClone(original),t=Date.parse(original.events.at(-1).at)+1000;
 ledgerEvent(newer,'RUN',null,{runKey:'999.1',failedWeeks:[],phase:'OFFLINE_TEST_ONLY'},t);
 const next=Buffer.from(JSON.stringify(newer,null,2)+'\n');
 assert.deepEqual(verifyLegacyExtension(bytes,next),{historicalEventsVerified:341,historicalArtifactsVerified:4,newEvents:1});
 const reserialized=Buffer.from(JSON.stringify(newer));
 validateModelLedger(JSON.parse(reserialized));
 assert.throws(()=>verifyLegacyExtension(bytes,reserialized),/V2_LEGACY_EVENT_BYTES_CHANGED/);
 const altered=Buffer.from(bytes.toString('utf8').replace('"type": "RUN"','"type":  "RUN"'));
 assert.deepEqual(JSON.parse(altered),original);
 assert.throws(()=>verifyLegacyExtension(bytes,altered),/V2_LEGACY_EVENT_BYTES_CHANGED/);
});
test('new read adapter accepts old schema without rewriting and requires an independent V2 pin',()=>{
 assert.equal(readLedgerVersion(bytes).schema,1);
 const v2=migrateLegacyLedger(bytes,pin),raw=Buffer.from(JSON.stringify(v2));
 assert.equal(readLedgerVersion(raw,pin).schema,2);
 assert.equal(readLedgerVersion(raw,pin).legacy.events.length,341);
 assert.throws(()=>readLedgerVersion(raw),/V2_LEGACY_PIN_REQUIRED/);
});

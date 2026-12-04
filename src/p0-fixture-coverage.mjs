/** Read-only derived fixture inventory, distinct from the immutable model-only evidence ledger. */
import {validateModelLedger} from './scheduled-model-ledger.mjs';
import {gameScope} from './on-demand-game.mjs';

const fail=s=>{throw Error('P0_COVERAGE_'+s);};
const validTime=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;
export function reconcileFixtureCoverage({receipts,ledger,season,weeks,asOf,sourceFailures=[]}){
 validateModelLedger(ledger);
 if(!Number.isInteger(season)||!Array.isArray(weeks)||!weeks.length||new Set(weeks).size!==weeks.length||weeks.some(w=>!Number.isInteger(w)||w<1||w>18)||!validTime(asOf)||!Array.isArray(receipts))fail('SCOPE_INVALID');
 const now=Date.parse(asOf),selected=new Map(),problems=[],weeksSeen=new Set(),providerIds=new Map();
 for(const receipt of receipts){
  if(receipt.season!==season||!weeks.includes(receipt.week)||!Array.isArray(receipt.games)||!validTime(receipt.observedAt)||Date.parse(receipt.observedAt)>now+1500)fail('RECEIPT_INVALID');
  if(weeksSeen.has(receipt.week))fail('DUPLICATE_WEEK');weeksSeen.add(receipt.week);
  for(const game of receipt.games){
   const id=game.gameId;
   const s=gameScope(id);
   if(s.season!==season||s.week!==receipt.week||id!==`${season}_${String(receipt.week).padStart(2,'0')}_${game.away}_${game.home}`||!validTime(game.kickoff)||typeof game.providerGameId!=='string'||!game.providerGameId)fail('FIXTURE_ID_INVALID');
   if(selected.has(id)||providerIds.has(game.providerGameId))fail('IDENTITY_COLLISION');
   selected.set(id,{game,receipt});providerIds.set(game.providerGameId,id);
  }
 }
 const ledgerById=new Map();
 // A later ledger may contain events that had not happened at the audit instant.
 for(const e of ledger.events)if(e.gameId&&Date.parse(e.at)<=now){
  if(!ledgerById.has(e.gameId))ledgerById.set(e.gameId,[]);
  ledgerById.get(e.gameId).push(e);
 }
 const rows=[];
 for(const [id,{game,receipt}] of selected){
  const ev=ledgerById.get(id)||[],one=t=>ev.find(e=>e.type===t),res=one('RESERVED'),cap=one('CAPTURED'),cust=one('CUSTODY'),failed=one('CAPTURE_FAILED'),missed=one('MISSED');
  const officialMs=Date.parse(game.kickoff),priorKickoff=res?.payload.game.kickoff??missed?.payload.kickoff??null;
  const revised=priorKickoff!==null&&priorKickoff!==game.kickoff;
  const deadline=officialMs-45*60000;
  let captureState='NOT_DUE',reason=null;
  if(cust){
    const linked=cap&&res&&cust.payload.captureId===cap.id&&cap.payload.reservationId===res.id&&
     cap.payload.record.response.fixture.providerGameId===game.providerGameId&&
     cap.payload.record.kickoff===game.kickoff&&Date.parse(cust.at)<officialMs&&Date.parse(cust.at)>=Date.parse(cap.at);
    captureState=linked?'CUSTODY_CONFIRMED':'FAILED_VERIFICATION';reason=linked?null:'IDENTITY_OR_CUSTODY_CONFLICT';
  }else if(cap){captureState='FAILED_VERIFICATION';reason='NO_CUSTODY';}
  else if(failed){captureState='FAILED_VERIFICATION';reason=failed.payload.reason??'CAPTURE_FAILED';}
  else if(missed){captureState='MISSED';reason=missed.payload.reason;}
  else if(res){captureState=now>=deadline?'MISSED':'RESERVED';reason=now>=deadline?'RESERVATION_WITHOUT_CUSTODY':null;}
  else if(now>=deadline){captureState='NO_ARCHIVE';reason='NO_LEDGER_EVENT';}
  // A changed kickoff cannot be silently admitted, even when a valid old custody exists.
  if(revised){captureState='FAILED_VERIFICATION';reason='KICKOFF_REVISED_REQUIRES_REVIEW';}
  const scheduleState=game.scheduleStatus==='CANCELED'?'VOID':revised?'WINDOW_REVISED':game.scheduleStatus==='POSTPONED'?'POSTPONED':'SCHEDULED';
  const eligible=scheduleState==='SCHEDULED'&&now>=deadline;
  const postPolicyEligible=eligible&&deadline>=Date.parse(ledger.createdAt);
  rows.push({gameId:id,providerGameId:game.providerGameId,ledgerGameId:ev.length?id:null,week:receipt.week,home:game.home,away:game.away,kickoff:game.kickoff,sourceObservedAt:receipt.observedAt,sourceBodySha256:receipt.sourceBodySha256??null,priorKickoff,scheduleState,captureState,reason,deadlinePassed:now>=deadline,eligible,postPolicyEligible,qualifiedCustody:eligible&&captureState==='CUSTODY_CONFIRMED'});
 }
 rows.sort((a,b)=>a.kickoff.localeCompare(b.kickoff)||a.gameId.localeCompare(b.gameId));
 const expected=rows.filter(x=>x.eligible),postPolicy=rows.filter(x=>x.postPolicyEligible),captured=postPolicy.filter(x=>x.qualifiedCustody);
 const missingWeeks=weeks.filter(x=>!weeksSeen.has(x));
 const inventoryComplete=missingWeeks.length===0&&!sourceFailures.length;
 const orphanLedger=[...ledgerById.keys()].filter(id=>{const {season:s,week:w}=gameScope(id);return s===season&&weeks.includes(w)&&!selected.has(id);});
 const sourceQualified=inventoryComplete&&rows.length>0&&orphanLedger.length===0;
 const unresolved=rows.filter(r=>r.deadlinePassed&&!r.qualifiedCustody&&r.scheduleState==='SCHEDULED');
 return {schema:1,policy:'P0_READ_ONLY_FIXTURE_INVENTORY_V1',season,weeks:[...weeks].sort((a,b)=>a-b),generatedAt:asOf,
  inventoryComplete:inventoryComplete&&orphanLedger.length===0,missingWeeks,sourceFailures,orphanLedger,
  expectedFixtures:rows.length,deadlinePassedEligible:expected.length,prePolicyEligible:expected.length-postPolicy.length,
  postPolicyEligible:postPolicy.length,custodyConfirmed:captured.length,
  captureCoverage:sourceQualified&&postPolicy.length>0?captured.length/postPolicy.length:null,
  coverageInterpretation:'CURRENT_OFFICIAL_OBSERVATION_ONLY_NOT_AS_OF_HISTORICAL_CERTIFICATION',
  noWagering:true,paidRequests:0,ledgerModified:false,rows,unresolved};
}

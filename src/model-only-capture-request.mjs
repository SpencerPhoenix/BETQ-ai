/** Fetch within the currently owned reservation only. Never schedules a job or writes a ledger. */
import {readBoundedText} from './integrity.mjs';
import {GAME_CARD_ORIGIN} from './model-only-receipt.mjs';
import {projectModelOnlyResponse} from './model-only-projection.mjs';
const TIMEOUT_MS=20_000,BACKOFF_MS=1_000;
const temporary=new Set([408,500,502,503,504]);
export async function requestReservedModel(gameId,{cutoff,expectedRelease,clock=Date.now,fetchImpl=fetch,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 if(typeof gameId!=='string'||!/^20\d\d_(0[1-9]|1[0-8])_[A-Z]{2,3}_[A-Z]{2,3}$/.test(gameId)||!Number.isFinite(cutoff))
  throw Error('GAME_CARD_INPUT_INVALID');
 for(let attempt=0;attempt<2;attempt++){
  const started=clock();
  if(started>=cutoff)throw Error('WINDOW_CLOSED');
  let response;
  try{
   response=await fetchImpl(GAME_CARD_ORIGIN+'/api/game-evaluation?gameId='+encodeURIComponent(gameId),{credentials:'omit',redirect:'error',headers:{Accept:'application/json'},signal:AbortSignal.timeout(Math.min(TIMEOUT_MS,cutoff-started))});
  }catch(e){
   if(attempt===0&&['TimeoutError','AbortError','TypeError'].includes(e?.name)&&clock()+BACKOFF_MS+TIMEOUT_MS<cutoff){await sleep(BACKOFF_MS);continue;}
   throw Error(['TimeoutError','AbortError'].includes(e?.name)?'GAME_CARD_TIMEOUT':'GAME_CARD_TRANSPORT_ERROR');
  }
  if(!response.ok){
   await response.body?.cancel().catch(()=>{});
   if(attempt===0&&temporary.has(response.status)&&!response.headers.has('retry-after')&&clock()+BACKOFF_MS+TIMEOUT_MS<cutoff){await sleep(BACKOFF_MS);continue;}
   throw Error(response.status===403?'GAME_CARD_FORBIDDEN':response.status===429?'GAME_CARD_RATE_LIMITED':'GAME_CARD_UPSTREAM_HTTP');
  }
  if(!response.headers.get('content-type')?.includes('application/json')){await response.body?.cancel().catch(()=>{});throw Error('GAME_CARD_NON_JSON');}
  if(expectedRelease&&(response.headers.get('x-betq-release-commit')!==expectedRelease.commit||
     response.headers.get('x-betq-challenger-sha256')!==expectedRelease.challengerCanonicalSha256)){
   await response.body?.cancel().catch(()=>{});throw Error('GAME_CARD_RELEASE_CHANGED');
  }
  let data;try{data=JSON.parse(await readBoundedText(response,100000));}catch{throw Error('GAME_CARD_INVALID_RESPONSE');}
  const received=clock();
  if(received>cutoff||received<started)throw Error('WINDOW_CLOSED');
  return {data:projectModelOnlyResponse(data),requestStartedAt:new Date(started).toISOString(),receivedAt:new Date(received).toISOString()};
 }
 throw Error('GAME_CARD_TRANSPORT_ERROR');
}
export function captureFailureReason(error){
 const known=['WINDOW_CLOSED','GAME_CARD_TIMEOUT','GAME_CARD_TRANSPORT_ERROR','GAME_CARD_FORBIDDEN','GAME_CARD_RATE_LIMITED','GAME_CARD_UPSTREAM_HTTP','GAME_CARD_NON_JSON','GAME_CARD_RELEASE_CHANGED','GAME_CARD_INVALID_RESPONSE','MODEL_ONLY_CAPTURE_INVALID'];
 return known.includes(error?.message)?error.message:'SOURCE_MODEL_OR_WINDOW_UNAVAILABLE';
}

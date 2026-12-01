/** Strictly bounded, no-odds final-source retries. No provisional result can bypass source agreement. */
import {readBoundedText} from './integrity.mjs';

const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
export async function retryUnavailableOfficialWeeks(reads,{season,createFeed,wait=delay,delayMs=700}={}){
 if(!Array.isArray(reads)||typeof createFeed!=='function'||!Number.isInteger(season))throw Error('FINAL_SOURCE_RETRY_ARGUMENTS');
 const failures=reads.filter(r=>!r.available);
 if(!failures.length)return {reads,attemptedWeeks:[],recoveredWeeks:[],stillUnavailableWeeks:[]};
 await wait(delayMs);
 const retryFeed=createFeed(),byWeek=new Map();
 for(const r of failures)byWeek.set(r.week,await retryFeed.getWeek(season,r.week));
 const updated=reads.map(r=>r.available?r:({...byWeek.get(r.week),week:r.week}));
 return {reads:updated,attemptedWeeks:failures.map(x=>x.week),recoveredWeeks:updated.filter(x=>x.available&&failures.some(y=>y.week===x.week)).map(x=>x.week),stillUnavailableWeeks:updated.filter(x=>!x.available).map(x=>x.week)};
}
export async function fetchFinalScheduleCsv(url,{fetchImpl=fetch,wait=delay,delayMs=700,maxBytes=12000000}={}){
 if(typeof url!=='string'||!url.startsWith('https://github.com/nflverse/nflverse-data/releases/download/schedules/'))throw Error('FINAL_SOURCE_URL_INVALID');
 let last='UNAVAILABLE';
 for(let attempt=1;attempt<=2;attempt++){
  try{
   const response=await fetchImpl(url,{credentials:'omit',signal:AbortSignal.timeout(15000)});
   if(!response.ok){last='HTTP_'+response.status;await response.body?.cancel().catch(()=>{});}
   else {
    const csv=await readBoundedText(response,maxBytes);
    return {available:true,csv,attempts:attempt,reason:null};
   }
  }catch(e){last=['TimeoutError','AbortError'].includes(e?.name)?'TIMEOUT':e?.message==='BODY_TOO_LARGE'?'BODY_TOO_LARGE':'FETCH_ERROR';}
  if(attempt===1&&last!=='BODY_TOO_LARGE')await wait(delayMs);
  else break;
 }
 return {available:false,csv:null,attempts:2,reason:last};
}

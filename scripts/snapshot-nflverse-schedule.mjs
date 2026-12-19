#!/usr/bin/env node
/** Read-only licensed nflverse schedules vintage; does not call NFL.com or any odds endpoint. */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {NFL_TEAMS,parseCsv} from '../src/nfl-elo.mjs';
import {validDay} from '../src/integrity.mjs';
import {assertSlotObservation,validateSlotMetadata,SLOT_METADATA_FIELDS} from '../ops/p0-cloud-recovery/slot-key.mjs';
export const SCHEDULE_URL='https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv';
const h=s=>createHash('sha256').update(s).digest('hex');
// This checks the current 32-team, 17-game regular-season format. It
// establishes structural coverage, not independent official-schedule truth.
const teams=new Set(Object.values(NFL_TEAMS));
export function validateRegularSeasonInventory(games,season){
 if(!Number.isInteger(season)||season<2021||season>2100||!Array.isArray(games)||games.length!==272)
  throw Error('P0_VINTAGE_SOURCE_INCOMPLETE');
 const ids=new Set(), appearances=new Map(), weeks=new Set(), counts=new Map();
 for(const game of games){
  const {gameId,week,away,home,sourceGameDate,sourceGameTime,sourceGameType}=game??{};
  if(!Number.isInteger(week)||week<1||week>18||!teams.has(away)||!teams.has(home)||away===home||
   gameId!==season+'_'+String(week).padStart(2,'0')+'_'+away+'_'+home||ids.has(gameId)||
   !validDay(sourceGameDate)||!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(sourceGameTime)||sourceGameType!=='REG')
   throw Error('P0_VINTAGE_SOURCE_IDENTITY_INVALID');
  ids.add(gameId);weeks.add(week);
  for(const team of [away,home]){
   const key=week+':'+team;
   if(appearances.has(key))throw Error('P0_VINTAGE_SOURCE_IDENTITY_INVALID');
   appearances.set(key,true);counts.set(team,(counts.get(team)??0)+1);
  }
 }
 if(weeks.size!==18||[...teams].some(team=>counts.get(team)!==17))throw Error('P0_VINTAGE_SOURCE_INCOMPLETE');
}
async function readSourceBytes(response,limit){
 if(Number(response.headers.get('content-length'))>limit||!response.body){
  await response.body?.cancel().catch(()=>{});throw Error('P0_VINTAGE_SOURCE_BODY_INVALID');
 }
 const reader=response.body.getReader(),parts=[];let size=0;
 try{
  for(;;){
   const {done,value}=await reader.read();if(done)break;
   size+=value.byteLength;if(size>limit)throw Error('P0_VINTAGE_SOURCE_BODY_INVALID');
   parts.push(value);
  }
  return Buffer.concat(parts,size);
 }catch(error){await reader.cancel().catch(()=>{});throw error;}
 finally{reader.releaseLock();}
}
export async function buildLicensedScheduleVintage({fetchImpl=fetch,clock=Date.now,season=null}={}){
 const now=new Date(clock());
 const year=season??(now.getUTCMonth()<3?now.getUTCFullYear()-1:now.getUTCFullYear());
 if(!Number.isInteger(year)||year<2020||year>2100)throw Error('P0_VINTAGE_SEASON_INVALID');
 const response=await fetchImpl(SCHEDULE_URL,{credentials:'omit',headers:{Accept:'text/csv'},signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error('P0_VINTAGE_SOURCE_HTTP_'+response.status);
 const bytes=await readSourceBytes(response,12000000);
 const body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
 const raw=parseCsv(body).filter(r=>Number(r.season)===year&&r.game_type==='REG');
 const games=raw.map(r=>({gameId:r.game_id,week:/^(?:[1-9]|1[0-8])$/.test(r.week)?Number(r.week):null,
  away:r.away_team,home:r.home_team,sourceGameDate:r.gameday,sourceGameTime:r.gametime,
  sourceClockTimezone:'NOT_VERIFIED',sourceKickoffUtc:'NOT_VERIFIED',location:r.location??null,sourceGameType:r.game_type}));
 validateRegularSeasonInventory(games,year);
 games.sort((a,b)=>a.week-b.week||a.gameId.localeCompare(b.gameId));
 const capturedAt=new Date(clock()).toISOString();
 return {schema:1,kind:'BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1',season:year,capturedAt,
  source:{url:SCHEDULE_URL,bodySha256:h(bytes),sourcePublishedAt:null,
   attribution:'nflverse/nflverse-data schedules, CC BY 4.0; maintained from Lee Sharpe nfldata',
   licenseUrl:'https://creativecommons.org/licenses/by/4.0/',rightsBeyondUpstreamGrantVerified:false},
  games,completeLeagueCoverageVerified:false,forecastReconstruction:false,paidRequests:0};
}
export async function writeLicensedScheduleVintage(dir,vintage,metadata=null){
 const slot=metadata?assertSlotObservation(metadata,vintage.capturedAt):null;
 if(slot&&vintage.season!==Number(slot.day.slice(0,4))-(Number(slot.day.slice(5,7))<3?1:0))throw Error('P0_VINTAGE_SEASON_INVALID');
 const path=resolve(dir);await mkdir(path,{recursive:true});
 const body=JSON.stringify(vintage,null,2)+'\n',digest=h(body);
 await writeFile(join(path,'schedule.json'),body,{flag:'wx'});
 await writeFile(join(path,'SHA256SUMS.txt'),digest+'  schedule.json\n',{flag:'wx'});
 const receipt={utcDay:slot?slot.day:vintage.capturedAt.slice(0,10),...(slot?{observationUtcDay:vintage.capturedAt.slice(0,10),...Object.fromEntries(SLOT_METADATA_FIELDS.map(k=>[k,metadata[k]]))}:{}),source:'nflverse',snapshotSha256:digest,upstreamBodySha256:vintage.source.bodySha256,
  sourceObservedAt:vintage.capturedAt,fixtureCount:vintage.games.length,qualifiedAsOfficial:false,paidRequests:0};
 await writeFile(join(path,'receipt.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
 return receipt;
}
async function main(){
 if(process.env.GITHUB_REF!=='refs/heads/main'||process.env.GITHUB_REPOSITORY!=='SpencerPhoenix/BETQ-ai')throw Error('P0_VINTAGE_RUN_SCOPE');
 const metadata=JSON.parse(process.env.P0_SLOT_METADATA||'null'),id=validateSlotMetadata(metadata),day=id.slot.day;
 const season=Number(day.slice(0,4))-(Number(day.slice(5,7))<3?1:0);
 const vintage=await buildLicensedScheduleVintage({season}),receipt=await writeLicensedScheduleVintage(process.env.P0_SNAPSHOT_DIR||'',vintage,metadata);
 console.log(JSON.stringify(receipt));
}
if(process.argv[1]?.endsWith('/snapshot-nflverse-schedule.mjs'))main().catch(e=>{console.error(/P0_VINTAGE_/.test(e.message)?e.message:'P0_VINTAGE_FAILED');process.exitCode=1});

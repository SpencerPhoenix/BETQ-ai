#!/usr/bin/env node
/** Read-only licensed nflverse schedules vintage; does not call NFL.com or any odds endpoint. */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {parseCsv} from '../src/nfl-elo.mjs';
import {readBoundedText} from '../src/integrity.mjs';
export const SCHEDULE_URL='https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv';
const h=s=>createHash('sha256').update(s).digest('hex');
export async function buildLicensedScheduleVintage({fetchImpl=fetch,clock=Date.now,season=null}={}){
 const year=season??(new Date(clock()).getUTCMonth()<3?new Date(clock()).getUTCFullYear()-1:new Date(clock()).getUTCFullYear());
 if(!Number.isInteger(year)||year<2020||year>2100)throw Error('P0_VINTAGE_SEASON_INVALID');
 const response=await fetchImpl(SCHEDULE_URL,{credentials:'omit',headers:{Accept:'text/csv'},signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error('P0_VINTAGE_SOURCE_HTTP_'+response.status);
 const body=await readBoundedText(response,12000000);
 const raw=parseCsv(body).filter(r=>Number(r.season)===year&&r.game_type==='REG');
 if(raw.length<100||raw.length>300)throw Error('P0_VINTAGE_SOURCE_INCOMPLETE');
 const ids=new Set(),games=[];
 for(const r of raw){
  if(!/^20\d{2}_(0[1-9]|1[0-8])_[A-Z]{2,3}_[A-Z]{2,3}$/.test(r.game_id)||ids.has(r.game_id)||
   !/^\d{4}-\d{2}-\d{2}$/.test(r.gameday)||!/^\d{2}:\d{2}$/.test(r.gametime||'')||
   !/^\d+$/.test(String(r.week))||Number(r.week)<1||Number(r.week)>18||!r.away_team||!r.home_team)
   throw Error('P0_VINTAGE_SOURCE_IDENTITY_INVALID');
  ids.add(r.game_id);
  games.push({gameId:r.game_id,week:Number(r.week),away:r.away_team,home:r.home_team,
   sourceGameDate:r.gameday,sourceGameTime:r.gametime,sourceClockTimezone:'NOT_VERIFIED',
   sourceKickoffUtc:'NOT_VERIFIED',location:r.location??null,sourceGameType:r.game_type});
 }
 games.sort((a,b)=>a.week-b.week||a.gameId.localeCompare(b.gameId));
 const capturedAt=new Date(clock()).toISOString();
 return {schema:1,kind:'BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1',season:year,capturedAt,
  source:{url:SCHEDULE_URL,bodySha256:h(body),sourcePublishedAt:null,
   attribution:'nflverse/nflverse-data schedules, CC BY 4.0; maintained from Lee Sharpe nfldata',
   licenseUrl:'https://creativecommons.org/licenses/by/4.0/',rightsBeyondUpstreamGrantVerified:false},
  games,completeLeagueCoverageVerified:false,forecastReconstruction:false,paidRequests:0};
}
export async function writeLicensedScheduleVintage(dir,vintage){
 const path=resolve(dir);await mkdir(path,{recursive:true});
 const body=JSON.stringify(vintage,null,2)+'\n',digest=h(body);
 await writeFile(join(path,'schedule.json'),body,{flag:'wx'});
 await writeFile(join(path,'SHA256SUMS.txt'),digest+'  schedule.json\n',{flag:'wx'});
 const receipt={utcDay:vintage.capturedAt.slice(0,10),source:'nflverse',snapshotSha256:digest,upstreamBodySha256:vintage.source.bodySha256,
  sourceObservedAt:vintage.capturedAt,fixtureCount:vintage.games.length,qualifiedAsOfficial:false,paidRequests:0};
 await writeFile(join(path,'receipt.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
 return receipt;
}
async function main(){
 if(process.env.GITHUB_REF!=='refs/heads/main'||process.env.GITHUB_REPOSITORY!=='SpencerPhoenix/BETQ-ai')throw Error('P0_VINTAGE_RUN_SCOPE');
 const vintage=await buildLicensedScheduleVintage(),receipt=await writeLicensedScheduleVintage(process.env.P0_SNAPSHOT_DIR||'',vintage);
 console.log(JSON.stringify(receipt));
}
if(process.argv[1]?.endsWith('/snapshot-nflverse-schedule.mjs'))main().catch(e=>{console.error(/P0_VINTAGE_/.test(e.message)?e.message:'P0_VINTAGE_FAILED');process.exitCode=1});

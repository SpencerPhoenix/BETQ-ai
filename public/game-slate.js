/* Separate from the frozen ledger, current odds and detailed matchup evaluation. */
(() => {
 const status=document.getElementById('slate-status'),list=document.getElementById('slate-rows'),button=document.getElementById('slate-refresh');
 const times=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
 function label(g){
  const kickoff=Date.parse(g.kickoff),expires=Date.parse(g.validUntil),p=g.homeWinProbability,now=Date.now();
  let call=g.reason==='DUPLICATE_OFFICIAL_FIXTURE'?'Conflicting fixture; no preview':'Preview unavailable';
  if(Number.isFinite(kickoff)&&kickoff<=now)call='Started or completed; no new preview';
  else if(Number.isFinite(p)&&p>=0&&p<=1&&Number.isFinite(expires)){
   if(now>=expires)call='Preview expired; refresh to check again';
   else if(p===.5)call='No outright lean (50/50)';
   else call=(p>.5?g.home:g.away)+' '+(100*Math.max(p,1-p)).toFixed(1)+'% to win';
  }
  return (Number.isFinite(kickoff)?times.format(kickoff)+' · ':'')+g.away+' at '+g.home+': '+call;
 }
 async function refresh(){
  button.disabled=true;status.textContent='Loading straight-up research previews…';list.replaceChildren();
  try{
   const response=await fetch('/api/upcoming-slate',{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(15000)});
   if(!response.ok)throw Error('unavailable');
   const result=await response.json();
   if(!Array.isArray(result.games)||!Array.isArray(result.failedWeeks)||result.durablyArchived!==false||result.providerCreditsUsed!==0)throw Error('unavailable');
   status.textContent=result.games.length?result.slateDate+' · '+result.games.length+' listed · Not archived. No spread picks.'+
    (result.failedWeeks.length?' Official schedule incomplete.':''):'No slate available from the official schedule. No forecasts invented.';
   for(const g of result.games){
    const li=document.createElement('li');li.textContent=label(g);list.append(li);
    const deadline=Math.min(Date.parse(g.kickoff),Date.parse(g.validUntil)||Infinity);
    if(Number.isFinite(deadline)&&deadline>Date.now()&&deadline-Date.now()<=300000)
     setTimeout(()=>{if(li.isConnected)li.textContent=label(g);},deadline-Date.now()+25);
   }
  }catch{status.textContent='Slate previews unavailable. The saved forecast record is separate.';}
  finally{button.disabled=false;}
 }
 button.addEventListener('click',refresh);void refresh();
})();

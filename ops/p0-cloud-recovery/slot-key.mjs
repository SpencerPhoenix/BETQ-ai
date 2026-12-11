// Canonical slot identity; does not assert GitHub's original intended cron occurrence.
export const SLOT_CRON='12 8 * * *';
const DAY_MS=86400000;
function requireSlot(ok,code){if(!ok)throw new Error(code);}
export function utcMillis(value){
  requireSlot(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value),'SLOT_INVALID_TIMESTAMP');
  const t=Date.parse(value);
  requireSlot(Number.isFinite(t)&&new Date(t).toISOString()===value.replace(/(\d{2}:\d{2}:\d{2})Z$/,'$1.000Z'),'SLOT_INVALID_TIMESTAMP');
  return t;
}
export function slotForDay(day){
  const key=day+'T08:12:00Z',start=utcMillis(key);
  return Object.freeze({key,day,start,grace:start+7200000,target:start+153*60000,cutoff:utcMillis(day+'T23:00:00Z'),next:start+DAY_MS});
}
export function slotForKey(key){
  requireSlot(typeof key==='string'&&/^\d{4}-\d{2}-\d{2}T08:12:00Z$/.test(key),'SLOT_KEY_INVALID');
  const s=slotForDay(key.slice(0,10));requireSlot(s.key===key,'SLOT_KEY_INVALID');return s;
}
export function latestSlotAt(ms){
  requireSlot(Number.isSafeInteger(ms)&&Math.abs(ms)<=8640000000000000,'SLOT_INVALID_TIMESTAMP');
  const today=slotForDay(new Date(ms).toISOString().slice(0,10));
  return ms>=today.start?today:slotForDay(new Date(today.start-DAY_MS).toISOString().slice(0,10));
}
export function identifyRunSlot({event,schedule='',runStartedAt,requestedSlotKey='',requestId=''}){
  const started=utcMillis(runStartedAt),s=latestSlotAt(started);
  if(event==='schedule'){
    requireSlot(schedule===SLOT_CRON,'SLOT_SCHEDULE_UNVERIFIED');
    requireSlot(!requestedSlotKey&&!requestId,'SLOT_PRIMARY_INPUTS_FORBIDDEN');
    return {slot:s,trigger:'primary',event,schedule,requestId:null,started};
  }
  requireSlot(event==='workflow_dispatch'&&!schedule,'SLOT_EVENT_UNVERIFIED');
  if(!requestedSlotKey&&!requestId)return {slot:s,trigger:'manual',event,schedule:null,requestId:null,started};
  requireSlot(typeof requestId==='string'&&/^[a-f0-9]{32}$/.test(requestId),'SLOT_REQUEST_ID_INVALID');
  const wanted=slotForKey(requestedSlotKey);
  requireSlot(wanted.key===s.key,'SLOT_REQUEST_MISMATCH');
  requireSlot(started>=s.grace&&started<s.cutoff,'SLOT_RECOVERY_OUTSIDE_WINDOW');
  // This is a requested recovery; the reconciler must match its own reservation before counting it as autonomous.
  return {slot:s,trigger:'recovery',event,schedule:null,requestId,started};
}
export function captureAllowed(s,now,trigger='manual'){
  requireSlot(Number.isSafeInteger(now),'SLOT_INVALID_TIMESTAMP');
  requireSlot(['primary','manual','recovery'].includes(trigger),'SLOT_TRIGGER_INVALID');
  return now>=s.start&&now<(trigger==='primary'?s.next:s.cutoff)&&latestSlotAt(now).key===s.key;
}
export function classifyPublication({slot,trigger,observedAt,completedAt,receiptVerified,autonomousReservationVerified=false}){
  if(receiptVerified!==true)return 'UNVERIFIED_PUBLICATION';
  const observed=utcMillis(observedAt),completed=utcMillis(completedAt);
  requireSlot(captureAllowed(slot,observed,trigger)&&completed>=observed,'SLOT_OBSERVATION_INVALID');
  if(trigger==='primary')return completed<=slot.grace?'ON_TIME_PRIMARY':completed>=slot.cutoff?'LATE_PRIMARY_AFTER_CUTOFF':'LATE_PRIMARY';
  if(trigger==='recovery'){
    requireSlot(observed>=slot.grace,'SLOT_RECOVERY_BEFORE_GRACE');
    if(autonomousReservationVerified!==true)return 'MANUAL_OR_UNVERIFIED_RECOVERY';
    return completed<=slot.target?'RECOVERED_BY_TARGET':'LATE_RECOVERED';
  }
  requireSlot(trigger==='manual','SLOT_TRIGGER_INVALID');return 'MANUAL';
}

// Canonical metadata is duplicated in the artifact and published receipt and
// independently matched to the exact GitHub run attempt. No fabricated times.
export function validateSlotMetadata(m){
 requireSlot(m&&Number.isSafeInteger(m.githubRunId)&&m.githubRunId>0&&Number.isSafeInteger(m.runAttempt)&&m.runAttempt>0,'SLOT_RUN_ID_INVALID');
 const identity=identifyRunSlot({event:m.eventName,schedule:m.schedule??'',runStartedAt:m.executionStartedAt,requestedSlotKey:m.trigger==='recovery'?m.slotKey:'',requestId:m.requestId??''});
 requireSlot(m.slotKey===identity.slot.key&&m.trigger===identity.trigger&&m.schedule===identity.schedule&&m.requestId===identity.requestId,'SLOT_METADATA_MISMATCH');
 return identity;
}
export const SLOT_METADATA_FIELDS=Object.freeze(['slotKey','trigger','eventName','schedule','requestId','executionStartedAt','githubRunId','runAttempt']);
export function assertSameSlotMetadata(a,b){
 requireSlot(SLOT_METADATA_FIELDS.every(k=>a?.[k]===b?.[k]),'SLOT_METADATA_MISMATCH');
 return validateSlotMetadata(a);
}
export function assertSlotObservation(m,observedAt){
 const id=validateSlotMetadata(m),observed=utcMillis(observedAt);
 requireSlot(observed>=id.started&&captureAllowed(id.slot,observed,id.trigger),'SLOT_OBSERVATION_INVALID');
 return id.slot;
}

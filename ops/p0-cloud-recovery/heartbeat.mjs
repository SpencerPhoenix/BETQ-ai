// External heartbeat transport; secret UUID URL is never returned or logged.
// Integration into the supervisor is gated; tests inject a mock transport.
export async function sendHeartbeat({url,fetchImpl=fetch,completed=false}){
 if(!completed)return {status:'HEARTBEAT_WITHHELD_INCOMPLETE_TICK'};
 if(typeof url!=='string'||url.length>120)return {status:'HEARTBEAT_SECRET_INVALID'};
 try{
  const u=new URL(url);
  if(u.origin!=='https://hc-ping.com'||u.username||u.password||u.search||u.hash||!/^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/?$/i.test(u.pathname))return {status:'HEARTBEAT_SECRET_INVALID'};
  const r=await fetchImpl(u.href,{method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(5000)});
  if(!r.ok)return {status:'HEARTBEAT_HTTP_FAILED'};
  return {status:'HEARTBEAT_SENT'};
 }catch{return {status:'HEARTBEAT_TRANSPORT_FAILED'};} // Never propagate error text, URL or request.
}

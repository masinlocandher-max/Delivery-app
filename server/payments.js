const crypto = require('node:crypto');
function settings() {
  const key=process.env.PAYMONGO_SECRET_KEY;
  const live=process.env.NODE_ENV==='production';
  if(!key || (live && !key.startsWith('sk_live_')) || !process.env.PAYMONGO_WEBHOOK_SECRET || !process.env.PUBLIC_URL) throw Object.assign(new Error('Online ordering is not open yet'),{status:503});
  const origin=new URL(process.env.PUBLIC_URL);
  if(live && origin.protocol!=='https:') throw Object.assign(new Error('Secure checkout is unavailable'),{status:503});
  return {key,live,origin:origin.origin};
}
async function request(path,body,reference) {
  const {key}=settings();
  const headers={Authorization:'Basic '+Buffer.from(key+':').toString('base64'),'Content-Type':'application/json'};
  if(reference)headers['Idempotency-Key']=reference;
  let res;
  try {res=await fetch('https://api.paymongo.com'+path,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});}
  catch {throw Object.assign(new Error('Payment provider temporarily unavailable'),{status:502});}
  if(!res.ok)throw Object.assign(new Error('Payment provider could not complete request'),{status:502});
  return (await res.json()).data;
}
async function create(reference,amount){
  if(process.env.HATID_ACCEPT_ORDERS!=='1')throw Object.assign(new Error('Online ordering is closed'),{status:503});
  const {origin}=settings();
  const returnUrl=origin+'/customer/?checkout='+encodeURIComponent(reference);
  const types=(process.env.PAYMONGO_METHODS||'qrph').split(',').map(s=>s.trim()).filter(Boolean);
  return request('/v2/checkout_sessions',{data:{attributes:{line_items:[{name:'Pahaliw order '+reference,amount,currency:'PHP',quantity:1}],payment_method_types:types,reference_number:reference,success_url:returnUrl,cancel_url:returnUrl}}},reference);
}
async function retrieve(id){return request('/v1/checkout_sessions/'+encodeURIComponent(id));}
function paid(session,checkout){
  const a=session?.attributes, live=process.env.PAYMONGO_SECRET_KEY?.startsWith('sk_live_');
  if(session?.id!==checkout.session_id||a?.reference_number!==checkout.reference||a?.livemode!==live)return null;
  const p=a.payments?.find(p=>p.attributes?.status==='paid'&&p.attributes?.amount===checkout.amount&&p.attributes?.currency==='PHP'&&p.attributes?.livemode===live&&!p.attributes?.disputed&&!(p.attributes?.refunds?.length));
  return p?.id||null;
}
function verify(raw,header){
  const secret=process.env.PAYMONGO_WEBHOOK_SECRET;
  if(!secret||!Buffer.isBuffer(raw)||typeof header!=='string')return false;
  const parts=Object.fromEntries(header.split(',').map(x=>x.trim().split('=')));
  if(!/^\d+$/.test(parts.t||'')||Math.abs(Date.now()/1000-Number(parts.t))>300)return false;
  const sig=parts[process.env.PAYMONGO_SECRET_KEY?.startsWith('sk_live_')?'li':'te'];
  if(!/^[a-f0-9]{64}$/i.test(sig||''))return false;
  const expected=crypto.createHmac('sha256',secret).update(parts.t+'.').update(raw).digest();
  return crypto.timingSafeEqual(expected,Buffer.from(sig,'hex'));
}
module.exports={settings,create,retrieve,paid,verify};

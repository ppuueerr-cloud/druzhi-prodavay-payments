// Standalone Google Apps Script. Only the owner should be able to edit this script.
// Script properties: BOOK_ID, P19_SECRET (the same random value as on Vercel).
const PLANS = {self:'Самостоятельно',mentor:'Интенсив',vip:'VIP с Валентином'};
const START = Date.parse('2027-01-19T00:00:00+03:00');
const FIRST = 9;
function doPost(event){
  let answer = {ok:false};
  try {
    const raw = event.postData.contents;
    if (raw.length > 12000) throw Error();
    const props = PropertiesService.getScriptProperties();
    const key = props.getProperty('P19_SECRET');
    const req = JSON.parse(raw);
    if (!key || key.length < 40 || typeof req.payload !== 'string' || typeof req.mac !== 'string') throw Error();
    const mac = Utilities.computeHmacSha256Signature(req.payload,key,Utilities.Charset.UTF_8)
      .map(n=>('0'+(n&255).toString(16)).slice(-2)).join('');
    if (req.mac.length !== mac.length) throw Error();
    let diff = 0;
    for(let i=0;i<mac.length;i++) diff |= req.mac.charCodeAt(i)^mac.charCodeAt(i);
    if (diff) throw Error();
    const b = JSON.parse(req.payload);
    if (!Number.isSafeInteger(b.ts) || Math.abs(Date.now()-b.ts)>90000 || !/^[a-f0-9]{32}$/.test(b.nonce)) throw Error();
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(3500)) throw Error();
    try {
      const cache = CacheService.getScriptCache();
      if (cache.get(b.nonce)) throw Error();
      cache.put(b.nonce,'1',200);
      answer = change_(b,props,cache);
      SpreadsheetApp.flush();
    } finally {lock.releaseLock()}
  } catch(e) {answer={ok:false}}
  return ContentService.createTextOutput(JSON.stringify(answer)).setMimeType(ContentService.MimeType.JSON);
}
function change_(b,props,cache){
  if (!/^P19-[A-F0-9]{12}$/.test(b.code)) throw Error();
  const id = 'o.'+b.code;
  const now=Date.now();
  let rec=JSON.parse(props.getProperty(id)||'null');
  if (b.action==='take'){
    if (b.create){
      if(!/^[a-f0-9]{32}$/.test(b.bucket)) throw Error();
      const bucket='limit.'+b.bucket;
      const n=Number(cache.get(bucket)||0);
      if(n>=12) return {ok:false,error:'limit'};
      cache.put(bucket,String(n+1),620);
    }
    if (!rec){
      if (!b.create) return {ok:false,error:'missing'};
      if (!Object.prototype.hasOwnProperty.call(PLANS,b.plan) ||
          !Number.isSafeInteger(b.price) || b.price<=0 || !/^[a-zA-Z0-9_.-]{1,48}$/.test(b.rev)) throw Error();
      rec={plan:b.plan,rub:b.price,at:now,rev:b.rev};
      render_(props,b.code,rec);
    }
    if (rec.until>now) return {ok:false,error:'busy'};
    rec.lease=b.nonce;rec.until=now+45000;
    props.setProperty(id,JSON.stringify(rec));
    return {ok:true,rec:rec};
  }
  if (b.action!=='put'||!rec||rec.lease!==b.lease||rec.until<now) throw Error();
  if (b.state){
    if (!/^[a-zA-Z0-9_-]{20,5200}$/.test(b.state)) throw Error();
    rec.state=b.state;
    if (b.status==='paid'&&!rec.refund) rec.paid=rec.paid||now;
    if (b.status==='refund') rec.refund=rec.refund||now;
  }
  if (!b.hold){delete rec.lease;delete rec.until}
  props.setProperty(id,JSON.stringify(rec));
  if (b.status==='paid'||b.status==='refund') render_(props,b.code,rec);
  return {ok:true};
}
function render_(props,code,rec){
  const sheet=SpreadsheetApp.openById(props.getProperty('BOOK_ID')).getSheetByName('Заявки');
  if(!sheet || sheet.getRange(8,2).getValue()!=='Код заявки' || sheet.getRange(8,9).getValue()!=='Доступ выдан') throw Error();
  // Locate by code on every change. Sorting the sheet must not change who gets access.
  const length=sheet.getMaxRows()-FIRST+1;
  const keys=sheet.getRange(FIRST,2,length,1).getValues().map(r=>r[0]);
  let pos=keys.indexOf(code);
  if(pos!==keys.lastIndexOf(code)) throw Error();
  if(pos<0){
    const access=sheet.getRange(FIRST,9,length,1).getValues();
    pos=keys.findIndex((v,i)=>!v&&access[i][0]!==true);
    if(pos<0)throw Error('capacity');
  }
  const status=rec.refund?'Возврат':rec.paid?'Оплачено':'Ожидает оплаты';
  const date=rec.paid&&!rec.refund?Math.max(rec.paid,rec.plan==='self'?0:START):0;
  // Moscow serial dates. Manual checkboxes in column I are never overwritten.
  const serial=t=>25569+(t+10800000)/86400000;
  const target=sheet.getRange(FIRST+pos,2,1,7);
  target.setValues([[code,serial(rec.at),PLANS[rec.plan],rec.rub,status,
    rec.paid?serial(rec.paid):'',date?Math.floor(serial(date)):'']]);
  target.setNumberFormats([['@','dd.mm.yyyy hh:mm','@','#,##0" ₽"','@','dd.mm.yyyy hh:mm','dd.mm.yyyy']]);
}
function checkSetup(){
  const p=PropertiesService.getScriptProperties();
  if ((p.getProperty('P19_SECRET')||'').length<40) throw Error('Укажите P19_SECRET');
  const sheet=SpreadsheetApp.openById(p.getProperty('BOOK_ID')).getSheetByName('Заявки');
  if(!sheet||sheet.getRange('B8').getValue()!=='Код заявки'||sheet.getRange('I8').getValue()!=='Доступ выдан')throw Error('Проверьте BOOK_ID');
  console.log('Лист заявок доступен');
}

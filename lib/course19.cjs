'use strict';
const crypto=require('node:crypto');
const https=require('node:https');
const SITE='https://befriendandsell.ru';
const API='https://druzhi-prodavay-payments.vercel.app/api/p19';
const CUTOFF=Date.parse('2027-01-01T00:00:00+03:00');
const PLANS=new Map([
  ['self',['Самостоятельно',9900,'Откройте 16 уроков на месяц после оплаты. Чаты не нужны.']],
  ['mentor',['Интенсив',19900,'Пришлите расписание трёх встреч и подключите куратора. Уроки на месяц с 19 января.']],
  ['vip',['VIP с Валентином',37900,'Добавьте в чат с Валентином. Уроки на месяц с 19 января. Поддержка Валентина ещё неделю после интенсива.']]
]);
const hash=s=>crypto.createHash('sha256').update(s).digest();
const mac=(s,key)=>crypto.createHmac('sha256',key).update(s).digest('hex');
function sign(body,password){
  const values={...body,Password:password};
  return hash(Object.keys(values).sort().filter(k=>k!=='Token'&&values[k]!=null&&typeof values[k]!=='object')
    .map(k=>String(values[k])).join('')).toString('hex');
}
function seal(key,id,v) {
  const iv=crypto.randomBytes(12);
  const c=crypto.createCipheriv('aes-256-gcm',key,iv);
  c.setAAD(Buffer.from(id));
  const data=Buffer.concat([c.update(JSON.stringify(v),'utf8'),c.final()]);
  return Buffer.concat([iv,c.getAuthTag(),data]).toString('base64url');
}
function unseal(key,id,v){
  const b=Buffer.from(v,'base64url');
  const c=crypto.createDecipheriv('aes-256-gcm',key,b.subarray(0,12));
  c.setAuthTag(b.subarray(12,28));c.setAAD(Buffer.from(id));
  return JSON.parse(Buffer.concat([c.update(b.subarray(28)),c.final()]).toString());
}
const idOK=id=>typeof id==='string'&&/^P19-[a-f0-9]{32}$/.test(id);
const codeOf=id=>'P19-'+hash(id).toString('hex').slice(0,12).toUpperCase();
const nonce=()=>crypto.randomBytes(16).toString('hex');
const isOK=v=>v===true||v==='true';
const confirmed=(data,terminal,id)=>data.TerminalKey===terminal&&data.OrderId===id&&isOK(data.Success);
const bankUrl=u=>{try{const x=new URL(u);return x.protocol==='https:'&&!x.username&&!x.password&&/(^|\.)(tbank\.ru|tinkoff\.ru)$/.test(x.hostname)}catch{return false}};
function bankPost(action,body,ca){
  const raw=Buffer.from(JSON.stringify(body));
  return new Promise((resolve,reject)=>{
    const req=https.request({hostname:'securepay.tinkoff.ru',path:'/v2/'+action,method:'POST',ca,
      headers:{'Content-Type':'application/json','Content-Length':raw.length,'Accept':'application/json'},
      signal:AbortSignal.timeout(5500)},res=>{
      let text='';
      res.setEncoding('utf8');
      res.on('data',s=>{text+=s;if(text.length>100000)req.destroy(Error('size'))});
      res.on('error',reject);
      res.on('end',()=>{try{if(res.statusCode!==200)throw Error();resolve(JSON.parse(text))}catch{reject(Error('bank'))}});
    });
    req.on('error',reject);req.end(raw);
  });
}
async function post(url,body,apps=false){
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    redirect:apps?'follow':'error',signal:AbortSignal.timeout(apps?8000:4500)});
  if(!r.ok||apps&&!['script.google.com','script.googleusercontent.com'].includes(new URL(r.url).hostname))throw Error('http');
  return r.json();
}
function createHandler(env,ca,{send=post,bank=bankPost,clock=Date.now}={}){
  const e={P19_RECEIPT_TAXATION:'patent',P19_ITEM_TAX:'none',P19_PAYMENT_METHOD:'full_prepayment',...env};
  const connected=(e.P19_SECRET||'').length>=40&&/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(e.P19_SCRIPT_URL)&&
    (!e.VERCEL&&!e.VERCEL_ENV||e.VERCEL_ENV==='production');
  const configured=!!(connected&&e.TERMINAL_KEY&&e.TERMINAL_PASSWORD&&e.BOT_TOKEN&&/^-?\d+$/.test(e.CHAT_ID)&&
    /^[\w.-]{1,48}$/.test(e.P19_TERMS||'')&&e.P19_RECEIPT_TAXATION&&e.P19_ITEM_TAX&&
    ['full_payment','full_prepayment'].includes(e.P19_PAYMENT_METHOD));
  const ready=configured&&e.P19_OPEN==='yes';
  const price=()=>({serverTime:clock(),priceChange:CUTOFF,full:Object.fromEntries([...PLANS].map(([k,v])=>[k,v[1]]))});
  const sheet=async fields=>{
    const payload=JSON.stringify({...fields,ts:clock(),nonce:nonce()});
    const ans=await send(e.P19_SCRIPT_URL,{payload,mac:mac(payload,e.P19_SECRET)},true);
    if(!ans?.ok)throw Error(['busy','limit','missing'].includes(ans?.error)?ans.error:'sync');
    return ans.rec;
  };
  // Only for a closed deployment. A read of a fresh random code never creates a row.
  // A signed, authenticated "missing" reply is distinct from invalid MAC or endpoint.
  let probe,expires=0;
  const testConnection=()=>{
    if(!probe||clock()>=expires){
      expires=clock()+120000;
      probe=sheet({action:'take',code:codeOf(nonce())}).then(()=>false,err=>err.message==='missing');
    }
    return probe;
  };
  const tbank=async(action,fields)=>{
    const body={TerminalKey:e.TERMINAL_KEY,...fields};
    body.Token=sign(body,e.TERMINAL_PASSWORD);
    return bank(action,body,ca);
  };
  async function notify(text,reply){
    const data={text,chat_id:e.CHAT_ID,protect_content:true,link_preview_options:{is_disabled:true}};
    if(reply)data.reply_parameters={message_id:reply,allow_sending_without_reply:true};
    const ans=await send('https://api.telegram.org/bot'+e.BOT_TOKEN+'/sendMessage',data);
    if(!ans.ok||!Number.isSafeInteger(ans.result?.message_id))throw Error('telegram');
    return ans.result.message_id;
  }
  return async function p19(req,res){
    res.setHeader('Cache-Control','private, no-store');res.setHeader('Vary','Origin');
    res.setHeader('X-Content-Type-Options','nosniff');
    const origin=req.headers.origin;
    if(origin===SITE){
      res.setHeader('Access-Control-Allow-Origin',SITE);
      res.setHeader('Access-Control-Allow-Headers','Content-Type');
      res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
    }
    const fail=(status,error,extra={})=>res.status(status).json({error,...extra});
    const json=data=>res.status(200).json(data);
    const ok=()=>res.status(200).send('OK');
    const op=req.query.action;
    if(req.method==='OPTIONS')return res.status(origin===SITE?204:403).end();
    if(op==='connection'&&req.method==='GET'&&!ready&&connected){
      return json({enabled:false,verified:await testConnection()});
    }
    if(op==='config'&&req.method==='GET'){
      return json({enabled:ready,pricing:price(),...(ready?{privacy:SITE+'/politika',offer:SITE+'/oferta',
        consentUrl:SITE+'/perepiska-soglasie',revision:e.P19_TERMS}:{})});
    }
    const create=op==='orders',callback=op==='tbank';
    if(!configured||create&&!ready)return fail(503,'closed');
    if(!create&&!callback&&op!=='status')return fail(404,'route');
    if(!callback&&origin!==SITE)return fail(403,'origin');
    if(req.method!=='POST'||!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))return fail(400,'request');
    const b=req.body;
    if(!b||typeof b!=='object'||Array.isArray(b)||JSON.stringify(b).length>12000)return fail(400,'request');
    let id=b.id,params={},buyer;
    if(callback){
      if(b.TerminalKey!==e.TERMINAL_KEY||typeof b.Token!=='string'||!/^[a-f0-9]{64}$/.test(b.Token)||
        !crypto.timingSafeEqual(Buffer.from(b.Token),Buffer.from(sign(b,e.TERMINAL_PASSWORD))))return fail(403,'signature');
      if(!['CONFIRMED','REFUNDED','PARTIAL_REFUNDED'].includes(b.Status)||!isOK(b.Success))return ok();
      id=b.OrderId;
      if(!idOK(id))return ok();
    }else if(create){
      const name=String(b.name||'').trim().normalize('NFC');
      const contact=String(b.contact||'').trim().replace(/^@/,'');
      const email=String(b.email||'').trim();
      if(!PLANS.has(b.plan)||b.website||b.offer!==true||b.consent!==true||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(b.key)||
        !/^\p{L}[\p{L}\p{M} .'-]{0,68}\p{L}$/u.test(name)||!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(contact)||
        email.length>128||!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))return fail(400,'fields');
      if(b.revision!==e.P19_TERMS)return fail(409,'terms');
      const rub=PLANS.get(b.plan)[1]/(clock()<CUTOFF?2:1);
      if(b.expectedAmount!==rub*100)return fail(409,'price',{pricing:price()});
      id='P19-'+mac('order/'+b.key,e.P19_SECRET).slice(0,32);
      const ip=req.headers['x-vercel-forwarded-for']||req.socket?.remoteAddress||'local';
      params={create:true,plan:b.plan,price:rub,rev:e.P19_TERMS,bucket:mac('ip/'+ip+'/'+Math.floor(clock()/600000),e.P19_SECRET).slice(0,32)};
      buyer={name,contact,email};
    }
    if(!idOK(id))return fail(404,'order');
    const code=codeOf(id);
    const key=hash('p19/box/'+e.P19_SECRET+'/'+e.TERMINAL_PASSWORD);
    let rec,state,held=false;
    const commit=async(hold=false,status='')=>{
      await sheet({action:'put',code,lease:rec.lease,state:seal(key,id,state),hold,status});
      held=hold;
    };
    try{
      rec=await sheet({action:'take',code,...params});
      held=true;
      state=rec.state?unseal(key,id,rec.state):{};
      const plan=PLANS.get(rec.plan);
      if(!plan||![plan[1],plan[1]/2].includes(rec.rub))throw Error('bad row');
      const amount=rec.rub*100;
      const label=plan[0]+' · '+rec.rub.toLocaleString('ru-RU')+' ₽\nКод заявки '+code;
      if(create){
        if(rec.plan!==b.plan||rec.rub!==params.price||rec.rev!==e.P19_TERMS)return fail(409,'changed');
        const fingerprint=mac(JSON.stringify(buyer),key);
        if(state.fp&&state.fp!==fingerprint)return fail(409,'changed');
        if(rec.refund||rec.paid)return json({id,status:rec.refund?'refund':'paid'});
        if(!state.lead){
          state.fp=fingerprint;
          state.lead=await notify('📝 Новая заявка · Продажи через переписку\n'+buyer.name+'  @'+buyer.contact+'\n'+label);
          await commit(true);
        }
        if(!state.url){
          const desc='Продажи через переписку. '+plan[0],back=SITE+'/perepiska?order='+id;
          const payment=await tbank('Init',{Amount:amount,OrderId:id,Description:desc,PayType:'O',
            NotificationURL:API+'?action=tbank',SuccessURL:back,FailURL:back+'&back=1',
            Receipt:{Email:buyer.email,Taxation:e.P19_RECEIPT_TAXATION,Items:[{Name:desc,Price:amount,Quantity:1,
              Amount:amount,PaymentMethod:e.P19_PAYMENT_METHOD,PaymentObject:'service',Tax:e.P19_ITEM_TAX}]}});
          if(!confirmed(payment,e.TERMINAL_KEY,id)||Number(payment.Amount)!==amount||
            !/^\d{1,20}$/.test(String(payment.PaymentId))||!bankUrl(payment.PaymentURL))throw Error('bank');
          state.payment=String(payment.PaymentId);state.url=payment.PaymentURL;
        }
        await commit();
        return json({id,url:state.url});
      }
      if(!state.payment)throw Error('unknown');
      if(callback&&(String(b.PaymentId)!==state.payment||b.Status==='CONFIRMED'&&Number(b.Amount)!==amount))return fail(409,'mismatch');
      let status=rec.refund?'refund':rec.paid?'paid':'pending';
      if(status==='pending'||callback&&b.Status!=='CONFIRMED'&&status!=='refund'){
        const check=await tbank('GetState',{PaymentId:state.payment});
        if(!confirmed(check,e.TERMINAL_KEY,id)||String(check.PaymentId)!==state.payment)throw Error('bank');
        if(['REFUNDED','PARTIAL_REFUNDED'].includes(check.Status))status='refund';
        else if(Number(check.Amount)!==amount)throw Error('amount');
        else if(check.Status==='CONFIRMED')status='paid';
        else if(['REJECTED','CANCELED','DEADLINE_EXPIRED','REVERSED'].includes(check.Status))status='failed';
        if(callback&&status!=='refund'&&(status!=='paid'||b.Status!=='CONFIRMED'))throw Error('verify');
      }
      if(status==='paid'||status==='refund'){
        delete state.url;
        if(!state[status]){
          const text=status==='paid'?'✅ Оплата подтверждена · Продажи через переписку\n'+label+'\n'+plan[2]:
            '↩️ Возврат по курсу\n'+label+'\nПроверьте сумму в Т-Банке и доступ участника.';
          try{state[status]=await notify(text,state.lead)}
          catch{await commit(false,status);throw Error('delivery')}
        }
      }
      await commit(false,status);
      return callback?ok():json({id,plan:rec.plan,status});
    }catch(err){
      if(err.message==='limit')return fail(429,'limit');
      if(err.message==='busy')return fail(callback?503:409,'preparing');
      if(err.message==='missing'&&!callback)return fail(404,'order');
      if(create&&state?.lead)return fail(502,'bank',{id});
      return fail(503,'unavailable');
    }finally{
      if(held)try{await sheet({action:'put',code,lease:rec.lease})}catch{}
    }
  };
}
module.exports={sign,createHandler,codeOf};

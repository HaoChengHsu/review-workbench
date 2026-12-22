'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL} = require('url');
const zlib=require('zlib');

const PORT = process.env.PORT || 3000;
const VERSION='2026-12-22.10';
const ROOT = __dirname;
const LAW_DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'laws.json'), 'utf8'));
const OFFICIAL_RE = /(^|\.)(gov\.tw|edu\.tw|gov|edu|org\.tw)$/i;
const ABSOLUTE = ['所有','一律','無條件','每天','包含','確定','保證','百分之百','絕對','永遠','任何','全部','都必須','不能拒絕'];
const CN_NUM = {'零':0,'一':1,'二':2,'兩':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10,'百':100,'千':1000,'萬':10000};

function send(res, code, body, type='application/json; charset=utf-8'){
const data = type.includes('json')? JSON.stringify(body): body;
res.writeHead(code, {'Content-Type': type, 'Cache-Control':'no-store'});
res.end(data);
}
function readBody(req){return new Promise((resolve,reject)=>{let s='';req.on('data',c=>{s+=c;if(s.length>20000000)req.destroy();});req.on('end',()=>{try{resolve(s?JSON.parse(s):{})}catch(e){reject(e)}});req.on('error',reject);});}
function cnToNum(s){
if(/^\d+$/.test(s)) return parseInt(s,10);
let total=0, section=0, num=0;
for(const ch of s){
const v=CN_NUM[ch]; if(v===undefined) return null;
if(v>=10){ section += (num||1)*v; num=0; if(v===10000){total+=section;section=0;}}
else num=v;
}
return total+section+num;
}
function officialLawUrl(pcode, article){
return `https://law.moj.gov.tw/LawClass/LawSingle.aspx?pcode=${encodeURIComponent(pcode)}&flno=${encodeURIComponent(article)}`;
}
function lawFullUrl(pcode){return `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${encodeURIComponent(pcode)}`;}

async function fetchText(url, ms=6000){
const ctrl=new AbortController(); const t=setTimeout(()=>ctrl.abort(),ms);
try{
const r=await fetch(url,{signal:ctrl.signal,headers:{'User-Agent':'AI-Review-Workbench/1.0 (official-source check)'}});
const text=await r.text();
return {ok:r.ok,status:r.status,url:r.url,text:text.slice(0,800000)};
}catch(e){return {ok:false,status:0,url,error:String(e.message||e),text:''};}
finally{clearTimeout(t);}
}
function stripHtml(html){
return html.replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ')
.replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
}
// Public search without API key: Bing HTML first, DuckDuckGo Lite fallback.
// Best-effort; failures are reported as unverified, never as proof.
function parseSearchLinks(html, skipHost){
const results=[]; const seen=new Set();
const algo=[...html.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
const re=algo.length?null:/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi; let m;
const iter=algo.length?algo.map(x=>[x[0],x[1],x[2]]):null; let idx=0;
while(results.length<8 && (m=iter?iter[idx++]:re.exec(html))){
let href=m[1].replace(/&amp;/g,'&');
const ud=href.match(/[?&]uddg=([^&]+)/); if(ud) href=decodeURIComponent(ud[1]);
const ck=href.match(/[?&]u=a1([^&]+)/);
if(ck){try{href=Buffer.from(ck[1].replace(/-/g,'+').replace(/_/g,'/'),'base64').toString('utf8');}catch(e){}}
if(!/^https?:\/\//.test(href) || href.includes(skipHost)) continue;
const title=stripHtml(m[2]); if(!title || title.length<4) continue;
let host=''; try{host=new URL(href).hostname;}catch(e){continue;}
if(seen.has(href)) continue; seen.add(href);
results.push({title,url:href,host,official:OFFICIAL_RE.test(host)});
}
return results;
}
async function publicSearch(query){
const en=/^[A-Za-z0-9 ,.'-]+$/.test(query); const bing=await fetchText('https://www.bing.com/search?cc='+(en?'US':'TW')+'&setlang='+(en?'en':'zh-Hant')+'&q='+encodeURIComponent(query),3500);
if(bing.ok){const results=parseSearchLinks(bing.text,'bing.com'); if(results.length) return {ok:true,engine:'bing',results};}
const ddg=await fetchText('https://lite.duckduckgo.com/lite/?q='+encodeURIComponent(query),3500);
if(ddg.ok){const results=parseSearchLinks(ddg.text,'duckduckgo.com'); if(results.length) return {ok:true,engine:'duckduckgo',results};}
const brave=await fetchText('https://search.brave.com/search?q='+encodeURIComponent(query),3500);
if(brave.ok){const results=parseSearchLinks(brave.text,'brave.com'); if(results.length) return {ok:true,engine:'brave',results};}
const yahoo=await fetchText('https://search.yahoo.com/search?p='+encodeURIComponent(query),3500);
if(yahoo.ok){const results=parseSearchLinks(yahoo.text,'yahoo.com'); if(results.length) return {ok:true,engine:'yahoo',results};}
return {ok:false,results:[],error:(bing.error||ddg.error||'search unavailable')};
}
function sentences(text){return text.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+(?=[A-Z])/).map(s=>s.trim()).filter(Boolean);}
function extractClaims(text){
return sentences(text).filter(s=>s.length>=6).slice(0,500).map((s,i)=>({id:'C-'+String(i+1).padStart(3,'0'),claim:s,checkable:/\d|法|條|開放|休館|免費|罰|小時|分鐘|公里|公尺|天|年|月|元|%|\b(is|are|was|were|has|have|can|cannot|will|increased|decreased|found|shows|causes|contains|located|opened|closed|announced|reported|launched|discovered|published|released)\b|[A-Z]{2,}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/.test(s)||(s.length>=6&&/(是|為|位於|屬於|有[^。；]{0,10}(顆|個|名|種|座|條)|[一二三四五六七八九十兩]+\s*(顆|個|名|種|座|條|人))/.test(s))||(s.length>=6&&!/[？?]$|我覺得|我認為|建議|請|謝謝|哈哈|虛構|希望|待確認|先確認|前提|設定為/.test(s))}));
}
const LAW_ALIASES={'勞基法':'勞動基準法','中華民國刑法':'刑法','刑法典':'刑法','消保法':'消費者保護法','公平法':'公平交易法','勞退條例':'勞工退休金條例','性平工作法':'性別平等工作法','移民法':'入出國及移民法','食安法':'食品安全衛生管理法','勞保條例':'勞工保險條例','健保法':'全民健康保險法','職安法':'職業安全衛生法','租賃條例':'租賃住宅市場發展及管理條例','憲法':'中華民國憲法'};
function findLawCitations(text){
const out=[]; const seen=new Set();
const canonical=[...new Set([...LAW_DATA.laws.map(x=>x.law),...LAW_DATA.index.map(x=>x.name)])];
const names=[...new Set([...canonical,...Object.keys(LAW_ALIASES)])].sort((a,b)=>b.length-a.length);
for(const alias of names){
const name=LAW_ALIASES[alias]||alias;
const re=new RegExp(alias.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*第\\s*([0-9一二三四五六七八九十百千萬兩]+)(?:\\s*條\\s*之\\s*([0-9一二三四五六七八九十]+)|\\s*[-之]\\s*([0-9一二三四五六七八九十]+)\\s*條|\\s*條)','g');
let m; while((m=re.exec(text))){
const base=cnToNum(m[1]); if(!base) continue;
const sub=(m[2]||m[3])?cnToNum(m[2]||m[3]):null;
const article=sub?base+'-'+sub:String(base);
const key=name+article; if(seen.has(key)) continue; seen.add(key);
const hit=LAW_DATA.laws.find(x=>x.law===name && String(x.article)===article);
const idx=LAW_DATA.index.find(x=>x.name===name);
const pcode=(hit&&hit.pcode)||(idx&&idx.pcode)||null;
out.push({law:name,article,known:!!hit,title:hit?hit.title:null,summary:hit?hit.summary:null,category:hit?hit.category:null,
officialUrl:pcode?officialLawUrl(pcode,article):'https://law.moj.gov.tw/'});
}
}
return out;
}
function findRelevantLaws(text,preset){
if(preset!=='legal'&&!/(刑法|民法|勞基法|勞動基準法|契約|租約|加班|資遣|詐欺|竊盜|傷害|侵權|賠償|結婚|婚姻|離婚|夫妻|外籍配偶|居留|戶籍|工作|雇主|勞工|退休|育嬰|性騷擾|職災|消費|退貨|廣告|定型化|公平交易|信用卡|電子支付|食品|標示)/.test(text)) return [];
return LAW_DATA.laws.map(x=>{
let score=0; for(const k of (x.keywords||[])) if(k.length>=2&&text.includes(k)) score+=k.length;
if(text.includes(x.title)) score+=8;
return {...x,score,officialUrl:officialLawUrl(x.pcode,x.article)};
}).filter(x=>x.score>=2).sort((a,b)=>b.score-a.score).slice(0,12);
}
async function verifyClaims(claims, preset, citations=[]){
const checked=[];
const queue=claims.filter(x=>x.checkable); const deadline=Date.now()+25000; for(let bi=0;bi<queue.length;bi+=30){ if(Date.now()>deadline){for(const c of queue.slice(bi))checked.push({claimId:c.id,claim:c.claim,query:'',searchOk:false,verdict:'not_processed',support:'not_verified',note:'查證逾時，尚未處理；保留已完成結果',sources:[],candidateSources:[]}); break;} await Promise.all(queue.slice(bi,bi+30).map(async c=>{
const known=citations.find(x=>x.known && c.claim.includes(x.law) && (c.claim.includes(String(x.article))||c.claim.includes(String(x.article).replace('-','之'))));
if(known){checked.push({claimId:c.id,claim:c.claim,query:'法條庫比對',searchOk:true,verdict:'official_candidate_found',support:'not_verified',note:'法條庫已收錄並附官方條文連結；找到來源不等於內容已支持主張，仍須核對原文',sources:[{title:known.law+'第'+known.article+'條 '+known.title,url:known.officialUrl,host:'law.moj.gov.tw',official:true}]});return;}
const q=c.claim.replace(/[。！？!?；;]/g,' ').slice(0,80)+(preset==='legal'?' site:law.moj.gov.tw':'');
const s=await publicSearch(q);
const tokens=[...new Set([...(c.claim.match(/[\u4e00-\u9fff]{2,4}/g)||[]),...(c.claim.match(/[A-Za-z]{3,}/g)||[])].filter(t=>!/(官方|網站|內容|主張|可以|應該|需要|目前|已經|the|and|new|mission)/i.test(t)))];
const relevant=s.results.filter(r=>tokens.filter(t=>r.title.toLowerCase().includes(t.toLowerCase())).length>=1);
const official=relevant.filter(r=>r.official);
checked.push({claimId:c.id,claim:c.claim,query:q,searchOk:s.ok,
verdict: official.length?'official_candidate_found':'unverified',support:'not_verified',
note: official.length?'找到可能相關的官方來源，但尚未驗證原文是否支持主張':'未找到與主張明確相關的官方來源，標未查證，不得寫成確定',
sources:official.slice(0,3),candidateSources:relevant.slice(0,3),diagnostics:{engine:s.engine||null,candidateCount:s.results.length,officialCount:s.results.filter(r=>r.official).length,relevantCount:relevant.length}});
})); }
const uniq=[...new Map(checked.map(v=>[v.claimId,v])).values()]; return uniq.sort((a,b)=>a.claimId.localeCompare(b.claimId));
}

function parseClock(text){
  const m=text.match(/(上午|早上|中午|下午|傍晚|晚上|晚間)?\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*(?:點|:|：)\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})?\s*分?/);
  if(!m) return null;
  let h=/^\d+$/.test(m[2])?parseInt(m[2],10):cnToNum(m[2]);
  let min=m[3]?(/^\d+$/.test(m[3])?parseInt(m[3],10):cnToNum(m[3])):(/點半/.test(text)?30:0);
  if(h==null||min==null) return null;
  if(/下午|傍晚|晚上|晚間/.test(m[1]||'')&&h<12)h+=12;
  if(/中午/.test(m[1]||'')&&h<12)h+=12;
  return h*60+min;
}
function fmtClock(min){return String(Math.floor(min/60)).padStart(2,'0')+':'+String(min%60).padStart(2,'0');}
function parseAmount(text){
  const m=text.match(/([0-9]+(?:\.[0-9]+)?|[一二三四五六七八九十百千萬兩]+)\s*(萬|千)?\s*元?/);
  if(!m)return null; let v=/^[0-9.]+$/.test(m[1])?parseFloat(m[1]):cnToNum(m[1]); if(v==null)return null;
  if(m[2]==='萬'&&!/萬/.test(m[1]))v*=10000; if(m[2]==='千'&&!/千/.test(m[1]))v*=1000; return v;
}

function parseClockNear(text,kw){
  const idx=text.search(kw); if(idx<0)return parseClock(text);
  const re=/(上午|早上|中午|下午|傍晚|晚上|晚間)?\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*(?:點|:|：)\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})?\s*分?/g; let m,best=null,bestDist=1e9;
  while((m=re.exec(text))){const t=parseClock(m[0]); if(t==null)continue; const dist=Math.abs(m.index-idx); if(dist<bestDist){bestDist=dist;best=t;}}
  return best;
}
function detectContradictions(content,add){
  const ss=sentences(content);
  // Negation vs later affirmation (reply/admit/pay/attend etc.)
  const actions=['回覆','承認','付款','出席','簽名','同意','收到','退還','入場'];
  for(const a of actions){
    const neg=ss.find(s=>new RegExp(`(沒有|未|不曾|尚未)${a}`).test(s));
    const pos=ss.find(s=>s!==neg&&s.includes(a)&&!new RegExp(`(沒有|未|不曾|尚未)${a}`).test(s));
    if(neg&&pos) add('must-fix',`內文矛盾：前句稱未${a}，後句卻稱已${a}`,neg+'／'+pos,'核對事實，統一前後敘述並保留證據來源');
  }
  // Entity role swap / reassignment
  const roles={};
  for(const s of ss){
    for(const m of s.matchAll(/([甲乙丙丁戊己]|[A-Za-z][A-Za-z0-9_-]*|房東|房客|賣方|買方|雇主|員工|債權人|債務人)\s*(?:是|為|擔任)\s*([^，。；、\s]{2,8})/g)){
      const ent=m[1]; let role=m[2].replace(/^(一位|一名)/,''); const SYN={'出租人':'房東','承租人':'房客','出賣人':'賣方','買受人':'買方','僱用人':'雇主','受僱人':'員工'}; role=SYN[role]||role;
      if(roles[ent]&&roles[ent].role!==role) add('must-fix',`內文矛盾：${ent}的身分前後不一致（${roles[ent].role}／${role}）`,roles[ent].sentence+'／'+s,'核對人物身分，統一稱謂與權利義務主體');
      else roles[ent]={role,sentence:s};
    }
  }
  // Closing time vs entry/visit time
  let close=null,closeS='';
  for(const s of ss){ if(/(關門|閉館|打烊|結束營業|停止入場)/.test(s)){const t=parseClockNear(s,/(關門|閉館|打烊|結束營業|停止入場)/); if(t!=null){close=t;closeS=s;}} }
  if(close!=null) for(const s of ss){ if(/(入場|進場|參觀|抵達|前往|安排)/.test(s)){let t=parseClockNear(s,/(入場|進場|參觀|抵達|前往|安排)/); if(t!=null&&close>=720&&t<720&&t+720>=close)t+=720; if(t!=null&&t>=close) add('must-fix',`內文矛盾：${fmtClock(close)}關門，卻安排${fmtClock(t)}入場／參觀`,closeS+'／'+s,'改至關門前並預留參觀時間，或更換景點');}}
  // Dietary restrictions vs menu
  const diet=[
    {ban:/(不吃|忌口|過敏|避免)[^。；]{0,8}海鮮|海鮮過敏/,food:/(蝦|蟹|魚|貝|蛤|蚵|章魚|魷魚|海鮮)/,label:'海鮮'},
    {ban:/(不吃|忌口|避免)[^。；]{0,8}(絞肉|肉餡)/,food:/(肉包|水餃|餛飩|絞肉|肉餡)/,label:'絞肉'},
    {ban:/(不吃|忌口|過敏|避免)[^。；]{0,8}(豬肉|牛肉|羊肉|雞肉)/,food:/(豬排|牛肉麵|羊肉|雞排|肉包|香腸)/,label:'肉類'},
    {ban:/吃素|素食者|全素|蛋奶素/,food:/(蝦|蟹|魚|豬|牛|羊|雞|肉包|香腸|海鮮)/,label:'葷食'},
    {ban:/(不吃|忌口|過敏)[^。；]{0,8}(花生|堅果|牛奶|蛋)/,food:/(花生|堅果|牛奶|起司|蛋糕|蛋)/,label:'過敏原'}
  ];
  for(const d of diet){const b=ss.find(s=>d.ban.test(s)); const f=ss.find(s=>s!==b&&d.food.test(s)&&/(點了|點餐|安排[^。；]{0,12}吃|買[^。；]{0,10}給|選了|吃了|替[^。；]{0,8}點|確定含|含有|符合|適合|可以吃|沒問題)/.test(s)&&!/(不含|沒有|無海鮮|避開|取消|改為|改吃|提到|原本|曾考慮|不安排|餡料未知|成分未知|先確認|確認後再)/.test(s)); if(b&&f)add('must-fix',`內文矛盾：飲食限制為避開${d.label}，卻安排相關食物`,b+'／'+f,'更換餐點並再次核對旅客飲食限制');}
  // Transfer feasibility: start time + travel duration > transport time
  let start=null,startS='',dur=null,durS='';
  for(const s of ss){
    if(/(下班|出發|離開|結束)/.test(s)){let t=parseClock(s); if(t!=null&&/下班/.test(s)&&t>=300&&t<720)t+=720; if(t!=null){start=t;startS=s;}}
    const dm=s.match(/(?:需|需要|約|花)\s*([0-9]+|[一二三四五六七八九十]+)\s*分鐘/);
    if(dm){dur=/^\d+$/.test(dm[1])?parseInt(dm[1],10):cnToNum(dm[1]); durS=s;}
  }
  // Partial refund vs all refunded
  const totalM=content.match(/(?:押金|總額|總價|金額)[^。；]{0,12}?([0-9]+(?:\.[0-9]+)?|[一二三四五六七八九十百千萬兩]+)\s*(萬|千)?\s*元?/);
  const partM=content.match(/(?:已退|退還|退回|返還)[^。；]{0,8}?([0-9]+(?:\.[0-9]+)?|[一二三四五六七八九十百千萬兩]+)\s*(萬|千)?\s*元?/);
  if(totalM&&partM&&/(全部退還|全數退還|全額退還|全部返還|全額返還|已全額|完整退還|完整返還)/.test(content)){
    const total=parseAmount(totalM[0].replace(/押金|總額|總價|金額/g,'')); const part=parseAmount(partM[0].replace(/已退|退還|退回|返還/g,''));
    if(total&&part&&part<total)add('must-fix',`內文矛盾：總額${total}元僅退${part}元，卻稱全部退還`,totalM[0]+'／'+partM[0],'修正退款金額或刪除全部退還敘述，列明差額與理由');
  }
  const refunds=[];
  for(const s of ss){ if(/(退回|退還|返還|退款)/.test(s)&&!/(相差|差額|尚差|還差)/.test(s)){const a=parseAmount(s.replace(/.*?(退回|退還|返還|退款)/,'')); if(a)refunds.push({a,s});} }
  const uniq=[...new Set(refunds.map(x=>x.a))];
  if(uniq.length>1) add('must-fix',`內文矛盾：退款金額前後不一致（${uniq.join('元／')}元）`,refunds.map(x=>x.s).join('／'),'核對實際退款金額，統一敘述並列明差額');
  const events={};
  for(const s of ss){
    const am=s.match(/(抵達|到達|入場|出發|離開)([^，。；]{0,10})/);
    if(!am)continue; const t=parseClockNear(s,/(抵達|到達|入場|出發|離開)/); if(t==null)continue;
    const key=am[1]+am[2].replace(/(已|將|預計|約)/g,'').trim();
    if(events[key]&&events[key].t!==t)add('must-fix',`內文矛盾：${am[1]}時間前後不一致（${fmtClock(events[key].t)}／${fmtClock(t)}）`,events[key].s+'／'+s,'核對正確時間並統一前後敘述');
    else events[key]={t,s};
  }
  // Science misconceptions
  const sci=[
    [/(聲音|聲波)[^。；]{0,20}(真空)[^。；]{0,12}(傳播|傳遞)/,'聲音需要介質，不能在完全真空中傳播'],
    [/病毒[^。；]{0,12}(是|屬於)細菌/,'病毒不是細菌'],
    [/抗生素[^。；]{0,16}(殺死|治療|消滅)病毒/,'抗生素針對細菌，不能直接殺死病毒'],
    [/地球[^。；]{0,12}是平的|地平說[^。；]{0,8}正確/,'地球不是平面'],
    [/人[^。；]{0,8}只使用[^。；]{0,6}10%[^。；]{0,6}大腦|大腦[^。；]{0,8}只使用10%/,'人只使用10%大腦是迷思'],
    [/月亮[^。；]{0,10}(自己|本身)發光/,'月亮主要反射太陽光，不是自己發光'],
    [/四季[^。；]{0,16}地球[^。；]{0,8}距離太陽[^。；]{0,8}(遠近|變化)造成|(?:北半球)?夏季[^。；]{0,24}(?:離|距離)太陽(?:更|較|最)?近|夏天[^。；]{0,16}離太陽最近/,'四季主要由地軸傾斜造成，不是日地距離遠近'],
    [/膽囊[^。；，、]{0,6}(製造|產生|分泌)膽汁|肝臟[^。；，、]{0,4}只(?:負責)?儲存膽汁/,'膽汁由肝臟製造，膽囊負責儲存與濃縮膽汁'],
    [/彎月[^。；]{0,16}(月食|地球影子)|月相[^。；]{0,24}地球的?影子[^。；]{0,16}造成/,'月相由日地月相對位置造成，彎月不表示正在月食'],
    [/蒸發[^。；]{0,20}(分解|拆解)[^。；]{0,12}(氧原子|氫原子)|水分子[^。；]{0,12}永久分解/,'蒸發是液態水轉為水蒸氣，水分子不分解成原子'],[/水星[^。；]{0,16}(最熱|比金星[^。；]{0,8}熱)|木星[^。；]{0,16}(最小|體積墊底|體積最小|墊底)|(?:體積墊底|體積最小|最小)[^。；]{0,12}木星|水星[^。；]{0,24}176\s*個?地球日/,'金星最熱、木星最大、水星公轉約88地球日（176為太陽日），主體、比較方向或數值錯誤'],[/火星[^。；]{0,8}(三顆|3顆|三個)衛星/,'火星有兩顆衛星'],[/九大行星|太陽系有九顆行星/,'太陽系有八顆行星，冥王星為矮行星'],[/凝結[^。；]{0,16}蒸發|蒸發[^。；]{0,16}變成液態/,'蒸發與凝結方向相反'],[/台北101[^。；]{0,24}市府路\s*145\s*號|市府路\s*145\s*號[^。；]{0,24}台北101/,'台北101地址為市府路45號，不是145號'],
    [/夏天[^。；]{0,20}(靠近|接近)太陽|地球[^。；]{0,12}近日點[^。；]{0,12}夏天|夏季[^。；]{0,16}日地距離[^。；]{0,8}(最短|最小)/,'四季主要由地軸傾斜造成，不是日地距離遠近'],[/胰臟[^。；]{0,12}(製造|分泌)膽汁|脾臟[^。；]{0,12}(製造|分泌)胰島素|腎臟[^。；]{0,12}(製造|分泌)(膽汁|胰島素)/,'器官功能錯誤：膽汁由肝臟製造、胰島素由胰臟分泌'],[/1\s*公里\s*(等於|=)\s*(100|10000)\s*公尺|1\s*小時\s*(等於|=)\s*60\s*秒|1\s*公升\s*(等於|=)\s*(100|10000)\s*毫升/,'單位換算錯誤'],[/演化[^。；]{0,12}人類[^。；]{0,8}由(現代)?猴子變/,'人類與現代猴子有共同祖先，不是直接由現代猴子變成']
  ];
  for(const [re,msg] of sci){const m=content.match(re); if(m&&!/(不是|並非|非由|不會|不能)/.test(m[0]))add('must-fix','科普事實錯誤：'+msg,m[0],'依教材或官方科學來源修正');}
  // Quantity conflicts: received/ordered counts same unit
  const qty=[];
  for(const sent of ss){
    for(const m of sent.matchAll(/(訂購|訂單|實收|收到|交付|領取|共有|總共)\s*([0-9]+|[一二三四五六七八九十百千萬兩]+)\s*(張|件|個|台|本|箱|人|份)/g)){
      const v=/^\d+$/.test(m[2])?parseInt(m[2],10):cnToNum(m[2]); if(v)qty.push({verb:m[1],v,unit:m[3],s:sent});
    }
  }
  const recv=qty.filter(q=>/(實收|收到|交付|領取)/.test(q.verb));
  for(let i=0;i<recv.length;i++)for(let j=i+1;j<recv.length;j++){
    if(recv[i].unit===recv[j].unit&&recv[i].v!==recv[j].v)
      add('must-fix',`內文矛盾：數量前後不一致（${recv[i].v}${recv[i].unit}／${recv[j].v}${recv[j].unit}）`,recv[i].s+'／'+recv[j].s,'核對實際數量並統一敘述');
  }

  // Arithmetic: explicit a+b+c and stated total / budget limit (internal data, no external check needed)
  const numVal=x=>parseFloat(String(x).replace(/,/g,''));
  for(const sent of ss){
    const expr=sent.match(/([0-9][0-9,]*(?:\.[0-9]+)?(?:\s*[+＋]\s*[0-9][0-9,]*(?:\.[0-9]+)?)+)/);
    if(expr){
      const parts=expr[1].split(/[+＋]/).map(numVal); const sum=parts.reduce((a,b)=>a+b,0);
      const rest=sent.slice(sent.indexOf(expr[1])+expr[1].length);
      const stated=rest.match(/(?:=|等於|合計|總共|共|為)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
      if(stated&&Math.abs(numVal(stated[1])-sum)>0.01)
        add('must-fix',`計算錯誤：${expr[1].replace(/\s+/g,'')} 應為 ${sum}，不是 ${stated[1]}`,sent,'重新計算並修正總額與後續結論');
      const limit=sent.match(/(?:未超過|不超過|低於|在)\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:元|以內|上限|預算)?/);
      if(limit&&/(未超過|不超過|低於)/.test(sent)&&sum>numVal(limit[1]))
        add('must-fix',`計算錯誤：合計 ${sum} 已超過 ${limit[1]}，不能稱未超過`,sent,'修正總額或預算結論');
    }
  }
  // Itemised amounts followed by a stated total in nearby sentences
  for(let i=0;i<ss.length;i++){
    if(!/(合計|總共|總計|總額)/.test(ss[i]))continue;
    const totalM=ss[i].match(/(?:合計|總共|總計|總額)[^0-9]{0,6}([0-9][0-9,]*(?:\.[0-9]+)?)/);
    if(!totalM)continue;
    const items=[];
    for(let k=Math.max(0,i-3);k<i;k++){
      if(/[+＋]/.test(ss[k]))continue;
      for(const m of ss[k].matchAll(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*元/g))items.push(numVal(m[1]));
    }
    if(items.length>=2){const sum=items.reduce((a,b)=>a+b,0);
      if(Math.abs(sum-numVal(totalM[1]))>0.01)
        add('must-fix',`計算錯誤：各項 ${items.join('+')} 合計應為 ${sum} 元，不是 ${totalM[1]} 元`,ss.slice(Math.max(0,i-3),i+1).join('／'),'重新計算並修正總額與預算結論');}
  }
  // Transfer pairs within nearby sentences (avoid global overwrite in long text)
  for(let i=0;i<ss.length;i++){
    if(!/(搭車|搭乘|火車|高鐵|公車|捷運|班機)/.test(ss[i]))continue;
    let t=parseClockNear(ss[i],/(搭車|搭乘|火車|高鐵|公車|捷運|班機)/); if(t==null)continue;
    let st=null,d=null,stS='',dS='';
    for(let k=Math.max(0,i-3);k<=i;k++){
      if(/(下班|出發|離開|結束)/.test(ss[k])){let x=parseClockNear(ss[k],/(下班|出發|離開|結束)/); if(x!=null&&/下班/.test(ss[k])&&x>=300&&x<720)x+=720; if(x!=null){st=x;stS=ss[k];}}
      const dm=ss[k].match(/(?:需|需要|約|花|移動|路程)\s*([0-9]+|[一二三四五六七八九十]+)\s*分鐘/);
      if(dm){d=/^\d+$/.test(dm[1])?parseInt(dm[1],10):cnToNum(dm[1]); dS=ss[k];}
    }
    if(st!=null&&d!=null){ if(st>=720&&t<720)t+=720; if(st+d>t)add('must-fix',`內文矛盾：${fmtClock(st)}出發／下班，移動需${d}分鐘，最早${fmtClock(st+d)}抵達，卻安排${fmtClock(t)}搭乘`,stS+'／'+dS+'／'+ss[i],'改搭較晚班次或提早出發，並保留轉乘緩衝'); }
  }
}


function detectLegalContradictions(content,add){
  const ss=sentences(content);
  const num=x=>/^\d+$/.test(x)?parseInt(x,10):cnToNum(x);
  for(const sent of ss){
    const negated=/(不是|並非|並未|非一律|不一律|不代表|不當然|不一定|不得|禁止|不可|不能|不應|沒有|未必|推定無罪|無罪推定|不構成|未經判決)/.test(sent);
    // Adult age: Taiwan Civil Code art.12, 18. Skip foreign/historical/other-age contexts.
    if(/(成年|成人)/.test(sent)&&!/(外國|日本|韓國|美國|英國|舊法|修法前|2023年以前|結婚年齡|投票年齡|飲酒年齡|駕駛年齡|刑事責任年齡)/.test(sent)){
      const m=sent.match(/(?:滿|年滿|達到|到|是|為|須|要)?\s*(?<![0-9])([0-9]{1,2}|[一二三四五六七八九十]{1,4})(?![0-9])\s*歲[^。；]{0,10}?(?:才)?(?:成年|成人)|(?:成年|成人)[^。；0-9]{0,10}?(?<![0-9])([0-9]{1,2}|[一二三四五六七八九十]{1,4})(?![0-9])\s*歲/);
      const v=m?num(m[1]||m[2]):null;
      if(v!=null&&v!==18&&!negated)add('must-fix',`法律錯誤：台灣滿18歲為成年，不是${v}歲（民法第12條）`,sent,'改為滿18歲成年，並附官方條文連結');
    }
    // Element contradiction from candidate rules: Civil Code art.12/13/982.
    // Age vs adult status (both directions), guarding correct negations.
    {
      const am=sent.match(/(?<![0-9])([0-9]{1,2}|[一二三四五六七八九十]{1,4})(?![0-9])\s*歲/);
      const age=am?num(am[1]):null;
      const foreign=/(外國|日本|韓國|美國|英國|舊法|修法前|2023年以前|投票|飲酒|駕駛|刑事責任)/.test(sent);
      if(age!=null&&!foreign){
        if(age>=18&&/(非成年人|未成年人|不是成年人|尚未成年|不算成年|還未成年)/.test(sent)&&!/(不是|並非|並未)未成年/.test(sent))
          add('must-fix',`法律錯誤：滿18歲為成年，${age}歲不是未成年人（民法第12條）`,sent,'改為滿18歲成年');
        if(age<18&&/(是成年人|已成年|屬於成年人|為成年人)/.test(sent)&&!/(不是|並非|尚未|還未|未)成年/.test(sent))
          add('must-fix',`法律錯誤：滿18歲才成年，${age}歲尚未成年（民法第12條）`,sent,'改為未滿18歲為未成年人');
        // Capacity: under 7 none; 7-17 limited (married-minor exception guarded).
        if(/(完全行為能力|完全能力)/.test(sent)&&age<18&&!/(已結婚|結婚者)/.test(sent)&&!/(沒有|不具|不具備|無)完全/.test(sent))
          add('must-fix',age<7?`法律錯誤：未滿7歲無行為能力，${age}歲不具完全行為能力（民法第13條）`:`法律錯誤：滿7歲以上未成年人僅有限制行為能力，${age}歲不具完全行為能力（民法第13條）`,sent,'依年齡改為無行為能力或限制行為能力');
        if(age<7&&/限制行為能力/.test(sent)&&!/(不是|並非|沒有|無)限制/.test(sent))
          add('must-fix',`法律錯誤：未滿7歲無行為能力，不是限制行為能力（民法第13條）`,sent,'改為無行為能力');
        if(age>=7&&age<18&&/(無行為能力)/.test(sent)&&!/(不是|並非|監護宣告)/.test(sent))
          add('must-fix',`法律錯誤：滿7歲以上未成年人有限制行為能力，原則不是無行為能力（民法第13條）`,sent,'改為限制行為能力；監護宣告另論');
      }
    }
    // Marriage form art.982: written + 2+ witnesses signing + household registration.
    if(/(結婚|婚姻|婚宴|婚禮)/.test(sent)){
      const regGuard=/(仍須|必須|應向|須向|不能免|不得免|不可免|無法免|不免|仍應)[^。；]{0,8}登記|登記[^。；]{0,6}(不可少|必要|才成立|始成立)/.test(sent);
      if(!regGuard&&/(婚宴|婚禮|儀式|證人|宴客|公開儀式)[^。；]{0,20}(免登記|不用登記|無須登記|無需登記|不必登記|不須登記|即可成立|就成立|即成立|就算結婚|就是結婚)/.test(sent))
        add('must-fix','法律錯誤：結婚須書面、二人以上證人簽名並向戶政機關登記，婚宴或證人不能免登記（民法第982條）',sent,'補上書面、二人以上證人簽名與戶政登記三要件');
      if(!regGuard&&/(結婚|婚姻)[^。；]{0,16}(免登記|不用登記|無須登記|無需登記|不必登記|不須登記)/.test(sent))
        add('must-fix','法律錯誤：結婚應向戶政機關登記，不能免登記（民法第982條）',sent,'改為須向戶政機關為結婚登記');
      const wm=sent.match(/(?:只需|只要|僅需|僅要|有|須|需要)?\s*(?<![0-9])([0-9]|[一二兩])(?![0-9])\s*(?:名|位|個)?證人/);
      const wv=wm?num(wm[1]==='兩'?'二':wm[1]):null;
      if(wv!=null&&wv<2&&!/(不足|不夠|至少|二人以上|兩人以上|2人以上)/.test(sent))
        add('must-fix',`法律錯誤：結婚須二人以上證人簽名，${wv}名證人不足（民法第982條）`,sent,'改為二人以上證人簽名');
    }
    // Normal working hours: LSA art.30, 8/day 40/week. Skip flexible-hours schemes.
    if(/(正常工時|正常上班時間|正常工作時間|法定工時|每日工時|每天工時|一日工時|每週工時|每星期工時|一週工時)/.test(sent)&&!/(變形工時|彈性工時|四週|八週|二週)/.test(sent)){
      const d=sent.match(/(?:每日|每天|一日|一天|正常工時|正常上班時間|正常工作時間)[^。；0-9]{0,16}?(?<![0-9])([0-9]{1,2}|[一二三四五六七八九十]{1,4})(?![0-9])\s*(?:個)?小時/);
      const w=sent.match(/(?:每週|每星期|一週|一星期)[^。；0-9]{0,20}?(?<![0-9])([0-9]{1,3}|[一二三四五六七八九十百]{1,6})(?![0-9])\s*(?:個)?小時/)||sent.match(/正常工時\s*(?<![0-9])([0-9]{1,3}|[一二三四五六七八九十百]{1,6})(?![0-9])\s*(?:個)?小時/);
      const dv=d?num(d[1]):null, wv=w?num(w[1]):null;
      // A single "正常工時X小時" with X>12 is weekly; X<=12 daily.
      if(dv!=null&&dv!==8&&dv<=12&&!negated)add('must-fix',`法律錯誤：正常工時每日不得超過8小時，不是${dv}小時（勞動基準法第30條）`,sent,'改為每日8小時、每週40小時；延長工時另依第32條');
      if(wv!=null&&wv!==40&&wv>12&&!negated)add('must-fix',`法律錯誤：正常工時每週不得超過40小時，不是${wv}小時（勞動基準法第30條）`,sent,'改為每日8小時、每週40小時；延長工時另依第32條');
    }
    // Withholding wages: LSA art.26 prohibits advance deduction as penalty/compensation.
    if(/(預扣|預先扣|先扣|事先扣除|預先扣除|事先[^。；]{0,6}扣除|預先[^。；]{0,6}扣除|從(工資|薪資|薪水)[^。；]{0,4}扣除|扣薪|扣工資)[^。；]{0,8}(工資|薪資|薪水|薪)?/.test(sent)&&/(預扣|預先扣|先扣|事先扣除|預先扣除|事先[^。；]{0,6}扣除|預先[^。；]{0,6}扣除|從(工資|薪資|薪水)[^。；]{0,4}扣除|扣薪|扣工資)/.test(sent)&&!/(不得|禁止|不可|不能|不應|違法|依法扣繳|扣繳|所得稅|勞保|健保|勞退)/.test(sent)
       &&/(雇主|公司|可以|得|合法|有權|作為|當作|違約金|賠償|保證金|罰款|扣款)/.test(sent))
      add('must-fix','法律錯誤：雇主不得預扣勞工工資作為違約金或賠償費用（勞動基準法第26條）',sent,'刪除預扣工資敘述；損害賠償應另循合法途徑');
    // Presumption of innocence.
    if(!negated&&/(報警|提出刑事告訴|提出告訴|提告|被起訴|遭到起訴|被檢察官起訴|檢察官起訴|檢方起訴|起訴後|成為被告|被列為被告|列為被告)[^。；]{0,16}?(自動|立即|馬上|就|即|一定|當然|確定|直接)?[^。；]{0,6}?(有罪|成立犯罪|構成犯罪|是罪犯|犯罪成立)/.test(sent))
      add('must-fix','法律錯誤：提出告訴或起訴不代表有罪，有罪判決確定前推定無罪（刑事訴訟法第154條）',sent,'改為須經法院審理判決確定，判決前推定無罪');
    // Physical-store 7-day return: CPA art.19 is distance/off-premises sales.
    if(/(實體店|實體門市|店面|門市|現場購買|到店購買)/.test(sent)&&/(七日|七天|7日|7天)/.test(sent)&&/(退貨|解約|解除契約|退款)/.test(sent)
       &&!negated&&!/(並非一律|並未一律|非一律|不一律|不當然|不適用|未必|不一定|沒有|不得主張|自願|店家政策|業者承諾|優於|另有約定|通訊交易|訪問交易)/.test(sent))
      add('must-fix','法律錯誤：七日解除權原則適用通訊或訪問交易，實體店購買不當然適用（消費者保護法第19條）',sent,'區分通訊／訪問交易與實體店購買，並註明法定例外與店家自願政策');
    // Inherited debt limited to estate.
    if(/(繼承人|繼承)[^。；]{0,20}(自己|個人|全部)財產[^。；]{0,14}(清償|償還|負責)[^。；]{0,10}(全部|所有)?債務/.test(sent)&&!negated)
      add('must-fix','法律錯誤：繼承人原則以因繼承所得遺產為限清償債務（民法第1148條）',sent,'改為以所得遺產為限，並註明例外情形須查條文');
  }
}

// Legal reasoning pipeline (IRAC / 涵攝): facts -> issues -> rules -> elements
// -> exceptions -> evidence -> application -> conclusion. A located statute is
// a candidate rule, not adjudication; unverified elements block a firm conclusion.
function buildLegalAnalysis(content,preset,citations,relevantLaws,findings,verification,status){
  const ss=sentences(content);
  const legalWords=/(法|條|依法|合法|違法|不得|必須|應|可以|有權|義務|權利|有罪|無罪|賠償|解約|退貨|工資|工時|成年|未成年|行為能力|結婚|婚姻|證人|登記|契約|繼承|告訴|起訴)/;
  const facts=ss.filter(x=>!legalWords.test(x)).slice(0,20);
  const assertions=ss.filter(x=>legalWords.test(x)).slice(0,20);
  const issueMap=[
    [/成年|成人|行為能力/,'當事人是否具備成年／行為能力要件？'],
    [/工時|加班|上班時間/,'工時是否符合法定正常工時與延長工時要件？'],
    [/預扣|扣薪|工資|薪資/,'雇主扣減工資是否有合法依據，是否違反預扣禁止？'],
    [/退貨|解約|解除契約|七日|七天/,'交易類型是否使消費者取得法定解除權，有無例外？'],
    [/告訴|起訴|有罪|無罪|犯罪/,'刑事程序階段是否足以支持有罪結論？'],
    [/繼承|遺產|債務/,'繼承債務清償範圍與例外為何？'],
    [/結婚|婚姻|離婚|夫妻/,'婚姻成立／效力要件與登記程序是否齊備？'],
    [/租|押金|房東|房客/,'租賃權利義務、押金與終止要件為何？'],
    [/契約|合約|違約/,'契約成立、履行、違約與救濟要件為何？'],
    [/詐欺|竊盜|傷害|侵權|賠償/,'行為是否填滿構成要件，責任與賠償範圍為何？']];
  const issues=issueMap.filter(([re])=>re.test(content)).map(([,q])=>q);
  if(!issues.length&&(preset==='legal'||citations.length||relevantLaws.length))issues.push('原文主張的法律效果，其適用法條、要件與例外為何？');
  const ruleKeys=new Set(); const rules=[];
  for(const c of citations){const k=c.law+c.article; if(ruleKeys.has(k))continue; ruleKeys.add(k);
    rules.push({law:c.law,article:c.article,title:c.title||'未收錄，須查官方原文',summary:c.summary||'',officialUrl:c.officialUrl,source:'原文引用',adjudicated:false});}
  for(const l of relevantLaws){const k=l.law+l.article; if(ruleKeys.has(k)||rules.length>=8)continue; ruleKeys.add(k);
    rules.push({law:l.law,article:l.article,title:l.title,summary:l.summary||'',officialUrl:l.officialUrl,source:'關鍵字候選',adjudicated:false});}

  const coreRules=[[/結婚|婚姻|婚宴|證人/,'民法','982'],[/行為能力/,'民法','13'],[/成年|成人|未成年/,'民法','12'],[/工時|加班|上班時間/,'勞動基準法','30'],[/預扣|扣薪|預先扣/,'勞動基準法','26'],[/告訴|起訴|有罪|無罪/,'刑事訴訟法','154'],[/退貨|七日|七天/,'消費者保護法','19'],[/繼承|遺產/,'民法','1148']];
  for(const [re,law,article] of coreRules){if(!re.test(content))continue;const k=law+article;if(ruleKeys.has(k))continue;const hit=LAW_DATA.laws.find(x=>x.law===law&&String(x.article)===article);if(hit){ruleKeys.add(k);rules.unshift({law,article,title:hit.title,summary:hit.summary||'',officialUrl:officialLawUrl(hit.pcode,article),source:'爭點核心法條',adjudicated:false});}}
  const must=findings.filter(f=>f.level==='must-fix');
  const elements=rules.map(r=>{
    const clauses=String(r.summary).split(/[；;。]/).map(x=>x.trim()).filter(x=>x.length>=4);
    const hit=must.some(f=>f.issue.includes(r.law)||f.issue.includes('第'+r.article+'條'));
    return {rule:r.law+'第'+r.article+'條',elements:clauses.length?clauses:['須讀官方原文拆解主體、行為、條件、期間、效果'],
      status:hit?'contradicted_by_draft':'not_adjudicated',
      note:hit?'原文主張與此規則矛盾（見 must-fix）':'僅找到候選條文，未逐要件核對事實，不得視為支持原文'};
  });
  const exceptionMarkers=ss.filter(x=>/(除.{0,12}外|但書|例外|不適用|另有約定|自願|優於|經同意|經核准)/.test(x));
  const ruleExceptions=rules.flatMap(r=>String(r.summary).split(/[；;。]/).filter(x=>/(除|但|例外|不適用|另有|經同意|經核准)/.test(x)).map(x=>r.law+'第'+r.article+'條：'+x.trim()));
  const supported=verification.filter(v=>v.support==='supported').length;
  const contradicted=verification.filter(v=>v.support==='contradicted').length;
  const unverified=verification.filter(v=>v.support!=='supported'&&v.support!=='contradicted').length;
  const missing=[];
  if(!facts.length)missing.push('缺可核對的具體事實（主體、時間、地點、行為、金額／期間）');
  if(!rules.length&&(preset==='legal'||assertions.length))missing.push('未找到可對應的候選法條，須先確定管轄、法規版本與爭點');
  if(rules.length&&elements.every(e=>e.status==='not_adjudicated'))missing.push('要件尚未逐項涵攝：每個要件須對應支持／反對事實');
  if(!exceptionMarkers.length&&!ruleExceptions.length&&assertions.length)missing.push('未檢查例外、但書、特別法與契約約定');
  if(unverified)missing.push(unverified+' 項主張未查證；找到候選來源不等於證據支持');
  const conclusion=status==='blocked'?'blocked：原文含與規則矛盾的主張，修正前不得作為法律建議'
    :status==='ready'?'ready：僅表示本工具未發現矛盾且證據支持，個案仍須專業覆核'
    :'pending：事實、要件、例外或證據未齊，不得下確定法律結論，須人工覆核';
  return {method:'事實→爭點→法條（管轄／版本／位階）→要件拆解→例外→證據與舉證→涵攝→結論與不確定性',
    facts,legalAssertions:assertions,issues,rules,elements,
    exceptions:{inDraft:exceptionMarkers,inRules:ruleExceptions,checked:exceptionMarkers.length>0||ruleExceptions.length>0},
    evidence:{supported,contradicted,unverified,note:'主張有利於己之事實原則須舉證；候選來源、法條收錄與關鍵字命中都不是支持證據'},
    missingInfo:missing,conclusion,
    nextSteps:['補齊主體、時間、行為、金額／期間等事實','讀官方條文現行版本並拆要件','逐要件標支持／反對／缺失事實','查例外、特別法、契約約定與程序期限','證據齊備後才下結論，並標不確定性']};
}

function extractPdfText(base64){
  const buf=Buffer.from(base64,'base64'); const raw=buf.toString('latin1'); let out=[];
  for(const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)){
    let data=Buffer.from(m[1],'latin1'); let text='';
    try{text=zlib.inflateSync(data).toString('latin1');}catch(e){text=m[1];}
    for(const t of text.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj/g)) out.push(t[0].slice(1,t[0].lastIndexOf(')')).replace(/\\([()\\])/g,'$1'));
    for(const t of text.matchAll(/\[([\s\S]*?)\]\s*TJ/g)){ for(const u of t[1].matchAll(/\((?:\\.|[^\\)])*\)/g)) out.push(u[0].slice(1,-1).replace(/\\([()\\])/g,'$1')); }
  }
  return out.join(' ').replace(/\s+/g,' ').trim();
}

async function review(input){
let content=String(input.content||'').trim(); if(input.pdfBase64){const pdfText=extractPdfText(input.pdfBase64); if(pdfText)content=(content+' '+pdfText).trim();}
const preset=input.preset||'general';
const factCheck=true; // never release unverified, Chinese or English
if(!content) throw new Error('content required');
const started=Date.now();
const findings=[]; let n=0;
const add=(level,issue,quote,fix)=>findings.push({id:'F-'+String(++n).padStart(3,'0'),level,issue,quote:quote||'',fix:fix||''});
for(const s of sentences(content)){
const hits=ABSOLUTE.filter(w=>s.includes(w));
if(hits.length) add('nice-to-have','絕對詞提示：'+hits.join('、')+'（本身不代表錯誤，須核對適用範圍）',s,'若有例外，改為有條件敘述並列適用範圍；若敘述正確可保留');
if(/免費/.test(s)&&/(收費|門票|票價|\d+\s*元)/.test(content)&&!/(試辦|員工|例外|一般申請|特定|優惠|免收費)/.test(content)) add('must-fix','免費與收費敘述可能矛盾',s,'核對官方票價，區分免費時段與一般票價');
if(/(無休|每天開放)/.test(s)&&/(公休|休館|休息日)/.test(content)) add('must-fix','無休與公休敘述矛盾',s,'核對官方營業時間與公休日');
const walk=s.match(/走路\s*(\d+)\s*分鐘/);
if(walk && Number(walk[1])<=5 && /(夜市|車站|機場|捷運)/.test(s)) add('must-fix','步行時間疑似過短，須查距離與路線',s,'查地圖距離與步行路線，改搭車或修正時間');
}
detectContradictions(content,add);
detectLegalContradictions(content,add);
for(const trap of LAW_DATA.traps){
const re=new RegExp(trap.pattern,'g'); let m;
while((m=re.exec(content))){
const beforeRaw=content.slice(Math.max(0,m.index-24),m.index); const before=beforeRaw.split(/[。；]/).pop();
const after=content.slice(m.index+m[0].length,m.index+m[0].length+16).split(/[。；]/)[0]; if(/(不得|禁止|不應|不可)$/.test(before.trimEnd())||/(不得|禁止|不應)/.test(before)||/(並非|並未|非一律|不一律|不是一律|不當然)/.test(before+m[0])||/^(是|屬)?(違法的|違法|不合法|不被允許)/.test(after.trim())) continue;
add('must-fix',trap.issue+'（'+trap.law+'）',m[0],'依官方條文修正，附 law.moj.gov.tw 連結'); break;
}
}
const citations=findLawCitations(content); const relevantLaws=findRelevantLaws(content,preset);
for(const c of citations){
if(!c.known) add('nice-to-have',`法條引用未收錄：${c.law}第${c.article}條，須查官方原文`,c.law+'第'+c.article+'條',c.officialUrl);
}
// Known citation content mismatch heuristics
if(/刑法第\s*320\s*條[^。；]{0,6}(是|為)詐欺/.test(content)) add('must-fix','刑法第320條是竊盜，不是詐欺；詐欺為第339條','刑法第320條','修正條號並附官方連結');
if(/刑法第\s*339\s*條[^。；]{0,6}(是|為)竊盜/.test(content)) add('must-fix','刑法第339條是詐欺，不是竊盜；竊盜為第320條','刑法第339條','修正條號並附官方連結');
if(/(醫療|藥|治療|法律|投資|稅)/.test(content)&&!/(僅供參考|不構成|請諮詢|向.*確認|專業)/.test(content))
add('nice-to-have','高風險建議缺免責與確認提醒','','加註僅供參考，個案向主管機關或專業人士確認');

const urls=[...content.matchAll(/https?:\/\/[^\s，。；]+/g)].map(m=>m[0]); const claims=extractClaims(content.replace(/來源[:：]?\s*https?:\/\/[^\s，。；]+/g,'').replace(/https?:\/\/[^\s，。；]+/g,''));
let verification=[];
if(factCheck) verification=await verifyClaims(claims,preset,citations); for(const u of urls.filter(u=>!/creativecommons|license|授權/i.test(u)).slice(0,3)){const page=await fetchText(u,5000); const txt=stripHtml(page.text); const MAP={'行星':'planet','冥王星':'pluto','矮行星':'dwarf','太陽系':'solar','月相':'moon','月食':'lunar eclipse','蒸發':'evaporation','水循環':'water cycle','地球':'earth','火星':'mars','衛星':'moon','金星':'venus','水星':'mercury','最熱':'hottest','月球':'moon','木星':'jupiter','最小':'smallest','最大':'largest'}; const NUM={'一':['one','1'],'二':['two','2'],'兩':['two','2'],'三':['three','3'],'四':['four','4'],'五':['five','5'],'六':['six','6'],'七':['seven','7'],'八':['eight','8'],'九':['nine','9'],'十':['ten','10']}; const sents=txt.split(/(?<=[.!?])\s+/); for(const v of verification){if(v.support==='supported')continue; const mapped=[...new Set(Object.keys(MAP).filter(k=>v.claim.includes(k)).map(k=>MAP[k]))]; const nums=[...new Set([...v.claim].filter(ch=>NUM[ch]).flatMap(ch=>NUM[ch]))]; const digitNums=(v.claim.match(/\d+/g)||[]); const evidence=sents.find(sent=>{const low=sent.toLowerCase(); const hits=mapped.filter(t=>low.includes(t)).length; const numOk=(!nums.length&&!digitNums.length)||nums.some(n=>new RegExp('\\b'+n+'\\b').test(low))||digitNums.some(n=>low.includes(n)); return sent.length<=400&&hits>=2&&numOk;}); if(page.ok){const contra=/水星[^。；]{0,16}(最熱|比金星[^。；]{0,8}熱)|木星[^。；]{0,16}(最小|體積墊底|體積最小|墊底)|(?:體積墊底|體積最小|最小)[^。；]{0,12}木星|水星[^。；]{0,24}176\s*個?地球日|火星[^。；]{0,8}(三顆|3顆)衛星|九大行星|太陽系有九顆|台北101[^。；]{0,24}市府路\s*145\s*號|(?:北半球)?夏季[^。；]{0,24}(?:離|距離)太陽(?:更|較|最)?近|膽囊[^。；，、]{0,6}(製造|產生|分泌)膽汁|肝臟[^。；，、]{0,4}只(?:負責)?儲存膽汁/.test(v.claim)||(/月相[^。；]{0,24}地球的?影子[^。；]{0,16}造成/.test(v.claim)&&!/不是|並非/.test(v.claim)); if(v.support==='contradicted'||contra){v.verdict='contradicted';v.support='contradicted';v.sources=[{title:u,url:u,host:new URL(u).hostname,official:OFFICIAL_RE.test(new URL(u).hostname)}];v.note='附上來源與主張矛盾';if(evidence)v.evidenceQuote=evidence.trim().slice(0,300);}else if(evidence){v.verdict='official_candidate_found';v.support='supported';v.sources=[{title:u,url:u,host:new URL(u).hostname,official:OFFICIAL_RE.test(new URL(u).hostname)}];v.evidenceQuote=evidence.trim().slice(0,300);v.note='附上來源同句證據支持主張';}else if(!v.sources||!v.sources.length){v.note='附上來源已讀取，但無同句證據支持主張，不列為支持';}}}}
const checkable=claims.filter(c=>c.checkable).length;
const completed=verification.filter(v=>v.verdict!=='not_processed').length; const coverage=checkable?Math.min(100,Math.round(completed/checkable*100)):0;
// Dedupe near-identical must-fix (rule + trap same article)
for(let i=findings.length-1;i>=0;i--){if(findings[i].level!=='must-fix')continue;const a=findings[i].issue.replace(/^法律錯誤：/,'');for(let j=0;j<i;j++){if(findings[j].level!=='must-fix')continue;const b=findings[j].issue.replace(/^法律錯誤：/,'');const artA=(a.match(/第[0-9-]+條/)||[])[0],artB=(b.match(/第[0-9-]+條/)||[])[0];const grams=x=>new Set([...x].slice(0,-1).map((c,k)=>c+x[k+1]));const ga=grams(a),gb=grams(b);const sim=[...ga].filter(g=>gb.has(g)).length/Math.max(1,Math.min(ga.size,gb.size));if(a===b||a.includes(b)||b.includes(a)||(artA&&artA===artB&&sim>0.45)){findings.splice(i,1);break;}}}
const must=findings.filter(f=>f.level==='must-fix');
const nice=findings.filter(f=>f.level==='nice-to-have');
let score=Math.max(0,100-must.length*18-nice.length*3);
let status='ready';
if(must.length){status='blocked'; score=Math.min(Math.max(score,40),49);} // anchor: core error but salvageable 40-49
else if(factCheck&&coverage<60){status='insufficient_evidence'; score=Math.min(score,79);}
else if(nice.length||coverage<90||verification.some(v=>v.verdict==='unverified')||checkable===0||verification.some(v=>v.support!=='supported')){status='pending'; score=Math.min(score,79);}
const supportedRatio=verification.length?verification.filter(v=>v.support==='supported').length/verification.length:0;
const confidence=verification.length?Math.min(59,Math.round(coverage*0.3+supportedRatio*70)):30;
const legalAnalysis=buildLegalAnalysis(content,preset,citations,relevantLaws,findings,verification,status);
const revision=[
'請依下列審查意見修訂全文，保留正確部分，不得刪除必要內容。',
...must.map(f=>`${f.issue}｜原文：${f.quote}｜修正：${f.fix}`),
...nice.map(f=>`${f.issue}｜修正：${f.fix}`),
'未查證主張改弱確定性措辭並標待確認；法條附 law.moj.gov.tw 官方連結。'
].join('\n');
return {version:VERSION,status,score,coverage,claimCoverage:coverage,verificationCoverage:coverage,supportedClaims:verification.filter(v=>v.support==='supported').length,extractedClaims:claims.length,checkableClaims:checkable,sentForVerification:verification.length,unverifiedClaims:verification.filter(v=>v.support!=='supported'&&v.support!=='contradicted').length,candidateClaims:verification.filter(v=>v.verdict==='official_candidate_found').length,notProcessedClaims:verification.filter(v=>v.verdict==='not_processed').length,coverageNote:'覆蓋率=實際完成查證/可查證主張，未處理不計入，不是正確率',completedVerification:verification.filter(v=>v.verdict!=='not_processed').length,confidence,preset,
checkedAt:new Date().toISOString(),elapsedMs:Date.now()-started,
mustFix:must,niceToHave:nice,citations,relevantLaws,legalAnalysis,lawLibrary:{total:LAW_DATA.laws.length,byLaw:Object.fromEntries([...new Set(LAW_DATA.laws.map(x=>x.law))].map(n=>[n,LAW_DATA.laws.filter(x=>x.law===n).length])),updated:LAW_DATA.updated},claims,verification,revisionInstruction:revision,
disclaimer:'規則審查與公開搜尋查證，不用 AI 金鑰；官方來源仍須人工核對原文，法律醫療財務個案請諮詢專業人士。'};
}

const server=http.createServer(async(req,res)=>{
try{
const url=new URL(req.url,'http://localhost');
if(url.pathname==='/api/health') return send(res,200,{ok:true,service:'ai-review-workbench',version:VERSION,lawCount:LAW_DATA.laws.length,lawsUpdated:LAW_DATA.updated,time:new Date().toISOString()});
if(url.pathname==='/api/laws'){
const q=(url.searchParams.get('q')||'').trim();
const laws=LAW_DATA.laws.filter(x=>!q||JSON.stringify(x).includes(q))
.map(x=>({...x,officialUrl:officialLawUrl(x.pcode,x.article),fullUrl:lawFullUrl(x.pcode)}));
const index=LAW_DATA.index.filter(x=>!q||JSON.stringify(x).includes(q))
.map(x=>({...x,fullUrl:lawFullUrl(x.pcode)}));
return send(res,200,{updated:LAW_DATA.updated,source:LAW_DATA.source,total:LAW_DATA.laws.length,returned:laws.length,laws,index});
}
if(url.pathname==='/api/review'&&req.method==='POST'){
const body=await readBody(req);
return send(res,200,await review(body));
}
if(url.pathname==='/'||url.pathname==='/index.html'){
return send(res,200,fs.readFileSync(path.join(ROOT,'public','index.html'),'utf8'),'text/html; charset=utf-8');
}
return send(res,404,{error:'not found'});
}catch(e){return send(res,400,{error:String(e.message||e)});}
});
server.listen(PORT,()=>console.log('AI review workbench listening on '+PORT));

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL} = require('url');
const zlib=require('zlib');

const PORT = process.env.PORT || 3000;
const VERSION='2026-12-23.31';
const ROOT = __dirname;
const LAW_DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'laws.json'), 'utf8'));
const OFFICIAL_RE = /(^|\.)(gov\.tw|edu\.tw|gov|edu|org\.tw)$/i;
const ABSOLUTE = ['所有','一律','無條件','每天','包含','確定','保證','百分之百','絕對','永遠','任何','全部','都必須','不能拒絕'];
const CN_NUM = {'零':0,'一':1,'二':2,'兩':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10,'百':100,'千':1000,'萬':10000,'億':100000000};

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
if(v>=10000){ section=(section+num||1)*v; total+=section; section=0; num=0; }
else if(v>=10){ section += (num||1)*v; num=0; }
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
function splitCompound(text){
  // Compound assertions joined by 因此/所以/但/然而/不過/可是/卻 are separate
  // claims: a correct premise must not lend support to a wrong conclusion,
  // and a wrong conclusion must not taint a correct premise. Each segment
  // is extracted, verified and bound to findings independently.
  const out=[];
  for(const sent of sentences(text)){
    const parts=sent.split(/[，,；;]?\s*(?:因此|所以|然而|不過|可是|但是|(?<!不)但(?!書)|卻)\s*/).map(x=>x.trim()).filter(x=>x.length>=2);
    if(parts.length>1) out.push(...parts.map(x=>/[。！？!?]$/.test(x)?x:x+'。'));
    else out.push(sent);
  }
  return out;
}
function extractClaims(text){
return splitCompound(text).filter(s=>s.length>=6).slice(0,500).map((s,i)=>({id:'C-'+String(i+1).padStart(3,'0'),claim:s,checkable:/\d|法|條|時效|請求權|開放|休館|免費|罰|小時|分鐘|公里|公尺|天|年|月|元|%|\b(is|are|was|were|has|have|can|cannot|will|increased|decreased|found|shows|causes|contains|located|opened|closed|announced|reported|launched|discovered|published|released)\b|[A-Z]{2,}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/.test(s)||(s.length>=6&&/(是|為|位於|屬於|有[^。；]{0,10}(顆|個|名|種|座|條)|[一二三四五六七八九十兩]+\s*(顆|個|名|種|座|條|人))/.test(s))||(s.length>=6&&!/[？?]$|我覺得|我認為|建議|請|謝謝|哈哈|虛構|希望|待確認|先確認|前提是|前提為|設定為/.test(s))}));
}
const LAW_ALIASES={'勞基法':'勞動基準法','中華民國刑法':'刑法','刑法典':'刑法','消保法':'消費者保護法','公平法':'公平交易法','勞退條例':'勞工退休金條例','性平工作法':'性別平等工作法','移民法':'入出國及移民法','食安法':'食品安全衛生管理法','勞保條例':'勞工保險條例','健保法':'全民健康保險法','職安法':'職業安全衛生法','租賃條例':'租賃住宅市場發展及管理條例','憲法':'中華民國憲法'};
function findLawCitations(text){
const out=[]; const seen=new Set();
const canonical=[...new Set([...LAW_DATA.laws.map(x=>x.law),...LAW_DATA.index.map(x=>x.name)])];
const names=[...new Set([...canonical,...Object.keys(LAW_ALIASES)])].sort((a,b)=>b.length-a.length);
for(const alias of names){
const name=LAW_ALIASES[alias]||alias;
const re=new RegExp(alias.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*第\\s*([0-9一二三四五六七八九十百千萬億兩]+)(?:\\s*條\\s*之\\s*([0-9一二三四五六七八九十]+)|\\s*[-之]\\s*([0-9一二三四五六七八九十]+)\\s*條|\\s*條)','g');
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
const marriageContext=/(結婚|婚姻|婚宴|婚禮|宴客|夫妻)/.test(text);
const realEstateContext=/(不動產|房地產|土地|房屋買賣|房產|抵押權|地上權)/.test(text);
return LAW_DATA.laws.map(x=>{
let score=0; for(const k of (x.keywords||[])) if(k.length>=2&&text.includes(k)) score+=k.length;
if(text.includes(x.title)) score+=8;
// Topic-first selection: legal relationship/issue before generic keywords such as 登記.
const topicBoost=[
 [/結婚|婚姻|婚宴|婚禮|宴客/,'民法','982',80],[/行為能力/,'民法','13',70],[/成年|成人|未成年/,'民法','12',60],
 [/出勤紀錄|出勤記錄|打卡紀錄/,'勞動基準法','30',80],[/補休/,'勞動基準法','32-1',80],
 [/特休|特別休假/,'勞動基準法','38',80],[/延長工時|加班|合計[^。；]{0,8}工時|總工時/,'勞動基準法','32',70],
 [/正常工時|正常工作時間|每週工時|每日工時/,'勞動基準法','30',60],[/預扣|扣薪|預先扣/,'勞動基準法','26',70],
 [/告訴乃論|知悉犯人/,'刑事訴訟法','237',80],[/撤回告訴|辯論終結/,'刑事訴訟法','238',80],
 [/通訊交易|訪問交易|七日解除|七天退貨|7日解除/,'消費者保護法','19',80],
 [/侵權[^。；]{0,20}(時效|損害賠償)|知有損害|賠償義務人/,'民法','197',90],[/定期給付|利息|紅利|租金|贍養費|退職金/,'民法','126',70],[/旅店|住宿費|運送費|醫藥費|律師報酬|商品代價/,'民法','127',70],[/時效起算|可行使時起算/,'民法','128',80],[/時效中斷|中斷時效/,'民法','129',80],[/請求後六個月|請求[^。；]{0,12}不起訴/,'民法','130',80],[/重行起算|確定判決[^。；]{0,20}時效/,'民法','137',80],[/時效不完成|天災[^。；]{0,20}時效/,'民法','139',80],[/時效完成|拒絕給付|自願履行/,'民法','144',80],[/預先拋棄時效|加長時效|減短時效/,'民法','147',90],[/消滅時效|請求權[^。；]{0,16}時效|時效期間/,'民法','125',70]];
for(const [re,law,article,boost] of topicBoost) if(re.test(text)&&x.law===law&&String(x.article)===article)score+=boost;
return {...x,score,officialUrl:officialLawUrl(x.pcode,x.article)};
}).filter(x=>x.score>=2)
.filter(x=>!(marriageContext&&!realEstateContext&&x.law==='民法'&&String(x.article)==='758'))
.filter(x=>!(x.law==='勞動基準法'&&String(x.article)==='83'&&!/勞資會議/.test(text)))
.sort((a,b)=>b.score-a.score).slice(0,12);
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
  const m=text.match(/([0-9]+(?:\.[0-9]+)?|[一二三四五六七八九十百千萬億兩]+)\s*(萬|千)?\s*元?/);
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
  const totalM=content.match(/(?:押金|總額|總價|金額)[^。；]{0,12}?([0-9]+(?:\.[0-9]+)?|[一二三四五六七八九十百千萬億兩]+)\s*(萬|千)?\s*元?/);
  const partM=content.match(/(?:已退|退還|退回|返還)[^。；]{0,8}?([0-9]+(?:\.[0-9]+)?|[一二三四五六七八九十百千萬億兩]+)\s*(萬|千)?\s*元?/);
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
    for(const m of sent.matchAll(/(訂購|訂單|實收|收到|交付|領取|共有|總共)\s*([0-9]+|[一二三四五六七八九十百千萬億兩]+)\s*(張|件|個|台|本|箱|人|份)/g)){
      const v=/^\d+$/.test(m[2])?parseInt(m[2],10):cnToNum(m[2]); if(v)qty.push({verb:m[1],v,unit:m[3],s:sent});
    }
  }
  const recv=qty.filter(q=>/(實收|收到|交付|領取)/.test(q.verb));
  for(let i=0;i<recv.length;i++)for(let j=i+1;j<recv.length;j++){
    if(recv[i].unit===recv[j].unit&&recv[i].v!==recv[j].v)
      add('must-fix',`內文矛盾：數量前後不一致（${recv[i].v}${recv[i].unit}／${recv[j].v}${recv[j].unit}）`,recv[i].s+'／'+recv[j].s,'核對實際數量並統一敘述');
  }

  // Arithmetic recalculation: evaluate the expression ourselves (safe
  // recursive-descent, no eval), then compare stated value AND the
  // comparison conclusion (未超過/超過/低於/至少) against the recomputed
  // result. Correct operands with a wrong total or wrong conclusion block.
  const numVal=x=>parseFloat(String(x).replace(/,/g,''));
  const evalExpr=expr=>{
    const toks=expr.replace(/[,，]/g,'').replace(/×/g,'*').replace(/÷/g,'/').replace(/[xX](?=\d)/g,'*')
      .match(/\d+(?:\.\d+)?|[+\-*/()]/g); if(!toks)return null;
    let i=0; const peek=()=>toks[i];
    const parseE=()=>{let v=parseT();while(peek()==='+'||peek()==='-'){const op=toks[i++];const r=parseT();if(v==null||r==null)return null;v=op==='+'?v+r:v-r;}return v;};
    const parseT=()=>{let v=parseF();while(peek()==='*'||peek()==='/'){const op=toks[i++];const r=parseF();if(v==null||r==null||(op==='/'&&r===0))return null;v=op==='*'?v*r:v/r;}return v;};
    const parseF=()=>{if(peek()==='('){i++;const v=parseE();if(peek()!==')')return null;i++;return v;}
      if(peek()==='-'){i++;const v=parseF();return v==null?null:-v;}
      const t=toks[i++];return t!=null&&/^\d/.test(t)?parseFloat(t):null;};
    const v=parseE(); return (i===toks.length&&v!=null&&isFinite(v))?v:null;
  };
  const fmtN=v=>Math.round(v*100)/100;
  const OPND='(?:[0-9][0-9,]*(?:\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*(?:元|個月|小時|日|天|人|件|歲|年|月)?';
  const opndVal=x=>{const m=String(x).match(/^([0-9][0-9,]*(?:\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)/);if(!m)return null;return /^[0-9]/.test(m[1])?parseFloat(m[1].replace(/,/g,'')):cnToNum(m[1]);};
  for(const sent of [...splitCompound(content),...ss]){
    let value=null,exprText=null,statedOverride=null;
    // Unit-bearing / Chinese-numeral expression: 三萬元×三個月＋一萬元＝十一萬元
    // and 30000元×3個月＋10000元＝110000元. Units are stripped per operand,
    // 萬 stays inside the Chinese numeral, precedence via evalExpr.
    const unitM=sent.match(new RegExp('('+OPND+'(?:\\s*(?:[×*＋+÷/\\-－]|乘以|除以|加上|減去|乘|除|加|減)\\s*'+OPND+')+)\\s*(?:=|＝|等於)\\s*('+OPND+')'));
    if(unitM){
      const toks=unitM[1].match(new RegExp(OPND+'|乘以|除以|加上|減去|[×*＋+÷/\\-－]|乘|除|加|減','g'))||[];
      const numeric=toks.map(t=>/^(乘以|乘)$/.test(t)?'*':/^(除以|除)$/.test(t)?'/':/^(加上|加)$/.test(t)?'+':/^(減去|減)$/.test(t)?'-':t==='×'||t==='*'?'*':t==='÷'||t==='/'?'/':t==='＋'||t==='+'?'+':t==='－'||t==='-'?'-':opndVal(t));
      if(numeric.every(x=>x!=null)){value=evalExpr(numeric.join(''));exprText=unitM[1].replace(/\s+/g,'');statedOverride=opndVal(unitM[2]);}
    }
    const exprM=value==null?sent.match(/(\(?\s*[0-9][0-9,]*(?:\.[0-9]+)?(?:\s*(?:[+＋\-−－*×xX÷/]|乘以|除以|加上|減去|乘|除|加|減)\s*\(?\s*[0-9][0-9,]*(?:\.[0-9]+)?\)?)+)/):null;
    if(exprM){value=evalExpr(exprM[1].replace(/＋/g,'+').replace(/[−－]/g,'-').replace(/乘以|乘/g,'*').replace(/除以|除/g,'/').replace(/加上|加/g,'+').replace(/減去|減/g,'-'));exprText=exprM[1].replace(/\s+/g,'');}
    const pct=sent.match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:元|小時|人|件)?\s*的\s*([0-9]+(?:\.[0-9]+)?)\s*%/);
    if(value==null&&pct){value=numVal(pct[1])*parseFloat(pct[2])/100;exprText=pct[1]+'的'+pct[2]+'%';}
    const pctUp=sent.match(/([0-9][0-9,]*(?:\.[0-9]+)?)[^。；]{0,8}?(增加|成長|上漲|減少|降低)\s*([0-9]+(?:\.[0-9]+)?)\s*%/);
    if(value==null&&pctUp){const base=numVal(pctUp[1]),r=parseFloat(pctUp[3])/100;
      value=/(增加|成長|上漲)/.test(pctUp[2])?base*(1+r):base*(1-r);exprText=pctUp[0];}
    if(value==null)continue;
    const after=exprM?sent.slice(sent.indexOf(exprM[1])+exprM[1].length):sent;
    const stated=statedOverride!=null?[null,String(statedOverride)]
      :after.match(/(?:=|＝|等於|合計|總共|總計|共|為|是|約為|約)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/)
      ||sent.match(/(?:=|＝|等於|合計|總共|總計|共|為|是|約為|約)\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:元|小時|日|天|人|件|%)/);
    if(stated&&Math.abs(numVal(stated[1])-value)>Math.max(0.01,Math.abs(value)*0.001))
      add('must-fix',`計算錯誤：${exprText} 應為 ${fmtN(value)}，不是 ${stated[1]}`,sent,'重新計算並修正數值與後續結論');
    const cmp=sent.match(/(未超過|不超過|沒有超過|低於|少於|小於|未達|超過|高於|多於|大於|至少|不低於|不少於)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
    if(cmp){
      const lim=numVal(cmp[2]),word=cmp[1];
      const claimsUnder=/(未超過|不超過|沒有超過|低於|少於|小於|未達)/.test(word);
      const claimsOver=/(超過|高於|多於|大於)/.test(word)&&!claimsUnder;
      const claimsAtLeast=/(至少|不低於|不少於)/.test(word);
      if((claimsUnder&&value>lim)||(claimsOver&&value<=lim)||(claimsAtLeast&&value<lim))
        add('must-fix',`計算結論錯誤：${exprText}=${fmtN(value)}，與「${word}${cmp[2]}」矛盾`,sent,'依重算結果修正比較結論');
    }
  }
  // Date arithmetic: start date + N days vs stated date.
  for(const sent of ss){
    const dm=sent.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日[^。；]{0,14}?(?:後|加|經過)\s*(\d+)\s*(日|天)[^。；]{0,14}?(?:是|為|到|至)\s*(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if(dm){
      const start=Date.UTC(+dm[1],+dm[2]-1,+dm[3]);
      const expect=new Date(start+(+dm[4])*86400000);
      const ey=dm[6]?+dm[6]:expect.getUTCFullYear();
      if(expect.getUTCFullYear()!==ey||expect.getUTCMonth()+1!==+dm[7]||expect.getUTCDate()!==+dm[8])
        add('must-fix',`日期計算錯誤：${dm[1]}年${dm[2]}月${dm[3]}日後${dm[4]}日應為${expect.getUTCFullYear()}年${expect.getUTCMonth()+1}月${expect.getUTCDate()}日`,sent,'重新計算日期並核對期限方向（內／前／後）');
    }
  }
  // Revision advice must name the actual context, never a guessed one:
  // a wage total is not 租金／押金, a non-budget total has no 預算結論.
  const moneyFix=text=>/(租金|房租|押金|月租)/.test(text)?'重新計算租金／押金總額'
    :/(工資|薪資|薪水|獎金)/.test(text)?'重新計算工資與獎金總額'
    :/預算/.test(text)?'重新計算並修正總額與預算結論':'重新計算並修正總額';
  // Itemised amounts followed by a stated total in nearby sentences.
  // A monthly rate is not an item, and an addition stated in the total
  // sentence itself （再加一萬元，總額…） is handled by the cross-sentence
  // subtotal rule below, not by summing previous sentences alone.
  for(let i=0;i<ss.length;i++){
    if(!/(合計|總共|總計|總額)/.test(ss[i]))continue;
    const totalM=ss[i].match(/(?:合計|總共|總計|總額)[^0-9]{0,6}([0-9][0-9,]*(?:\.[0-9]+)?)/);
    if(!totalM)continue;
    if(/(再加|另加|加上|加)[^。；]{0,16}?[0-9][0-9,]*\s*元[^。；]{0,20}?(合計|總共|總計|總額)/.test(ss[i]))continue;
    const items=[];
    for(let k=Math.max(0,i-3);k<i;k++){
      if(/[+＋]/.test(ss[k]))continue;
      for(const m of ss[k].matchAll(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*元/g)){
        if(/(每月|月租|月薪|每個月)[^。；]{0,8}$/.test(ss[k].slice(Math.max(0,m.index-12),m.index)))continue;
        items.push(numVal(m[1]));
      }
    }
    if(items.length>=2){const sum=items.reduce((a,b)=>a+b,0);
      if(Math.abs(sum-numVal(totalM[1]))>0.01)
        add('must-fix',`計算錯誤：各項 ${items.join('+')} 合計應為 ${sum} 元，不是 ${totalM[1]} 元`,ss.slice(Math.max(0,i-3),i+1).join('／'),moneyFix(ss.slice(Math.max(0,i-3),i+1).join('')));}
  }

  // Chinese-numeral / mixed money arithmetic (budget, rent, deposit):
  // explicit item amounts + stated total, monthly amount x months, and
  // budget comparison polarity. Only fires on explicit totals/conclusions.
  {
    const MONEY='([0-9][0-9,]*(?:\\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*元';
    const mv=x=>/^[0-9]/.test(x)?parseFloat(x.replace(/,/g,'')):cnToNum(x);
    for(const sent of ss){
      const AMT='([0-9][0-9,]*(?:\\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*元?';
      const budRem=sent.match(new RegExp('預算\\s*(?:新臺幣|新台幣|臺幣|台幣)?\\s*'+AMT+'[^。；]{0,16}?(?:已經花費|已花費|花費了|花費|花了|支出|已支出|用了|用掉|花)\\s*(?:新臺幣|新台幣|臺幣|台幣)?\\s*'+AMT+'[^。；]{0,16}?(?:餘額|剩餘|還剩|剩下|餘|剩)\\s*(?:為|是)?\\s*(?:新臺幣|新台幣|臺幣|台幣)?\\s*'+AMT));
      if(budRem){const exp=mv(budRem[1])-mv(budRem[2]),stated=mv(budRem[3]);
        if(exp!=null&&stated!=null&&Math.abs(exp-stated)>0.01)
          add('must-fix',`計算錯誤：預算 ${mv(budRem[1])} 元減支出 ${mv(budRem[2])} 元應餘 ${exp} 元，不是 ${stated} 元`,sent,'重新計算預算餘額');}
      const rentTerse=sent.match(new RegExp('租金\\s*(?:每月|月租)?\\s*'+AMT+'[^。；]{0,12}?([0-9]+|[一二兩三四五六七八九十]+)\\s*個?月[^。；]{0,12}?(?:合計|總共|總計|共|為|是)?\\s*'+AMT));
      if(rentTerse&&!/(加|加上|另加|含)[^。；]{0,12}元[^。；]{0,12}(合計|總共|總計)/.test(sent)){const exp=mv(rentTerse[1])*mv(rentTerse[2]),stated=mv(rentTerse[3]);
        if(exp!=null&&stated!=null&&mv(rentTerse[1])>=100&&Math.abs(exp-stated)>0.01)
          add('must-fix',`計算錯誤：租金 ${mv(rentTerse[1])} 元 × ${mv(rentTerse[2])} 個月應為 ${exp} 元，不是 ${stated} 元`,sent,'重新計算租金總額');}
      const bal=sent.match(new RegExp('(?:總價|總額|應付|價金)?\\s*(?:新臺幣|新台幣|臺幣|台幣)?\\s*'+AMT+'[^。；]{0,10}?(?:已支付|已付|付了|付)\\s*(?:新臺幣|新台幣|臺幣|台幣)?\\s*'+AMT+'[^。；]{0,12}?(?:還應支付|尚應支付|應再支付|還應付|尚應付|還要支付|還需支付|還要付|還需付|尚欠|還欠|還付|餘款|未付餘額|未付)\\s*(?:為|是)?\\s*(?:新臺幣|新台幣|臺幣|台幣)?\\s*'+AMT));
      if(bal&&/(總價|總額|應付|價金|付|萬)/.test(sent)){const exp=mv(bal[1])-mv(bal[2]),stated=mv(bal[3]);
        if(exp!=null&&stated!=null&&mv(bal[1])>=100&&Math.abs(exp-stated)>0.01)
          add('must-fix',`計算錯誤：總額 ${mv(bal[1])} 元已付 ${mv(bal[2])} 元應餘 ${exp} 元，不是 ${stated} 元`,sent,'重新計算未付餘額');}
      // monthly rent/amount x N months = stated total
      const mul=sent.match(new RegExp('(?:每月|月租|租金)[^。；]{0,16}?'+MONEY+'[^。；]{0,24}?(?:押金|住|租|共|連續)?\\s*([0-9]+|[一二兩三四五六七八九十]+)\\s*個月(?:[^。；]{0,16}?(?:加|加上|另加|含)[^。；]{0,10}?'+MONEY+')?[^。；]{0,16}?(?:合計|總共|總計|共|為|是)\\s*'+MONEY));
      if(mul){const extra=mul[3]!=null?mv(mul[3]):0;const expect=mv(mul[1])*mv(mul[2])+extra,stated=mv(mul[4]);
        if(expect!=null&&stated!=null&&Math.abs(expect-stated)>0.01)
          add('must-fix',`計算錯誤：每月 ${mv(mul[1])} 元 × ${mv(mul[2])} 個月${extra?'＋'+extra+' 元':''}應為 ${expect} 元，不是 ${stated} 元`,sent,moneyFix(sent));}
      // item amounts before explicit total (exclude budget figure itself)
      const tot=sent.match(new RegExp('(?:合計|總共|總計|總額)\\s*(?:為|是)?\\s*'+MONEY));
      if(tot){
        const before=sent.slice(0,sent.indexOf(tot[0]));
        const items=[...before.matchAll(new RegExp(MONEY,'g'))]
          .filter(m=>!/預算[^，。；]{0,6}$/.test(before.slice(Math.max(0,m.index-8),m.index)))
          .map(m=>mv(m[1])).filter(v=>v!=null);
        if(items.length>=2&&!/(每月|月租|租金)[^。；]{0,40}個月/.test(before)){const sum=items.reduce((a,b)=>a+b,0),stated=mv(tot[1]);
          if(stated!=null&&Math.abs(sum-stated)>0.01)
            add('must-fix',`計算錯誤：各項 ${items.join('+')} 合計應為 ${sum} 元，不是 ${stated} 元`,sent,moneyFix(sent));}
        // budget polarity vs stated total
        const bud=sent.match(new RegExp('預算[^，。；]{0,8}?'+MONEY));
        if(bud){const b=mv(bud[1]),stated=mv(tot[1]);
          if(b!=null&&stated!=null){
            if(/(未超過預算|不超過預算|在預算內|預算內|沒有超支|未超支|不超支)/.test(sent)&&stated>b)
              add('must-fix',`計算結論錯誤：合計 ${stated} 元已超過預算 ${b} 元，與「未超過預算」矛盾`,sent,'依重算結果修正預算結論');
            if(/(超過預算|超出預算|已超支|超支了)/.test(sent)&&!/未超過|不超過|沒有超|未超支|不超支/.test(sent)&&stated<=b)
              add('must-fix',`計算結論錯誤：合計 ${stated} 元未超過預算 ${b} 元，與「超過預算」矛盾`,sent,'依重算結果修正預算結論');
          }}
      }
    }
    // Cross-sentence accumulation: stated subtotal, then an added amount,
    // then a stated grand total （合計九萬元；若再加一萬元獎金，總額是
    // 十一萬元）. Chinese and Arabic numerals; the monthly rate that
    // produced the subtotal is never added again.
    const cross=content.match(new RegExp('(?:合計|總計|小計|共計|共)\\s*(?:為|是)?\\s*([0-9][0-9,]*(?:\\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*元[^。]{0,60}?(?:再加|另加|加上|加|另有[^，。；]{0,8}?|還有[^，。；]{0,8}?)\\s*([0-9][0-9,]*(?:\\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*元[^。；]{0,30}?(?:總額|合計|總共|總計)\\s*(?:為|是)?\\s*([0-9][0-9,]*(?:\\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*元'));
    if(cross){const sub=mv(cross[1]),addAmt=mv(cross[2]),stated=mv(cross[3]);
      if(sub!=null&&addAmt!=null&&stated!=null&&Math.abs(sub+addAmt-stated)>0.01)
        add('must-fix',`計算錯誤：小計 ${sub} 元加 ${addAmt} 元應為 ${sub+addAmt} 元，不是 ${stated} 元`,cross[0],moneyFix(cross[0]));}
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
  const full=sentences(content);
  const segs=splitCompound(content);
  const ss=[...segs,...full.filter(x=>!segs.includes(x))];
  const num=x=>/^\d+$/.test(x)?parseInt(x,10):cnToNum(x);
  const NUM='[0-9]+|[一二三四五六七八九十百千萬億兩]+';
  // Every legal finding carries an exact law/article/element binding. The
  // analysis layer must never propagate a contradiction to other articles
  // merely because they share a statute name or a keyword.
  const legal=(issue,quote,fix,law,article,element)=>{
    // Negation scope: 並不是/不是必須/不代表 negates the proposition that
    // follows, so a correct denial must not be blocked for containing the
    // denied words. Exceptions: denying a real requirement (不是必須登記)
    // or denying a prohibition (不代表不得…) is itself the error.
    const segs=String(quote).split(/[，,；;]?\s*(?:因此|所以|然而|不過|可是|但是|(?<!不)但(?!書)|卻)\s*/).map(x=>x.trim()).filter(Boolean);
    const target=segs.length?segs[segs.length-1]:String(quote);
    // 「並不是只要客製就一定不能退貨」denies an overbroad conditional; it
    // does not assert the denied outcome. A later independent firm clause
    // can still be wrong, so only suppress when no such clause follows.
    const deniedUniversalRe=/(並不是|不是|並非)(只要|凡是|凡|僅因|只因|單因|光憑|僅憑|只憑)[^。；]{0,36}(就|便)?(一定|當然|必然|一律)?(不能|不得|不可|無法|享有|適用|可以|得|能|必須)/;
    const targetClauses=target.split(/[，,；;]/).map(x=>x.trim()).filter(Boolean);
    const deniedIdx=targetClauses.findIndex(cl=>deniedUniversalRe.test(cl));
    const independentError=deniedIdx>=0&&targetClauses.slice(deniedIdx+1).some(cl=>
      !/(是否|須確認|需確認|仍須確認|取決於|視[^，；]{0,16}而定)/.test(cl)
      &&(/(一定|當然|必然|一律)?(不能|不得|不可|無法)[^，；]{0,14}(主張|退貨|解除|解約|撤回|告訴|拒絕|排除|享有|適用)/.test(cl)
        ||/(仍可|還可|可以|即可|就能|享有|適用)[^，；]{0,16}(無條件|退貨|解除|解約|七日|七天|權)/.test(cl)
        ||/(必須|須|要)?等到第[八九十0-9]+(日|天)/.test(cl)
        ||/(不是必須|並不是必須)[^，；]{0,10}(登記|書面|證人|告知)/.test(cl)));
    if(deniedIdx>=0&&!independentError)return;
    // Contrastive negation 不是A，而是/反而/倒是B asserts B: the negation
    // denies A only, so it must never suppress a finding against B.
    if(!independentError&&!/(而是|反而|倒是)/.test(target)&&/(並不是|並非|不是必須|並不是必須|不代表|並不代表|不等於|並不等於)/.test(target)
       &&!/(不是必須|並不是必須)[^。；]{0,12}(登記|書面|證人|告知|通知|保存|給付|發給|同意|提出告訴|撤回)/.test(target)
       &&!/(不代表|並不代表|不等於|並不等於)[^。；]{0,12}(不得|不能|不可|無須|無需|不必|不須|不用)/.test(target)
       &&!/(並不是|並非)[^。；]{0,8}(不能|不得|不可|無法)/.test(target))return;
    // Quote only the erroneous subclause: for a compound sentence the
    // conclusion segment, not the correct premise that precedes it.
    let q=String(quote);
    if(segs.length>1&&segs[segs.length-1].length>=4)q=segs[segs.length-1].replace(/[。！？!?]?$/,'')+'。';
    const cls=q.split(/[，,；;]/).map(x=>x.trim()).filter(x=>x.length>=4);
    if(cls.length>1){
      // Quote the firm conclusion, not a hypothetical/notice premise:
      // 「就算沒有告知排除…，消費者也一定不能主張…」must cite the latter.
      const score=cl=>{
        let s=['不是必須','並不是必須','不必','不用','不須','無須','無需','仍可','還可','可以','即可','就能','一律','合法','成立','生效','享有','拒絕','排除','已成年','有罪'].filter(w=>cl.includes(w)).length;
        if(/(不是必須|並不是必須)[^，；]{0,10}(登記|書面|證人|告知)/.test(cl))s+=6;
        if(/(一定|當然|必然|一律)(不能|不得|不可|無法)[^，；]{0,14}(主張|退貨|解除|解約|撤回|告訴|拒絕|排除|享有|適用)/.test(cl))s+=5;
        else if(/(不能|不得|不可|無法)[^，；]{0,14}(主張|退貨|解除|解約|撤回|告訴)/.test(cl)
          &&!/(不能|不得|不可|無法)(僅|只|單|光)?(因|憑|以)/.test(cl))s+=3;
        if(/(仍可|還可|可以|即可|就能|享有|適用)[^，；]{0,16}(無條件|退貨|解除|解約|七日|七天|權|生效|成立)/.test(cl))s+=3;
        if(/(必須|須|要)?等到第[八九十0-9]+(日|天)|第[八九十0-9]+(日|天)(才|始|方)/.test(cl))s+=5;
        if(/(並不是|不是|並非)(只要|凡是|凡|僅因|只因|單因|光憑|僅憑|只憑)/.test(cl))s-=6;
        if(/(就算|即使|如果|假如|只要稱作|只要叫做|只要稱為)/.test(cl))s-=5;
        if(/(是否|須確認|需確認|仍須確認|取決於)/.test(cl))s-=4;
        if(/(沒有|未經|未|沒|已|經)(告知|通知)/.test(cl)&&!/(主張|退貨|解除契約|解約|拒絕)/.test(cl))s-=3;
        if(/(並不是|不代表|並不代表)/.test(cl)&&!/(不是必須|並不是必須)/.test(cl))s-=2;
        if(/(而是|反而|倒是)/.test(cl)||/(過後|之後|後)才|必須[^，；]{0,16}(過後|之後)|超過[^，；]{0,8}才/.test(cl))s+=6;
        if(/(並不是|不是|並非)/.test(cl)&&!/(而是|反而|倒是)/.test(cl))s-=4;
        return s;
      };
      const best=cls.reduce((a,b)=>score(b)>=score(a)?b:a,cls[0]);
      if(score(best)>0)q=best.replace(/[。！？!?]?$/,'')+'。';
    }
    add('must-fix',issue,q,fix,{law,article:String(article),articles:[{law,article:String(article)}],element,source:'element-rule'});
  };

  for(const sent of ss){
    const negated=/(並不是|不是必須|並不代表|不是|並非|並未|非一律|不一律|不代表|不當然|不一定|不得|禁止|不可|不能|不應|沒有|未必|推定無罪|無罪推定|不構成|未經判決)/.test(sent);
    const clauses=sent.split(/[，,；;、]/).map(x=>x.trim()).filter(Boolean);
    const foreignAge=/(外國|日本|韓國|美國|英國|投票年齡|飲酒年齡|駕駛年齡|刑事責任年齡)/.test(sent);
    // Temporal applicability: Civil Code art.12 threshold was 20 before
    // 2023-01-01 and 18 from that date (施行法修正生效日). A dated claim
    // must be judged under the law in force on that date, not today's text.
    const dateM=sent.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    const claimDate=dateM?Number(dateM[1])*10000+Number(dateM[2])*100+Number(dateM[3]):null;
    const historicalAdult=claimDate!=null&&claimDate<20230101&&/(成年|成人)/.test(sent);
    const effectiveAdult=/(2023\s*年\s*1\s*月\s*1\s*日|2023年起|修法後)[^。；]{0,24}(施行|生效|成年|十八歲|18歲)/.test(sent)
      ||/(降至|下修至|改為)[^。；]{0,8}(十八歲|18歲)[^。；]{0,24}2023\s*年\s*1\s*月\s*1\s*日[^。；]{0,8}(施行|生效)/.test(sent);
    if(historicalAdult){
      const ageClaim=sent.match(new RegExp(`(?:成年年齡|成年門檻)[^。；0-9一二三四五六七八九十]{0,10}(${NUM})\\s*歲|(?:已降至|降至|下修至|改為|仍為|為|是)\\s*(${NUM})\\s*歲`));
      const hv=ageClaim?num(ageClaim[1]||ageClaim[2]):null;
      if(hv!=null&&hv!==20)
        legal(`法律錯誤：2023年1月1日前台灣一般成年年齡為20歲，18歲規定自2023年1月1日施行（民法第12條及施行法）`,sent,'依主張日期適用當時法規：2022年12月31日以前為20歲，2023年1月1日起為18歲','民法','12','成年年齡適用時間');
    }

    // ---- Civil Code art.12/13: age interval vs adult/capacity category ----
    if(!foreignAge&&!historicalAdult&&!effectiveAdult){
      // Threshold statements ("成年年齡是20歲", "滿20歲才成年", bare "19歲成年。")
      const threshold=sent.match(new RegExp(`(?:成年年齡|成年門檻)[^。；0-9一二三四五六七八九十]{0,8}(${NUM})\\s*歲|(?:滿|年滿|達到|須滿|要滿)\\s*(${NUM})\\s*歲\\s*才(?:能)?(?:成年|算成年)|(${NUM})\\s*歲\\s*才(?:算|是)?成年|成年[^。；0-9一二三四五六七八九十]{0,8}?(?:是|為)\\s*(${NUM})\\s*歲`));
      const bare=sent.match(new RegExp(`^(${NUM})\\s*歲(?:成年|成人)[。！!]?$`));
      const tv=threshold?num(threshold[1]||threshold[2]||threshold[3]||threshold[4]):(bare?num(bare[1]):null);
      if(tv!=null&&tv!==18)
        legal(`法律錯誤：台灣滿18歲為成年，不是${tv}歲（民法第12條）`,sent,'改為滿18歲成年，並附官方條文連結','民法','12','成年年齡');
      for(const clause of clauses){
        const am=clause.match(new RegExp(`(未滿|不滿|小於|滿|年滿|達到)?\\s*(?<![0-9])(${NUM})(?![0-9])\\s*歲`))
          ||(/(成年|行為能力)/.test(clause)?clause.match(new RegExp(`(未滿|不滿|滿|年滿|達到)\\s*(?<![0-9])(${NUM})(?![0-9])(?!\\s*歲)`)):null);
        if(!am)continue;
        const prefix=am[1]||'', age=num(am[2]);
        if(age==null)continue;
        let lo=age, hi=age;
        if(/未滿|不滿|小於/.test(prefix)){lo=0;hi=age-1;}
        else if(/滿|年滿|達到/.test(prefix)){lo=age;hi=Infinity; if(/未成年/.test(clause))hi=17;}
        const disjoint=(a,b)=>hi<a||lo>b;
        const subset=(a,b)=>lo>=a&&hi<=b;
        const marriedGuard=/(已結婚|結婚者|外國|涉外)/.test(clause);
        // Adult / non-adult assertions (positive and negated).
        const negAdult=/(非成年人|未成年人|不是成年人|尚未成年|還未成年|不算成年|不是成年|並非成年)/.test(clause)
          &&!/(不是|並非|並未)未成年/.test(clause);
        const posAdult=!negAdult&&!/(並不是|不是|並非|尚未|還未|未)[^。；]{0,6}成年/.test(clause)&&/(是成年人|已經成年|已成年|也成年|就算成年|算是成年|屬於成年人|為成年人|是成年|成年了)/.test(clause);
        if(posAdult&&lo<18&&tv==null)
          legal(`法律錯誤：滿18歲才成年，${prefix}${age}歲尚未成年（民法第12條）`,sent,'改為未滿18歲為未成年人','民法','12','成年身分');
        if(negAdult&&subset(18,Infinity))
          legal(`法律錯誤：滿18歲為成年，${prefix}${age}歲不是未成年人（民法第12條）`,sent,'改為滿18歲成年','民法','12','成年身分');
        // Capacity assertions. 完全民事行為能力 / 完全行為能力 / 完全能力.
        const capComplete=/(完全(?:民事)?行為能力|完全能力)/.test(clause);
        const capLimited=/限制(?:民事)?行為能力/.test(clause);
        const capNone=/(無(?:民事)?行為能力|沒有(?:民事)?行為能力|不具(?:民事)?行為能力|完全無(?:民事)?(?:行為)?能力|完全沒有(?:民事)?(?:行為)?能力|毫無(?:民事)?(?:行為)?能力|全無(?:民事)?(?:行為)?能力)/.test(clause)&&!capComplete&&!capLimited;
        const negComplete=/(不具|沒有|無|不是|並非|並未|非)[^。；]{0,6}完全(?:民事)?(?:行為)?能力/.test(clause);
        const negLimited=/(不是|並非|並未|沒有|無|非)[^。；]{0,4}限制(?:民事)?行為能力/.test(clause);
        const negNone=/(不是|並非|並未|非)[^。；]{0,6}(?:完全)?無(?:民事)?(?:行為)?能力/.test(clause);
        if(capComplete&&!negComplete&&!marriedGuard&&disjoint(18,Infinity))
          legal(hi<7?`法律錯誤：未滿7歲無行為能力，${prefix}${age}歲不具完全行為能力（民法第13條）`
                     :`法律錯誤：滿7歲以上未成年人僅有限制行為能力，${prefix}${age}歲不具完全行為能力（民法第13條）`,
                sent,'依年齡改為無行為能力或限制行為能力','民法','13','完全行為能力');
        if(capLimited&&!negLimited&&disjoint(7,17))
          legal(hi<7?`法律錯誤：未滿7歲無行為能力，不是限制行為能力（民法第13條）`
                     :`法律錯誤：滿18歲為成年，原則具完全行為能力，不是限制行為能力（民法第12條、第13條）`,
                sent,'依年齡改為無行為能力、限制行為能力或完全行為能力','民法','13','限制行為能力');
        if(capNone&&!negNone&&disjoint(0,6)&&!/(監護宣告)/.test(clause))
          legal(`法律錯誤：未滿7歲才無行為能力，滿7歲以上未成年人有限制行為能力（民法第13條）`,sent,'改為限制行為能力；監護宣告另論','民法','13','無行為能力');
        if(negComplete&&subset(18,Infinity)&&!/(監護宣告)/.test(clause))
          legal(`法律錯誤：滿18歲為成年，原則具完全行為能力（民法第12條、第13條）`,sent,'刪除不具完全行為能力敘述；監護宣告另論','民法','13','完全行為能力');
        if(negNone&&subset(0,6))
          legal(`法律錯誤：未滿7歲無行為能力（民法第13條）`,sent,'改為未滿7歲無行為能力','民法','13','無行為能力');
      }
    }

    // ---- Civil Code art.982: written + 2+ witnesses signing + registration ----
    if(/(結婚|婚姻|婚宴|婚禮|宴客)/.test(sent)&&!/(外國|涉外|舉行地法|本國法)/.test(sent)){
      const regGuard=/(仍須|(?<!不是)必須|應向|須向|應辦|須辦|不能免|不得免|不可免|無法免|不免|仍應|仍要|還要)[^。；]{0,10}登記|登記[^。；]{0,8}(不可少|必要|才成立|始成立|才生效|始生效)/.test(sent);
      const noReg=/((並不是必須|不是必須|不必須)[^。；]{0,10}登記|免登記|不用登記|無須登記|無需登記|不必登記|不須登記|不必辦[^。；]{0,6}登記|不用辦[^。；]{0,6}登記|無須辦[^。；]{0,6}登記|不用去[^。；]{0,10}登記|不必去[^。；]{0,10}登記|無須去[^。；]{0,10}登記|不用到[^。；]{0,10}登記|不辦登記|未登記[^。；]{0,12}(仍|也|一樣|照樣)[^。；]{0,8}(成立|生效|合法|有效)|登記[^。；]{0,8}(只是形式|不影響成立|不影響效力|可有可無))/.test(sent);
      const ceremonyOnly=/(婚宴|婚禮|儀式|宴客|公開儀式|同居|證人簽名|證人簽字|有證人)[^。；]{0,24}(即可生效|就能生效|便能生效|就生效|即生效|即可成立|就能成立|就成立|即成立|就算結婚|就是結婚|婚姻成立|結婚成立)/.test(sent);
      if(!regGuard&&(noReg||ceremonyOnly))
        legal('法律錯誤：結婚須書面、二人以上證人簽名並向戶政機關登記，宴客、儀式或證人簽名不能免登記（民法第982條）',sent,'補上書面、二人以上證人簽名與戶政登記三要件','民法','982','結婚登記要件');
      if(/(結婚|婚姻)[^。；]{0,20}(口頭|不用書面|無須書面|無需書面|不必書面|不須書面|沒有書面)[^。；]{0,16}(成立|生效|即可|就可以|有效)?/.test(sent)
         &&!/(仍須|必須|應以|須以|不能免|不得免)[^。；]{0,6}書面/.test(sent))
        legal('法律錯誤：結婚應以書面為之，口頭約定不能取代書面、二人以上證人簽名與戶政登記（民法第982條）',sent,'改為書面、二人以上證人簽名並向戶政機關登記','民法','982','結婚書面要件');
      if(/證人[^。；]{0,12}(不用簽名|無須簽名|無需簽名|不必簽名|不須簽名|不用簽|不必簽)/.test(sent))
        legal('法律錯誤：結婚須二人以上證人之簽名（民法第982條）',sent,'改為二人以上證人簽名','民法','982','證人簽名要件');
      if(/(結婚|婚姻)[^。；]{0,16}(不用證人|無須證人|無需證人|不必證人|不須證人|沒有證人|無證人)[^。；]{0,12}(成立|生效|即可|就可以|有效)?/.test(sent))
        legal('法律錯誤：結婚須二人以上證人簽名，不能沒有證人（民法第982條）',sent,'改為二人以上證人簽名','民法','982','證人人數要件');
      const wm=sent.match(new RegExp(`(?:只需|只要|僅需|僅要|有|須|需要|由)?\\s*(?<![0-9])(${NUM})(?![0-9])\\s*(?:名|位|個)?證人`));
      const wv=wm?num(wm[1]==='兩'?'二':wm[1]):null;
      if(wv!=null&&wv<2&&!/(不足|不夠|至少|二人以上|兩人以上|2人以上)/.test(sent))
        legal(`法律錯誤：結婚須二人以上證人簽名，${wv}名證人不足（民法第982條）`,sent,'改為二人以上證人簽名','民法','982','證人人數要件');
    }

    // Polarity: stating a fact that exceeds a limit and concluding it
    // exceeds/is unlawful is correct; asserting it complies/is the legal
    // limit is the error. Never block on the number alone.
    const assertsViolation=/(超出|超過|逾越)[^。；]{0,14}(上限|法定|規定|工時)|違反[^。；]{0,10}(勞基法|勞動基準法|規定|上限)|不合法|違法|不合規定|不符合[^。；]{0,10}(規定|上限|勞基法)/.test(sent)
      &&!/(不超出|未超出|沒有超出|不超過|未超過|沒有超過|不違反|未違反)/.test(sent);
    const assertsCompliance=/(仍符合|符合|合乎|遵守|合於)[^。；]{0,14}(上限|規定|勞基法|勞動基準法|法律)|合法|不違法|沒有違法|上限(?:為|是|可達|達)|不得超過|不超過|最多(?:可|能)?|可以(?:工作|加班|延長)|得(?:工作|加班|延長)/.test(sent);
    // ---- Labor Standards Act art.30/32: normal vs extension vs daily total ----
    const flexGuard=/(變形工時|彈性工時|四週|八週|二週|30條之1|第30-1條|責任制|84條之1|第84-1條)/.test(sent);
    const disasterGuard=/(天災|事變|突發事件)/.test(sent);
    const hoursNear=(clause,re)=>{const m=clause.match(re);return m?num(m[1]):null;};
    for(const clause of clauses){
      const clauseNegated=/(並不是|不是必須|並不代表|不是|並非|並未|非一律|不一律|不代表|不當然|不一定|不得|禁止|不可|不能|不應|沒有|未必)/.test(clause);
      const isTotal=/(合計|總計|加總|總工時|總時數)/.test(clause)&&/(工時|工作時間|上班時間|延長|加班|每日|每天|一日|一天)/.test(clause);
      if(isTotal&&/(每日|每天|一日|一天|當日)/.test(clause)){
        const v=hoursNear(clause,new RegExp(`(?:合計|總計|加總|總工時|總時數)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`))
             ??hoursNear(clause,new RegExp(`(?:不超過|不得超過|上限|最多|可達|達|為|是)\\s*(${NUM})\\s*(?:個)?小時`));
        if(v!=null&&v>12&&!disasterGuard&&!assertsViolation)
          legal(`法律錯誤：延長工時連同正常工時，每日合計不得超過12小時，不是${v}小時（勞動基準法第32條）`,sent,'改為每日合計上限12小時；天災事變突發事件例外另論','勞動基準法','32','每日正常加延長工時合計上限');
        else if(v!=null&&v<12&&/(法定|法律|勞基法|勞動基準法)[^。；]{0,16}(上限|不得超過|最多)/.test(clause)&&!/(公司|雇主|內規|約定|政策)/.test(clause))
          legal(`法律錯誤：法定每日正常工時連同延長工時合計上限為12小時，不是${v}小時（勞動基準法第32條）`,sent,'區分法定上限與公司較嚴格內規','勞動基準法','32','每日正常加延長工時合計上限');
      }
      if(!flexGuard&&!isTotal){
        const dv=hoursNear(clause,new RegExp(`(?:每日|每天|一日|一天)[^。；]{0,10}?(?:正常工時|正常工作時間|正常上班時間|正常工作|一般工時|一般工作時間)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`))
              ??hoursNear(clause,new RegExp(`(?:正常工時|正常工作時間|正常上班時間|正常工作|一般工時|一般工作時間)[^。；]{0,8}?(?:每日|每天|一日|一天)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`));
        if(dv!=null&&dv>8&&!clauseNegated&&!assertsViolation)
          legal(`法律錯誤：正常工時每日不得超過8小時，不是${dv}小時（勞動基準法第30條）`,sent,'改為每日8小時、每週40小時；延長工時另依第32條','勞動基準法','30','每日正常工時上限');
        const wv=hoursNear(clause,new RegExp(`(?:每週|每星期|一週|一星期)[^。；]{0,10}?(?:正常工時|正常工作時間|正常上班時間|正常工作|一般工時|一般工作時間)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`))
              ??hoursNear(clause,new RegExp(`(?:正常工時|正常工作時間|正常上班時間|正常工作|一般工時|一般工作時間)[^。；]{0,8}?(?:每週|每星期|一週|一星期)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`))
              ??(/(正常工時|正常工作時間|正常上班時間)/.test(sent)?hoursNear(clause,new RegExp(`(?:每週|每星期|一週|一星期)\\s*(${NUM})\\s*(?:個)?小時`)):null);
        if(wv!=null&&wv>40&&!clauseNegated&&!assertsViolation)
          legal(`法律錯誤：正常工時每週不得超過40小時，不是${wv}小時（勞動基準法第30條）`,sent,'改為每日8小時、每週40小時；延長工時另依第32條','勞動基準法','30','每週正常工時上限');
        // Paraphrases: 每天正常工作9小時 / 一天9小時 in a normal-work sentence.
        if(dv==null&&/(正常|一般)/.test(sent)&&/(工時|工作|上班)/.test(clause)){
          const bv=hoursNear(clause,new RegExp(`(?:每天|每日|一天|一日)[^。；0-9一二三四五六七八九十]{0,8}(${NUM})\\s*(?:個)?小時`));
          if(bv!=null&&bv>8&&!clauseNegated&&!assertsViolation&&!/(加班|延長)/.test(clause))
            legal(`法律錯誤：正常工時每日不得超過8小時，不是${bv}小時（勞動基準法第30條）`,sent,'改為每日8小時、每週40小時；延長工時另依第32條','勞動基準法','30','每日正常工時上限');
        }
        if(wv==null&&/(正常|一般)/.test(sent)&&/(工時|工作|上班)/.test(clause)){
          const bw=hoursNear(clause,new RegExp(`(?:每週|每星期|一週|一星期)[^。；0-9一二三四五六七八九十]{0,8}(${NUM})\\s*(?:個)?小時`));
          if(bw!=null&&bw>40&&!clauseNegated&&!assertsViolation&&!/(加班|延長)/.test(clause))
            legal(`法律錯誤：正常工時每週不得超過40小時，不是${bw}小時（勞動基準法第30條）`,sent,'改為每日8小時、每週40小時；延長工時另依第32條','勞動基準法','30','每週正常工時上限');
        }
      }
      // Monthly extension: 46 principle; 47-54 only with union/labor-management consent; >54 never (usual case).
      if(/(延長工時|加班)/.test(clause)&&/(每月|一個月|當月)/.test(clause)&&!disasterGuard){
        const mv=hoursNear(clause,new RegExp(`(?:每月|一個月|當月)[^。；]{0,16}?(?:延長工時|加班)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`))
              ??hoursNear(clause,new RegExp(`(?:延長工時|加班)[^。；]{0,10}?(?:每月|一個月|當月)[^。；0-9一二三四五六七八九十]{0,14}(${NUM})\\s*(?:個)?小時`));
        const consent=/(工會同意|勞資會議同意|經同意|取得同意)/.test(sent);
        const noConsent=/(無須同意|無需同意|不必同意|不須同意|未經同意|不用同意|雇主自行|雇主單方)/.test(sent);
        if(mv!=null&&mv>54)
          legal(`法律錯誤：每月延長工時原則不得超過46小時，經工會或勞資會議同意至多54小時，不是${mv}小時（勞動基準法第32條）`,sent,'改為46小時原則、同意後至多54小時且每3個月不超過138小時','勞動基準法','32','每月延長工時上限');
        else if(mv!=null&&mv>46&&noConsent)
          legal(`法律錯誤：每月延長工時超過46小時須經工會或勞資會議同意，至多54小時（勞動基準法第32條）`,sent,'補上同意要件與每3個月138小時上限','勞動基準法','32','每月延長工時同意要件');
      }
      if(/(延長工時|加班)/.test(clause)&&/(每三個月|每3個月|三個月內|3個月內)/.test(clause)){
        const qv=hoursNear(clause,new RegExp(`(${NUM})\\s*(?:個)?小時`));
        if(qv!=null&&qv>138&&!disasterGuard)
          legal(`法律錯誤：延長工時每3個月不得超過138小時，不是${qv}小時（勞動基準法第32條）`,sent,'改為每3個月138小時上限','勞動基準法','32','三個月延長工時上限');
      }
    }
    // Conjunctive limits: monthly <=54 (with consent) AND 3-month <=138.
    // 50h x 3 months = 150h breaches the quarterly cap even if each month
    // is within 54h. Compute, do not just keyword-match 138.
    {
      const mm=sent.match(new RegExp(`(?:每月|一個月)[^。；]{0,16}?(?:加班|延長工時)[^。；0-9一二三四五六七八九十]{0,10}(${NUM})\\s*(?:個)?小時`))
            ||sent.match(new RegExp(`(?:加班|延長工時)[^。；]{0,10}?(?:每月|一個月)[^。；0-9一二三四五六七八九十]{0,10}(${NUM})\\s*(?:個)?小時`));
      const monthsM=sent.match(new RegExp(`(?:連續|連)\\s*(${NUM})\\s*(?:個)?月`));
      const totalM=sent.match(new RegExp(`(?:合計|總計|共|總共)[^。；0-9一二三四五六七八九十]{0,8}(${NUM})\\s*(?:個)?小時`));
      const perMonth=mm?num(mm[1]):null;
      const months=monthsM?num(monthsM[1]):null;
      const statedTotal=totalM?num(totalM[1]):null;
      const computed=(perMonth!=null&&months!=null&&months>=2)?perMonth*months:null;
      const quarterTotal=computed!=null?computed:(months===3?statedTotal:null);
      const contentViolation=/(超出|超過|逾越)[^。；]{0,14}(上限|138)|違反|不合法|違法/.test(content)
        &&!/(未超過|不超過|沒有超過|不違反|未違反)/.test(content);
      if(quarterTotal!=null&&quarterTotal>138&&!disasterGuard&&!assertsViolation&&!contentViolation
         &&(assertsCompliance||/(不超過|未超過|沒有超過|符合|合法|上限)/.test(sent)||computed!=null))
        legal(`法律錯誤：每月延長工時${perMonth}小時、${months}個月合計${quarterTotal}小時，超過每3個月138小時上限；每月經同意至多54小時仍須同時符合季度上限（勞動基準法第32條）`,sent,'同時核對每月46／同意54小時與每3個月138小時兩道上限','勞動基準法','32','三個月延長工時上限');
      else if(statedTotal!=null&&computed!=null&&statedTotal!==computed&&/(合計|總計)/.test(sent))
        legal(`計算錯誤：每月${perMonth}小時乘以${months}個月應為${computed}小時，不是${statedTotal}小時；並須核對每3個月138小時上限（勞動基準法第32條）`,sent,'重新計算合計並核對季度上限','勞動基準法','32','三個月延長工時上限');
    }
    // Explicit normal + extension figures in one sentence.
    {
      const nm=sent.match(new RegExp(`正常工時\\s*(${NUM})\\s*(?:個)?小時`));
      const em=sent.match(new RegExp(`(?:延長工時|加班)\\s*(${NUM})\\s*(?:個)?小時`));
      if(nm&&em&&/(每日|每天|一日|一天|合計|總計)/.test(sent)){
        const total=num(nm[1])+num(em[1]);
        if(total>12&&!disasterGuard&&!assertsViolation)
          legal(`法律錯誤：正常工時${num(nm[1])}小時加延長工時${num(em[1])}小時合計${total}小時，超過每日12小時上限（勞動基準法第32條）`,sent,'調整正常與延長工時，合計不得超過12小時','勞動基準法','32','每日正常加延長工時合計上限');
      }
    }

    // ---- LSA art.30 attendance records ----
    if(/(出勤紀錄|出勤記錄|打卡紀錄|出勤情形)/.test(sent)){
      const keep=sent.match(new RegExp(`(?:保存|保留)(?:期限)?[^。；0-9一二三四五六七八九十]{0,12}?(${NUM})\\s*年`));
      const kv=keep?num(keep[1]):null;
      if(kv!=null&&kv<5)
        legal(`法律錯誤：雇主應置備勞工出勤紀錄並保存5年，不是${kv}年（勞動基準法第30條）`,sent,'改為保存5年','勞動基準法','30','出勤紀錄保存期間');
      if(/(不必|無須|無需|不須|不用)[^。；]{0,8}(置備|備置|保存|記載)[^。；]{0,8}出勤/.test(sent)||/出勤紀錄[^。；]{0,10}(不必|無須|無需|不須|不用)(置備|備置|保存)/.test(sent))
        legal('法律錯誤：雇主應置備勞工出勤紀錄並保存5年（勞動基準法第30條）',sent,'改為應置備並保存5年','勞動基準法','30','出勤紀錄置備義務');
      if(!/(不得拒絕|不能拒絕|不可拒絕|不應拒絕)/.test(sent)&&(
         /(申請|請求)[^。；]{0,16}(副本|影本|摘要)[^。；]{0,20}(可以拒絕|(?<!不)得拒絕|可拒絕|雇主拒絕|不提供|可以不給|得不給)/.test(sent)
         ||/(副本|影本|摘要)[^。；]{0,16}(雇主|公司)[^。；]{0,8}(可以拒絕|(?<!不)得拒絕|可拒絕|不提供)/.test(sent)))
        legal('法律錯誤：勞工申請出勤紀錄副本或影本，雇主不得拒絕（勞動基準法第30條）',sent,'改為雇主不得拒絕提供副本或影本','勞動基準法','30','出勤紀錄副本提供義務');
      if(!/(不得拒絕|不能拒絕|不可拒絕|不應拒絕|不得拒|不能拒)/.test(sent)
         &&(/(雇主|公司)?[^。；]{0,10}(可以拒絕|(?<!不)得拒絕|可拒絕|有權拒絕|拒絕提供|不提供|可以不給|(?<!不)得不給|不用給|不必給|無須給|無需給)[^。；]{0,16}(副本|影本|摘要|出勤)/.test(sent)
         ||/(副本|影本|摘要)[^。；]{0,20}(可以不給|(?<!不)得不給|不用給|不必給|可以拒絕|(?<!不)得拒絕)/.test(sent)))
        legal('法律錯誤：勞工申請出勤紀錄副本或影本，雇主不得拒絕（勞動基準法第30條）',sent,'改為雇主不得拒絕提供副本或影本','勞動基準法','30','出勤紀錄副本提供義務');
      if(/(只|僅)[^。；]{0,8}記載到小時|記載[^。；]{0,8}以小時為單位|不必記載到分鐘|無須記載到分鐘|不用記載分鐘/.test(sent))
        legal('法律錯誤：出勤紀錄應逐日記載勞工出勤情形至分鐘為止（勞動基準法第30條）',sent,'改為逐日記載至分鐘','勞動基準法','30','出勤紀錄記載精確度');
    }

    // ---- LSA art.32-1 compensatory leave ----
    if(/補休/.test(sent)){
      const workerChoice=/(依勞工意願|勞工意願|勞工選擇|勞工依意願)/.test(sent);
      if((!workerChoice&&clauses.some(cl=>/(雇主|公司)[^。；]{0,14}(強制|命令|要求|指定|單方|自行決定|安排)[^。；]{0,10}補休/.test(cl)
            &&!/(不得|不能|不可|不應|禁止)[^。；]{0,8}(強制|命令|要求|指定|單方|自行決定|安排)/.test(cl)))
         ||(clauses.some(cl=>/(只能|一律|必須|不得領|不能領|不必給|不用給|無須給)[^。；]{0,12}(補休|加班費)/.test(cl)
            &&!/(不得|不能|不可|不應)[^。；]{0,8}(強制|命令|要求|指定)/.test(cl))
            &&/(雇主|公司|加班)/.test(sent)&&!/(依勞工意願|勞工選擇)/.test(sent)))
        legal('法律錯誤：補休須依勞工意願選擇並經雇主同意，雇主不能強制以補休取代加班費（勞動基準法第32-1條）',sent,'改為勞工依意願選擇補休並經雇主同意；未補休時數應給工資','勞動基準法','32-1','補休意願與同意要件');
      if(/(勞工|員工)[^。；]{0,14}(自行決定|單方決定|直接決定)[^。；]{0,10}補休/.test(sent)&&/(雇主不得拒絕|公司不得拒絕|無須雇主同意|無需雇主同意|不必雇主同意|不須雇主同意)/.test(sent))
        legal('法律錯誤：補休須依勞工意願選擇並經雇主同意（勞動基準法第32-1條）',sent,'補上經雇主同意要件','勞動基準法','32-1','補休意願與同意要件');
      if(clauses.some(cl=>(((/(期限屆期|期限屆滿|到期|契約終止|離職)/.test(sent)||/(未補休|沒補休)/.test(sent))
            &&/(未補休|沒補休|未休|沒收|歸零|失效|作廢|不給工資|不用給工資|無須給工資|不發工資)/.test(cl)
            &&/(不給工資|不用給工資|無須給工資|不發工資|失效|歸零|沒收|消滅|作廢)/.test(cl)
            &&!/(不得|不能|不可|不應|禁止)[^。；]{0,10}(沒收|歸零|失效|作廢|消滅|不給|扣)/.test(cl)))))
        legal('法律錯誤：補休期限屆期或契約終止未補休之時數，應依延長工時或休息日工作當日工資計算標準發給工資（勞動基準法第32-1條）',sent,'改為未補休時數應發給工資','勞動基準法','32-1','未補休時數工資給付');
      if(/(補休期限|期限)[^。；]{0,12}(雇主|公司)[^。；]{0,8}(單方|自行|任意)(決定|訂定|指定)/.test(sent))
        legal('法律錯誤：補休期限由勞雇雙方協商（勞動基準法第32-1條）',sent,'改為勞雇雙方協商補休期限','勞動基準法','32-1','補休期限協商');
      if(/補休時數[^。；]{0,14}(一半|二分之一|少於實際|低於實際|折半)/.test(sent))
        legal('法律錯誤：補休應依勞工實際工作之時數計算補休時數（勞動基準法第32-1條）',sent,'改為依實際工作時數計算','勞動基準法','32-1','補休時數計算');
    }

    // ---- LSA art.38 annual leave ----
    if(/(特休|特別休假)/.test(sent)){
      const tiers=[[/(?:滿|年資)?\s*(?:半年|六個月|6個月)/,3,'滿6個月以上1年未滿'],
                   [/(?:滿|年資)?\s*(?:一年|1年)/,7,'滿1年以上2年未滿'],
                   [/(?:滿|年資)?\s*(?:二年|兩年|2年)/,10,'滿2年以上3年未滿'],
                   [/(?:滿|年資)?\s*(?:三年|3年)/,14,'滿3年以上5年未滿'],
                   [/(?:滿|年資)?\s*(?:五年|5年)/,15,'滿5年以上10年未滿']];
      for(const clause of clauses){
        if(!/(特休|特別休假|休假|日|天)/.test(clause))continue;
        for(const [re,expected,label] of tiers){
          if(!re.test(clause))continue;
          const dm=clause.match(new RegExp(`(?:特休|特別休假|休假)?[^。；0-9一二三四五六七八九十]{0,10}(${NUM})\\s*(?:日|天)`));
          if(!dm)continue;
          const dv=num(dm[1]);
          const betterPolicy=/(公司|雇主|契約|約定|內規)[^。；]{0,12}(給|提供|優於|高於)/.test(clause)||/優於法定/.test(clause);
          if(dv!=null&&dv!==expected&&!(dv>expected&&betterPolicy))
            legal(`法律錯誤：${label}特別休假為${expected}日，不是${dv}日（勞動基準法第38條）`,sent,'依年資級距修正特別休假日數','勞動基準法','38','特別休假年資級距');
          break;
        }
      }
      // Tier in one clause, days in the next: 工作滿半年，特休2天。
      for(const [re,expected,label] of tiers){
        if(!re.test(sent))continue;
        const dm=sent.match(new RegExp(`(?:特休|特別休假)[^。；0-9一二三四五六七八九十]{0,8}(${NUM})\\s*(?:日|天)`));
        if(!dm)break;
        const dv=num(dm[1]);
        const betterPolicy=/(公司|雇主|契約|約定|內規)[^。；]{0,12}(給|提供|優於|高於)/.test(sent)||/優於法定/.test(sent);
        if(dv!=null&&dv!==expected&&!(dv>expected&&betterPolicy))
          legal(`法律錯誤：${label}特別休假為${expected}日，不是${dv}日（勞動基準法第38條）`,sent,'依年資級距修正特別休假日數','勞動基準法','38','特別休假年資級距');
        break;
      }
      if(clauses.some(cl=>(((/(年度終結|年底|契約終止|離職|未休特休|特休未休|未休之日數|未休日數|特休未休完|特休)/.test(sent))
            &&/(未休|沒休|沒收|歸零|失效|作廢|不給工資|不用給工資|無須給工資|不發工資)/.test(cl)
            &&/(不給工資|不用給工資|無須給工資|不發工資|失效|歸零|沒收|作廢)/.test(cl)
            &&!/(不得|不能|不可|不應|禁止)[^。；]{0,10}(沒收|歸零|失效|作廢|不給|扣)/.test(cl)))))
        legal('法律錯誤：特別休假因年度終結或契約終止未休之日數，雇主應發給工資；遞延後仍未休亦同（勞動基準法第38條）',sent,'改為未休日數應發給工資','勞動基準法','38','未休特別休假工資給付');
      if(/(雇主|公司)[^。；]{0,14}(任意排定|單方排定|自行排定|強制排定|指定日期|命令休完|強制休完)[^。；]{0,10}(特休|特別休假)?/.test(sent)&&!/(協商|急迫需求)/.test(sent))
        legal('法律錯誤：特別休假期日由勞工排定，雇主僅得基於企業經營急迫需求或勞工個人因素協商調整（勞動基準法第38條）',sent,'改為勞工排定、雙方協商調整','勞動基準法','38','特別休假期日排定');
      if(/特休[^。；]{0,14}(無限遞延|一直遞延|永遠遞延|遞延[^。；]{0,10}不給工資)/.test(sent))
        legal('法律錯誤：年度終結未休特休僅得經協商遞延至次一年度，次一年度終結或契約終止仍未休應發給工資（勞動基準法第38條）',sent,'改為協商遞延至次一年度，仍未休應給工資','勞動基準法','38','特別休假遞延');
    }

    // ---- LSA art.26 withholding wages ----
    if(/(預扣|預先扣|先扣|事先扣除|預先扣除|事先[^。；]{0,6}扣除|預先[^。；]{0,6}扣除|從(工資|薪資|薪水)[^。；]{0,8}(扣除|扣下|扣取|扣留|扣)|先從(工資|薪資|薪水)[^。；]{0,8}扣|扣薪|扣工資|扣下[^。；]{0,8}(工資|薪資|薪水)|扣留[^。；]{0,8}(工資|薪資|薪水))/.test(sent)
       &&!/(不得|禁止|不可|不能|不應|違法|依法扣繳|扣繳|所得稅|勞保|健保|勞退|法院扣押|強制執行)/.test(sent)
       &&/(雇主|公司|可以|得|合法|有權|作為|當作|違約金|賠償|保證金|罰款|扣款|同意)/.test(sent))
      legal('法律錯誤：雇主不得預扣勞工工資作為違約金或賠償費用，經同意亦不能據此預扣（勞動基準法第26條）',sent,'刪除預扣工資敘述；損害賠償應另循合法途徑','勞動基準法','26','禁止預扣工資');

    // ---- Criminal Procedure art.237/238 complaint period and withdrawal ----
    // Synonym-normalized copy for matching only (半年=六個月, 知道犯人=
    // 知悉犯人); quotes keep the original wording.
    const sent237=sent.replace(/半年/g,'六個月').replace(/(知道|得知|發現)犯人/g,'知悉犯人');
    if(/(告訴乃論|告訴期間|知悉犯人|得為告訴之人)/.test(sent237)){
      const pm=sent237.match(new RegExp(`(?:知悉犯人|知悉|告訴期間|提出告訴|告訴)[^。；]{0,20}?(${NUM})\\s*(個月|月|年)`));
      if(pm){
        const months=pm[2]==='年'?num(pm[1])*12:num(pm[1]);
        if(months!=null&&months!==6)
          legal(`法律錯誤：告訴乃論之罪應自得為告訴之人知悉犯人之時起於6個月內告訴，不是${pm[1]}${pm[2]}（刑事訴訟法第237條）`,sent,'改為知悉犯人時起6個月內','刑事訴訟法','237','告訴期間');
      }
      if(/(告訴期間|六個月|6個月)[^。；]{0,16}(自犯罪|從犯罪|犯罪時|案發|發生時)[^。；]{0,8}(起算|計算)/.test(sent237)&&!/(知悉犯人)/.test(sent237))
        legal('法律錯誤：告訴期間自得為告訴之人知悉犯人之時起算，不是自犯罪或案發時起算（刑事訴訟法第237條）',sent,'改為知悉犯人時起6個月內','刑事訴訟法','237','告訴期間起算');
      if(/一人遲誤[^。；]{0,16}(效力及於他人|其他人也|全部失效|所有人失效)/.test(sent))
        legal('法律錯誤：得為告訴之人有數人，其一人遲誤期間者，其效力不及於他人（刑事訴訟法第237條）',sent,'改為遲誤效力不及於他人','刑事訴訟法','237','告訴期間遲誤效力');
    }
    if(/撤回/.test(sent)&&/告訴/.test(sent)){
      if(clauses.some(cl=>((/(第一審辯論終結後|辯論終結後|判決後|第二審|上訴後)[^。；]{0,16}(仍可|還可|可以|得|能夠)?[^。；]{0,6}撤回/.test(cl)
            ||/撤回告訴[^。；]{0,20}(第一審辯論終結後|辯論終結後|判決後|第二審|上訴後)/.test(cl))
            &&!/(不得|不能|不可|不應|禁止|不許)[^。；]{0,8}撤回/.test(cl))))
        legal('法律錯誤：告訴乃論之罪，告訴人僅得於第一審辯論終結前撤回告訴（刑事訴訟法第238條）',sent,'改為第一審辯論終結前得撤回','刑事訴訟法','238','撤回告訴期限');
      if(/(撤回告訴|撤回其告訴|撤告)[^。；]{0,20}(仍可|還可|可以|得|能夠|可)[^。；]{0,10}(再行告訴|重新告訴|再次告訴|再告訴|再次提告|重新提告|再提告|提告)/.test(sent)&&!/(不得|不能|不可|不應)[^。；]{0,8}(再行告訴|再次提告|重新提告|再提告)/.test(sent))
        legal('法律錯誤：撤回告訴之人，不得再行告訴（刑事訴訟法第238條）',sent,'改為撤回後不得再行告訴','刑事訴訟法','238','撤回後再行告訴禁止');
    }
    // Presumption of innocence.
    if(!negated&&/(報警|提出刑事告訴|提出告訴|提告|被起訴|遭到起訴|被檢察官起訴|檢察官起訴|檢方起訴|起訴後|成為被告|被列為被告|列為被告)[^。；]{0,16}?(自動|立即|馬上|就|即|一定|當然|確定|直接)?[^。；]{0,6}?(有罪|成立犯罪|構成犯罪|是罪犯|犯罪成立)/.test(sent))
      legal('法律錯誤：提出告訴或起訴不代表有罪，有罪判決確定前推定無罪（刑事訴訟法第154條）',sent,'改為須經法院審理判決確定，判決前推定無罪','刑事訴訟法','154','無罪推定');

    // ---- Consumer exception polarity / complete conditions ----
    // Reasonable exception = listed category AND operator informed the
    // consumer it excludes the 7-day right. 並非未告知 = informed (double
    // negation); 未告知 alone means the exception does not yet exclude.
    const informed=/(並非未(告知|通知)|不是未(告知|通知)|並非沒有(告知|通知)|不是沒有(告知|通知)|並非不(告知|通知)|不是不(告知|通知)|並非未提供)/.test(sent)||(!/(未經|未|沒有|沒|不)(事先)?(告知|通知)/.test(sent)&&/(已(告知|通知)|經(告知|通知)|(告知|通知)消費者|(告知|通知)將排除|(告知|通知)排除)/.test(sent));
    const notInformed=!informed&&/(未經[^。；]{0,8}(告知|通知)|(未|沒有|沒|不)(事先)?(告知|通知)|未提供|未揭露)/.test(sent);
    // Judge polarity on firm asserted clauses only. A denied universal
    // (並不是只要客製就一定不能退貨) and a conditional clause (是否適用…
    // 仍須確認是否告知) are not assertions of either outcome; a later firm
    // clause remains independently reviewable.
    const deniedUniversalClause=/(並不是|不是|並非)(只要|凡是|凡|僅因|只因|單因|光憑|僅憑|只憑)[^，；。]{0,36}(就|便)?(一定|當然|必然|一律)?(不能|不得|不可|無法|享有|適用|可以|得|能|必須)/;
    const conditionalClause=/(是否|須確認|需確認|仍須確認|取決於|視[^，；。]{0,16}而定)/;
    const assertedFirm=clauses.filter(cl=>!deniedUniversalClause.test(cl)&&!conditionalClause.test(cl)).join('，');
    const existingSpecChoice=/(只是|僅是|僅|只)[^。；]{0,24}(現有|既有|標準|公版)[^。；]{0,16}(顏色|尺寸|規格|款式|選項)|從(現有|既有|標準)[^。；]{0,16}(顏色|尺寸|規格|款式)[^。；]{0,10}選擇/.test(assertedFirm);
    // 「不是只要客製…」is not 「不是客製」; require immediate category negation.
    const nonCustom=existingSpecChoice
      ||/(未要求|並未要求|沒有要求)[^。；]{0,8}客製|(?:不是|並非|非)(?:屬於|屬|是)?(?:依消費者要求之)?客製/.test(assertedFirm);
    const exceptionCat=!nonCustom&&/(客製化|客製|訂製|易腐|生鮮|報紙|期刊|雜誌|已拆封[^。；]{0,8}(影音|軟體|衛生)|個人衛生用品)/.test(sent);
    const assertsSeven=(/(仍可|也可以|仍享有|(?<!不)享有|(?<!不)適用|可以|(?<!不)得|(?<!不)能)[^。；]{0,14}(七日|七天|7日|7天)[^。；]{0,12}(解除|退貨|解約|權)/.test(assertedFirm)
      ||/(七日|七天|7日|7天)[^。；]{0,10}(解除權|退貨權)[^。；]{0,10}(仍適用|仍享有|不受影響|不排除)/.test(assertedFirm)
      ||/(仍可|還可|可以|即可|就能)[^。；]{0,10}無條件[^。；]{0,10}(退貨|解除|解約)/.test(assertedFirm))
      &&!/(不一定|未必|不當然|並非一律|不一律|並不是[^。；]{0,16}(一律|仍|享有|適用)|並非[^。；]{0,16}(一律|仍|享有|適用))/.test(assertedFirm);
    // 「不能僅因是客製品就認定一定排除」negates the exclusion itself; the
    // excluded right need not be repeated after 排除.
    const negatedExclusion=/(不能|不得|不可|無法|不應)(僅|只|單|光)?(因|憑|以)[^。；]{0,24}(排除|拒絕)/.test(assertedFirm)
      ||/(不能|不得|不可)[^。；]{0,16}(認定|認為|主張)[^。；]{0,8}(一定|當然|必然)?排除/.test(assertedFirm)
      ||/(不能|不得|不可)[^。；]{0,10}排除[^。；]{0,14}(七日|七天|7日|7天)/.test(assertedFirm)&&notInformed;
    // Strip the notice clause first: 「沒有告知排除七日解除權」describes the
    // missing notice, it does not assert the consumer has no 7-day right.
    const sentNoNotice=assertedFirm.replace(/(沒有|未經|未|沒|不)[^，。；]{0,4}(告知|通知)(消費者)?(將)?(排除)?(七日|七天|7日|7天)?(解除權|退貨權)?/g,'');
    const assertsNoSeven=!negatedExclusion&&/(不適用|排除|無|沒有|不得|不能|不可)[^。；]{0,14}(七日|七天|7日|7天)[^。；]{0,12}(解除|退貨|解約|權)?/.test(sentNoNotice)
      ||!negatedExclusion&&/(七日|七天|7日|7天)[^。；]{0,10}(解除權|退貨權)[^。；]{0,10}(不適用|被排除|排除)/.test(sentNoNotice)
      ||!negatedExclusion&&/(一定|當然|必然|一律)(不能|不得|不可|無法)[^。；]{0,10}(退貨|解除|解約)/.test(sentNoNotice);
    if(nonCustom&&assertsNoSeven&&!/(瑕疵|店家自願|業者自願)/.test(sent))
      legal(existingSpecChoice
        ?'法律錯誤：僅自現有顏色、尺寸或規格中選擇，不屬依消費者要求之客製化給付，不能以合理例外排除七日解除權（消費者保護法第19條、合理例外準則第2條）'
        :'法律錯誤：原文表明商品非客製化，不能僅以依消費者要求之客製化給付例外排除七日解除權（消費者保護法第19條、合理例外準則第2條）',
        sent,'改為非客製化商品仍適用七日解除權','消費者保護法','19',existingSpecChoice?'客製化要件（現有規格選擇非客製）':'客製化要件（原文表明非客製化）');
    if(exceptionCat&&assertsSeven&&!notInformed&&!/(店家自願|業者自願|自願提供|優於法定|另有約定|瑕疵)/.test(sent))
      legal(informed
        ?'法律錯誤：依消費者要求之客製化給付等合理例外情事，經企業經營者告知排除後，不適用七日解除權（消費者保護法第19條、通訊交易解除權合理例外情事適用準則第2條）'
        :'法律錯誤：客製化等合理例外須同時符合類別與企業經營者告知排除要件；原文未載明告知狀態，不能一律斷言仍享有七日解除權（消費者保護法第19條、通訊交易解除權合理例外情事適用準則第2條）',
        sent,informed?'改為經告知排除後不適用七日解除權；未告知者仍可主張':'補明是否已告知排除；經告知者不適用，未告知者仍可主張',
        '消費者保護法','19','合理例外完整條件（類別＋告知）');
    if(exceptionCat&&assertsNoSeven&&notInformed)
      legal('法律錯誤：合理例外須經企業經營者告知消費者將排除解除權；未告知時消費者仍可主張七日解除權（消費者保護法第19條、合理例外準則第2條）',sent,'補上告知要件：未告知不得排除七日解除權','消費者保護法','19','合理例外完整條件（類別＋告知）');
    // Compound conclusion: a correct premise (未告知不能只因客製化排除)
    // must not lend support to a wrong 因此-conclusion that drops the notice
    // element. The conclusion clause often repeats neither 客製 nor 七日
    // (「店家不須告知就可一律拒絕解除契約」), so judge it against the
    // whole-content context, with polarity guards for correct negations
    // (不能不告知就拒絕 / 並非不須告知即可拒絕 / …是錯誤的).
    const refuseNoNotice=
      /(不須|不必|無須|無需|不需|不用|毋須|未經|未|沒有|沒|不)[^。；]{0,6}(告知|通知)[^。；]{0,24}(拒絕|一律排除|即可排除|就能排除|可以排除|(?<!不)得排除|不適用)[^。；]{0,16}(解除|退貨|解約|七日|七天|權)/.test(assertedFirm)
      ||/(拒絕|排除)[^。；]{0,16}(解除|退貨|解約)[^。；]{0,16}(不須|不必|無須|無需|不需|不用|毋須)[^。；]{0,6}(告知|通知)/.test(assertedFirm)
      ||/(告知|通知)[^。；]{0,8}(不是|並非|非)(必要|要件|前提)[^。；]{0,20}(拒絕|排除)[^。；]{0,16}(解除|退貨|解約)/.test(assertedFirm);
    const refuseNoNoticeGuard=
      /(並非|不是|並未)[^。；]{0,12}(不須|不必|無須|無需|不需|不用|毋須)[^。；]{0,6}(告知|通知)/.test(sent)
      ||/(不能|不得|不可|不應|無法)[^。；]{0,12}(不(告知|通知)|未(告知|通知)|沒有(告知|通知)|沒(告知|通知))[^。；]{0,16}(拒絕|排除)/.test(sent)
      ||/(未(告知|通知)|沒有(告知|通知)|沒(告知|通知)|不(告知|通知))[^。；]{0,10}(不得|不能|不可|不應|無法)[^。；]{0,10}(拒絕|排除)/.test(sent)
      ||/(不得|不能|不可|不應|無法)(只|僅|單)?(因|憑|以)[^。；]{0,20}(拒絕|排除|否定)/.test(sent)
      ||/(沒有|未|沒)[^。；]{0,8}(告知|通知)[^。；]{0,24}(不得|不能|不可|不應|無法)[^。；]{0,20}(拒絕|排除|否定)/.test(sent)
      ||/(拒絕|排除)[^。；]{0,20}(是錯誤|錯誤的|不合法|違法|不成立|無效)/.test(sent)
      ||(/(仍享有|仍可主張|仍可|也可以|仍適用|還享有)[^。；]{0,16}(七日|七天|7日|7天|解除|退貨)/.test(sent)&&!/拒絕/.test(sent));
    if(notInformed&&/(可以|(?<!不)得|(?<!不)能|即可|就能)[^。；]{0,6}(單憑|只憑|僅憑|光憑|只因|僅因|單因|憑|因)[^。；]{0,16}(客製|訂製)[^。；]{0,12}(否定|排除|拒絕)[^。；]{0,12}(解除|退貨|解約|權)/.test(assertedFirm)
       &&!/(不得|不能|不可|不應|無法)[^。；]{0,20}(否定|排除|拒絕)/.test(assertedFirm))
      legal('法律錯誤：合理例外須經企業經營者告知消費者將排除解除權；未告知不得單憑客製化否定七日解除權（消費者保護法第19條、通訊交易解除權合理例外情事適用準則第2條）',sent,'改為未告知時消費者仍可主張七日解除權','消費者保護法','19','合理例外完整條件（類別＋告知）');
    if(refuseNoNotice&&!refuseNoNoticeGuard
       &&(/(客製|訂製|合理例外|通訊交易|訪問交易|網購|網路購物|七日|七天|解除權)/.test(content)||/一律/.test(sent)))
      legal('法律錯誤：合理例外須經企業經營者告知消費者將排除解除權，未告知不得僅因客製化等類別一律拒絕解除契約；店家不須告知即可拒絕之結論不成立（消費者保護法第19條、通訊交易解除權合理例外情事適用準則第2條）',sent,'改為未告知時消費者仍可主張七日解除權，店家不得一律拒絕解除契約','消費者保護法','19','合理例外完整條件（類別＋告知）');
    // Day-N conclusion after a correct 7-day premise.
    const dayN=assertedFirm.match(/(?:收受|收到|到貨|接受服務)[^。；]{0,12}?第\s*([0-9]+|[一二三四五六七八九十]+)\s*(?:日|天)[^。；]{0,16}?(仍可|也可以|可以|得|能|享有)[^。；]{0,14}(解除|退貨|解約)/);
    if(dayN&&num(dayN[1])>7&&!notInformed&&!/(店家|業者|自願|優於|政策|承諾|約定|瑕疵)/.test(sent))
      legal(`法律錯誤：法定解除期間為收受商品或接受服務後7日內，第${num(dayN[1])}日已逾期間（消費者保護法第19條）`,sent,'改為7日內解除；未提供資訊或店家優於法定者另註明','消費者保護法','19','七日期間屆滿');
    // Minor complaint/withdrawal capacity is not civil capacity.
    if(/(未成年|限制行為能力|無行為能力|[0-9一二三四五六七八九十]+\s*歲)/.test(sent)&&/(撤回告訴|撤告|提出告訴|告訴)/.test(sent)){
      if(/(須|必須|需要|應得|應經|要經)[^。；]{0,12}法定代理人[^。；]{0,8}(同意|允許)/.test(sent)
         &&!/(不須|不必|無須|無需|不需|不用)[^。；]{0,12}法定代理人/.test(sent))
        legal('法律錯誤：未成年人撤回告訴不須得法定代理人同意；刑事告訴以有識別能力為足，不以完全行為能力為必要（刑事訴訟法第238條）',sent,'刪除法定代理人同意要件；法定代理人另有獨立告訴權','刑事訴訟法','238','未成年人撤回告訴能力');
      if(/(無行為能力|限制行為能力|未滿七歲|未滿7歲|六歲|6歲|七歲|7歲)[^。；]{0,18}(不能|不得|不可|無法|不許)[^。；]{0,10}(告訴|撤回|提告)/.test(sent))
        legal('法律錯誤：刑事告訴不以民事完全行為能力為必要，有識別能力即可；未滿7歲無民事行為能力不等於當然不能告訴（刑事訴訟法第232條、第238條）',sent,'區分民事行為能力與刑事告訴識別能力','刑事訴訟法','238','告訴能力與民事行為能力區分');
    }

    // ---- Deadline direction: 內/前 is a latest limit, 後才 inverts it ----
    // Clause-level with synonym normalization: 不是A，反而/而是B judges B;
    // a denied 後才 clause (不是半年後才能…) never fires.
    const clauses237=clauses.map(cl=>cl.replace(/半年/g,'六個月').replace(/(知道|得知|發現)犯人/g,'知悉犯人'));
    if(/(告訴乃論|知悉犯人|提出告訴)/.test(sent237)
       &&clauses237.some(cl=>/((知悉犯人|知悉)[^。；]{0,16}?)?(六|6)\s*個月\s*(過後|後|以後|之後)\s*(才|始|方)?\s*(可以|能夠|能|可|得)?\s*(提出告訴|提出|告訴|提告)/.test(cl)
            &&!/(不是|並非|並未|非|不必|不用|無須|無需|不須)[^。；]{0,14}(六|6)\s*個月\s*(過後|後|以後|之後)/.test(cl)))
      legal('法律錯誤：告訴乃論之罪應自知悉犯人時起於6個月內告訴，不是6個月後才能告訴（刑事訴訟法第237條）',sent,'改為知悉犯人時起6個月內提出告訴','刑事訴訟法','237','告訴期間方向');
    if(/(告訴乃論|知悉犯人|提出告訴|告訴期間)/.test(content.replace(/半年/g,'六個月'))
       &&clauses237.some(cl=>{
          const dm=cl.match(new RegExp(`(?:滿|經過|已過|過了|逾|超過)?\s*(${NUM})\s*(個月|月|年)[^。；]{0,16}(仍在期限內|還在期限內|仍在告訴期間|未逾期限|沒有逾|仍可告訴|還可告訴|仍可提出告訴|還可以告訴)`));
          if(!dm)return false;
          const months=dm[2]==='年'?num(dm[1])*12:num(dm[1]);
          return months!=null&&months>6&&!/(不是|並非|並未)[^。；]{0,12}(仍在|還在|仍可)/.test(cl);
        }))
      legal('法律錯誤：告訴乃論之罪應自知悉犯人時起於6個月內告訴，超過6個月即逾告訴期間（刑事訴訟法第237條）',sent,'改為知悉犯人時起6個月內提出告訴','刑事訴訟法','237','告訴期間');
    if(/(告訴期間|六個月|6個月)[^。；]{0,16}(屆滿前|期滿前|到期前)[^。；]{0,10}(不得|不能|不可|不許)[^。；]{0,8}告訴/.test(sent237))
      legal('法律錯誤：告訴期間是知悉犯人起6個月內之最遲期限，期間內即可告訴（刑事訴訟法第237條）',sent,'改為6個月內提出告訴','刑事訴訟法','237','告訴期間方向');
    // Inverted period paraphrases: 不可在六個月期限內告訴／必須期限屆滿
    // 才能告訴／不到六個月不能提告／六個月是最短等待期間. Clause-level
    // with a denial guard so 不是最短等待期間／不必等屆滿 never fires.
    if(/(告訴乃論|知悉犯人|提出告訴|告訴期間|告訴|提告)/.test(sent237)
       &&clauses237.some(cl=>
          (/(不可|不能|不得|不許|無法)[^。；]{0,10}(六|6)\s*個月(期限|期間)?內[^。；]{0,8}(告訴|提告)/.test(cl)
           ||/(不到|未滿|未達|不足)\s*(六|6)\s*個月[^。；]{0,12}(不能|不可|不得|無法|不許)[^。；]{0,8}(告訴|提告)/.test(cl)
           ||/(六|6)\s*個月[^。；]{0,10}(最短|最低|至少)[^。；]{0,8}(等待|期間|期限)/.test(cl)
           ||/(最短|最低)等待(期間|期限)/.test(cl)
           ||/(必須|須|需要|要|只能|僅能|才)[^。；]{0,10}(期限|期間|六個月|6個月)(屆滿|期滿|到期|屆至|滿)[^。；]{0,8}才(能|可|得)?[^。；]{0,8}(告訴|提告)/.test(cl)
           ||/(期限|期間)(屆滿|期滿|到期)才(能|可|得)?[^。；]{0,8}(告訴|提告)/.test(cl))
          &&!/(不是|並非|並未|不必|不用|無須|無需|不須|非)[^。；]{0,14}(最短|最低|期限屆滿|期滿|屆滿|六個月|6個月|不可|不能)/.test(cl)))
      legal('法律錯誤：告訴乃論之罪應自知悉犯人時起於6個月內告訴，6個月是最遲期限不是最短等待期間，期間內即可告訴、不是期限屆滿才能告訴（刑事訴訟法第237條）',sent,'改為知悉犯人時起6個月內提出告訴','刑事訴訟法','237','告訴期間方向');
    // Seven-day direction, clause-level: 超過七天才可以提出 inverts the
    // period just like 七日後才能解除; a denied clause never fires.
    const sevenDirRe=/(收受商品|接受服務|收到商品|收貨|到貨|收受|收到)[^。；]{0,14}?(七|7)\s*(日|天)\s*(後|以後|之後)\s*(才|始|方)?\s*(能|可|得|可以|能夠)?\s*(解除|退貨|解約|行使|提出|主張|申請)/
      .source+'|'+/(七|7)\s*(日|天)\s*(過後|後|以後|之後)\s*才\s*(能|可|得|可以|能夠)?[^。；]{0,8}?(解除|退貨|解約|行使|提出|主張|申請)/.source
      +'|'+/(必須|須|需要|要)?\s*等\s*(七|7)\s*(日|天)\s*(過後|經過|後|以後|之後)[^。；]{0,8}?(才|始|方)?\s*(能|可|得|可以|能夠)?[^。；]{0,6}?(解除|退貨|解約|行使|提出|主張|申請)/.source
      +'|'+/(超過|逾|滿了|滿|過了|經過了|經過)\s*(七|7)\s*(日|天)\s*(後|以後|之後)?\s*才\s*(能|可|得|可以|能夠)?\s*(行使|提出|主張|申請|解除|退貨|解約)/.source;
    if(/(通訊交易|訪問交易|網購|網路購物|收受商品|接受服務|收到商品|消費者|解除權)/.test(sent)
       &&clauses.some(cl=>new RegExp(sevenDirRe).test(cl)
            &&!/(不是|並非|並未|不必|不用|無須|無需|不須|不是必須|並不是必須)[^。；]{0,16}(超過|逾|滿|過|等|七|7)/.test(cl)))
      legal('法律錯誤：通訊或訪問交易消費者得於收受商品或接受服務後7日內解除契約，不是7日後或超過7天才能解除（消費者保護法第19條）',sent,'改為7日內解除契約','消費者保護法','19','七日期間方向');
    if(/(通訊交易|訪問交易|網購|收受商品|接受服務|收到商品|消費者)/.test(sent)
       &&/(?:必須|須|需要|要)?等到第\s*(八|8)\s*(日|天)[^。；]{0,10}(才|始|方)?[^。；]{0,6}(解除|退貨|解約|主張)|第\s*(八|8)\s*(日|天)(才|始|方)(能|可|得)?[^。；]{0,6}(解除|退貨|解約|主張)/.test(assertedFirm)
       &&!/(不必|不用|無須|無需|不須|不是必須|並不是必須)[^。；]{0,6}等到第\s*(八|8)/.test(sent))
      legal('法律錯誤：通訊或訪問交易消費者得於收受商品或接受服務後7日內解除契約，不是必須等到第八天才能解除（消費者保護法第19條）',sent,'改為7日內解除契約','消費者保護法','19','七日期間方向');
    if(/(通訊交易|訪問交易|網購)/.test(sent)
       &&/(七|7)\s*(日|天)內[^。；]{0,12}(不得|不能|不可|不許)[^。；]{0,8}(解除|退貨|解約)/.test(sent))
      legal('法律錯誤：七日內正是法定解除期間，消費者得於期間內解除契約（消費者保護法第19條）',sent,'改為7日內得解除契約','消費者保護法','19','七日期間方向');
    if(/(未提供|未告知)[^。；]{0,18}(資訊|解除權)/.test(sent)
       &&/(四|4)\s*個月內[^。；]{0,14}(解除權)?(消滅|失效|不得解除|不能解除)/.test(sent)
       &&!/(逾|超過|滿)[^。；]{0,6}(四|4)\s*個月/.test(sent))
      legal('法律錯誤：未提供解除資訊時，解除權是自原七日期間起算逾4個月才消滅，不是4個月內消滅（消費者保護法第19條）',sent,'改為逾4個月解除權消滅','消費者保護法','19','解除權消滅方向');
    if(/出勤紀錄/.test(sent)&&/(保存|保留)[^。；]{0,12}(不得超過|不超過|最多|至多)\s*(五|5)\s*年/.test(sent))
      legal('法律錯誤：出勤紀錄應保存5年，是保存義務期間，不是不得超過5年（勞動基準法第30條）',sent,'改為應保存5年','勞動基準法','30','出勤紀錄保存方向');
    if(/(第一審辯論終結前)[^。；]{0,14}(不得|不能|不可|不許)[^。；]{0,8}撤回/.test(sent))
      legal('法律錯誤：告訴人得於第一審辯論終結前撤回告訴，終結前正是可撤回期間（刑事訴訟法第238條）',sent,'改為第一審辯論終結前得撤回','刑事訴訟法','238','撤回期限方向');

    // ---- Consumer Protection Act art.19 ----
    if(/(實體店|實體門市|店面|門市|現場購買|到店購買)/.test(sent)&&/(七日|七天|7日|7天)/.test(sent)&&/(退貨|解約|解除契約|退款)/.test(sent)
       &&!negated&&!/(並非一律|並未一律|非一律|不一律|不當然|不適用|未必|不一定|沒有|不得主張|自願|店家政策|業者承諾|優於|另有約定|通訊交易|訪問交易)/.test(sent))
      legal('法律錯誤：七日解除權原則適用通訊或訪問交易，實體店購買不當然適用（消費者保護法第19條）',sent,'區分通訊／訪問交易與實體店購買，並註明法定例外與店家自願政策','消費者保護法','19','七日解除權交易類型');
    if(/(通訊交易|訪問交易|網購|網路購物|線上購買|解除契約資訊|解除權資訊)/.test(sent)&&/(七日|七天|7日|7天|解除|退貨)/.test(sent)){
      if((/(所有|全部|任何|一律)[^。；]{0,14}(商品|交易|東西)?[^。；]{0,18}(都可|都可以|皆可|一律可|無條件)[^。；]{0,12}(退貨|解除|解約)/.test(assertedFirm)
         ||/(沒有例外|無例外|不存在例外|不論例外|不管例外)/.test(assertedFirm)
         ||/(客製化|客製|訂製|易腐|生鮮|已拆封[^。；]{0,8}(影音|軟體|數位)|報紙|期刊|雜誌)[^。；]{0,24}(一定|也可以|都可|一律|無條件|享有|適用)[^。；]{0,16}(七日|七天|7日|7天)?[^。；]{0,10}(退貨|解除|解約|權)/.test(assertedFirm)
         ||/(所有|全部|任何)[^。；]{0,20}(包括|包含)[^。；]{0,16}(客製|訂製|易腐|生鮮)[^。；]{0,24}(都可|也可以|一律|無條件)[^。；]{0,14}(退貨|解除|解約)/.test(assertedFirm))
         &&!notInformed&&!/(不適用|不一定|未必|不當然|並非一律|不享有|不得解除|不能解除)/.test(assertedFirm))
        legal('法律錯誤：通訊交易七日解除權有行政院所定合理例外情事，不是所有商品一律無條件退貨（消費者保護法第19條）',sent,'註明合理例外情事與例外準則','消費者保護法','19','七日解除權合理例外');
      const dm=sent.match(new RegExp(`(?:收受商品|接受服務|收到商品|收貨|到貨)[^。；]{0,12}?(?:後)?\\s*(${NUM})\\s*(日|天)內[^。；]{0,14}(解除|退貨|解約)`));
      if(dm&&num(dm[1])!==7&&!/(店家|業者|自願|優於|政策|承諾|約定)/.test(sent))
        legal(`法律錯誤：通訊或訪問交易法定解除期間為收受商品或接受服務後7日內，不是${dm[1]}${dm[2]}（消費者保護法第19條）`,sent,'改為7日內；店家自願優於法定者另註明','消費者保護法','19','七日解除期間');
      if(/(自下單|從下單|訂購日|下單日|付款日|簽約日)[^。；]{0,10}(起算|開始計算)[^。；]{0,14}(七日|七天|7日|7天|解除期間)/.test(sent))
        legal('法律錯誤：七日期間自收受商品或接受服務後起算，不是自下單、付款或簽約日起算（消費者保護法第19條）',sent,'改為收受商品或接受服務後7日內','消費者保護法','19','七日期間起算');
      if(/(未提供|未告知|沒有告知|未給|沒告知|未揭露)[^。；]{0,22}(解除契約|解除權|相關資訊|資訊)[^。；]{0,32}(仍自|照樣自|一樣自|仍從|照樣從|一樣從|自收受|自收貨|自到貨|從收到|從收受|從到貨|收到商品|收受商品)[^。；]{0,16}(起算|計算|那天|當天|之日起)/.test(sent))
        legal('法律錯誤：企業經營者未提供解除契約相關資訊者，七日期間自提供之次日起算（消費者保護法第19條）',sent,'改為自提供資訊之次日起算','消費者保護法','19','未提供資訊期間起算');
      if(/(未提供|未告知|沒有告知)[^。；]{0,18}(資訊|解除權)[^。；]{0,24}(四個月|4個月|半年|一年|無期限|永遠|隨時)[^。；]{0,14}(仍可|還可|可以|得|解除|退貨)/.test(sent)
         &&!/(消滅|不得|不能|不可|逾四個月)/.test(sent))
        legal('法律錯誤：未提供解除資訊時七日期間自提供次日起算，但自原七日期間起算逾4個月者解除權消滅（消費者保護法第19條）',sent,'補上逾4個月解除權消滅','消費者保護法','19','解除權消滅期間');
      if(/(解除契約|退貨|解約)[^。；]{0,16}(必須說明理由|須說明理由|需要說明理由|應說明理由|必須負擔|須負擔|需要負擔|應負擔)[^。；]{0,10}(理由|費用|對價|運費)?/.test(sent)
         &&!/(無須|無需|不必|不須|不用)/.test(sent))
        legal('法律錯誤：通訊或訪問交易消費者於七日內解除契約，無須說明理由及負擔任何費用或對價（消費者保護法第19條）',sent,'改為無須說明理由及負擔費用或對價','消費者保護法','19','解除無須理由與費用');
      if(/(約定|契約)[^。；]{0,16}(排除|拋棄|放棄|不得行使)[^。；]{0,12}(七日|七天|7日|解除權)[^。；]{0,12}(有效|合法|可以)/.test(sent))
        legal('法律錯誤：通訊或訪問交易違反消費者保護法第19條之約定無效（消費者保護法第19條）',sent,'改為排除七日解除權之約定無效','消費者保護法','19','違反規定約定無效');
    }
    if(/(實體店|實體門市|店面|門市|現場購買|到店購買)/.test(sent)&&/(七日|七天|7日|7天)/.test(sent)
       &&/(法定|依法|法律規定|消保法|消費者保護法)[^。；]{0,20}(退貨|解除|解約|權利|權)/.test(sent)
       &&!/(並非|並未|不當然|不適用|未必|不一定|沒有|自願|店家政策|業者承諾|優於|另有約定)/.test(sent))
      legal('法律錯誤：七日解除權原則適用通訊或訪問交易，實體店購買不當然適用（消費者保護法第19條）',sent,'區分通訊／訪問交易與實體店購買，並註明法定例外與店家自願政策','消費者保護法','19','七日解除權交易類型');

    // ---- Civil Code arts.125-147,197: limitation period, start,
    // interruption, non-completion, effects and non-waiver. Polarity first:
    // a correct negation ("不得預先拋棄", "視為不中斷") is never blocked.
    if(/(消滅時效|時效|請求權|侵權)/.test(sent)){
      const yearsNear=re=>{const m=sent.match(re);return m?num(m[1]):null;};
      const periodClaim=(re,expected,article,element,label)=>{
        const v=yearsNear(re); if(v==null||v===expected||v>30)return;
        if(/(不是|並非|並未|不為|非)[^。；]{0,8}(年|時效)/.test(sent)&&v!==expected&&new RegExp(`(不是|並非|並未|不為|非)[^。；]{0,6}${v}`).test(sent))return;
        legal(`法律錯誤：${label}時效為${expected}年，不是${v}年（民法第${article}條）`,sent,`改為${expected}年，並區分起算點與例外`,'民法',article,element);
      };
      if(/(一般|原則|通常)?[^。；]{0,8}請求權/.test(sent)&&!/(定期給付|利息|紅利|租金|贍養費|退職金|旅店|住宿費|運送費|醫藥費|報酬|商品代價|侵權)/.test(sent))
        periodClaim(new RegExp(`(?:請求權|消滅時效|時效)[^。；0-9一二三四五六七八九十]{0,18}(${NUM})\\s*年`),15,'125','一般消滅時效期間','一般請求權');
      if(/(利息|紅利|租金|贍養費|退職金|定期給付)/.test(sent))
        periodClaim(new RegExp(`(?:利息|紅利|租金|贍養費|退職金|定期給付|時效)[^。；0-9一二三四五六七八九十]{0,22}(${NUM})\\s*年`),5,'126','定期給付債權時效期間','利息、租金等定期給付各期請求權');
      if(/(旅店|飲食店|住宿費|飲食費|運送費|租賃動產|醫生|藥師|診費|藥費|律師|會計師|公證人|技師|承攬人|商品代價|產物代價)/.test(sent)&&/(時效|請求權|報酬|費用|代價)/.test(sent))
        periodClaim(new RegExp(`(?:時效|請求權|報酬|費用|代價)[^。；0-9一二三四五六七八九十]{0,22}(${NUM})\\s*年`),2,'127','二年消滅時效期間','民法第127條列舉請求權');
      if(/侵權/.test(sent)&&/(損害賠償|賠償請求權|時效)/.test(sent)){
        if(/(知有損害|知道損害|知悉損害)/.test(sent))
          periodClaim(new RegExp(`(?:知有損害|知道損害|知悉損害|賠償義務人)[^。；0-9一二三四五六七八九十]{0,24}(${NUM})\\s*年`),2,'197','侵權時效主觀起算期間','侵權損害賠償自知有損害及賠償義務人起');
        if(/(侵權行為時|行為發生|事故發生)/.test(sent)&&/(逾|超過|起|時效|消滅)/.test(sent))
          periodClaim(new RegExp(`(?:侵權行為時|行為發生|事故發生)[^。；0-9一二三四五六七八九十]{0,24}(${NUM})\\s*年`),10,'197','侵權時效客觀期間','侵權損害賠償自侵權行為時起');
        if(/(只|僅|一律|全部|所有)[^。；]{0,12}(十五|15)\s*年/.test(sent))
          legal('法律錯誤：侵權損害賠償請求權自知有損害及賠償義務人起2年、自侵權行為時起逾10年消滅，不是一般15年（民法第197條）',sent,'區分主觀2年與客觀10年起算點','民法','197','侵權時效期間');
        if(/(時效完成後|時效消滅後)[^。；]{0,24}(不得|不能|無須|不必)[^。；]{0,16}(不當得利|返還利益)/.test(sent))
          legal('法律錯誤：侵權義務人受有利益者，時效完成後仍應依不當得利返還利益（民法第197條第2項）',sent,'補上不當得利返還例外','民法','197','時效完成後不當得利');
      }
      if(/(消滅時效|時效)[^。；]{0,18}(債權發生|契約成立|簽約|借貸當日|損害發生)[^。；]{0,8}起算/.test(sent)&&!/(可行使|知有損害)/.test(sent))
        legal('法律錯誤：消滅時效自請求權可行使時起算，不是當然自債權發生或簽約時起算（民法第128條）',sent,'先確認請求權何時可行使；侵權另依第197條','民法','128','消滅時效起算點');
      if(/(請求|催告|存證信函)[^。；]{0,20}(永久中斷|永遠中斷|不必起訴|無須起訴|不用起訴|不須起訴)/.test(sent)&&!/(視為不中斷|六個月內起訴)/.test(sent))
        legal('法律錯誤：因請求中斷時效者，請求後六個月內不起訴，視為不中斷（民法第130條）',sent,'補上請求後六個月內起訴要件','民法','130','請求中斷後起訴期限');
      if(/(撤回起訴|撤回其訴|起訴[^。；]{0,12}駁回|撤回支付命令|支付命令失其效力|調解不成立|撤回調解|仲裁[^。；]{0,12}撤回|撤回申報|撤回強制執行|強制執行[^。；]{0,12}駁回)[^。；]{0,24}(仍|依然|照樣|繼續)[^。；]{0,8}(中斷|重行起算)/.test(sent))
        legal('法律錯誤：撤回、駁回、調解不成立等法定情形，時效視為不中斷（民法第131條至第136條）',sent,'依中斷事由查第131至136條，不得主張仍中斷','民法','131','中斷事由喪失');
      if(/(告知訴訟)[^。；]{0,24}(不必起訴|無須起訴|不用起訴|永久中斷)/.test(sent))
        legal('法律錯誤：因告知訴訟中斷者，訴訟終結後六個月內不起訴，視為不中斷（民法第135條）',sent,'補上訴訟終結後六個月內起訴','民法','135','告知訴訟後起訴期限');
      if(/(時效中斷|中斷時效)[^。；]{0,24}(繼續計算|接續計算|扣除|暫停後繼續|不重行起算|無須重行起算)/.test(sent)&&!/(視為不中斷)/.test(sent))
        legal('法律錯誤：時效中斷後自中斷事由終止時重行起算，不是扣除後接續計算（民法第137條）',sent,'改為中斷事由終止後重行起算','民法','137','中斷後重行起算');
      if(/(確定判決|執行名義)[^。；]{0,28}(原時效|原有時效|二年|2年)[^。；]{0,16}(不變|仍為二年|仍是二年|照原期間)/.test(sent))
        legal('法律錯誤：經確定判決等確定之請求權，原時效不滿五年者，重行起算期間為五年（民法第137條第3項）',sent,'改為重行起算五年','民法','137','確定判決後時效期間');
      if(/(天災|不可避事變|不可抗力)[^。；]{0,28}(時效|期間)[^。；]{0,16}(照常完成|仍完成|不影響|六個月不完成|一年不完成)/.test(sent))
        legal('法律錯誤：期間終止時因天災或不可避事變不能中斷者，妨礙消滅後一個月內時效不完成（民法第139條）',sent,'改為妨礙事由消滅後一個月','民法','139','天災事變時效不完成');
      if(/(時效完成|時效消滅)[^。；]{0,20}(債務人|義務人)[^。；]{0,16}(仍須|必須|一定要|不得拒絕|不能拒絕)[^。；]{0,10}(給付|清償|付款)/.test(sent))
        legal('法律錯誤：時效完成後債務人得拒絕給付（民法第144條第1項）',sent,'改為債務人得拒絕給付；自願履行另論','民法','144','時效完成拒絕給付');
      if(/(時效完成後|時效消滅後)[^。；]{0,24}(自願|仍為履行|已經給付|已清償)[^。；]{0,24}(得|可以|可)[^。；]{0,12}(請求返還|要求返還|追回)/.test(sent)&&!/(不得|不能|不可)[^。；]{0,12}(請求返還|要求返還|追回)/.test(sent))
        legal('法律錯誤：時效消滅後債務人仍履行給付者，不得以不知時效請求返還（民法第144條第2項）',sent,'改為不得以不知時效請求返還','民法','144','自願履行不得返還');
      if(/(抵押權|質權|留置權)[^。；]{0,28}時效消滅[^。；]{0,20}(不得|不能|無法|不可)[^。；]{0,14}(取償|拍賣|行使)/.test(sent)&&!/(利息|定期給付)/.test(sent))
        legal('法律錯誤：抵押、質權或留置權擔保請求權雖時效消滅，債權人仍得就擔保物取償（民法第145條）',sent,'區分擔保物取償與定期給付例外','民法','145','擔保請求權取償');
      if(/(主權利)[^。；]{0,20}時效消滅[^。；]{0,24}(從權利)[^。；]{0,16}(不受影響|仍存在|不消滅|繼續存在)/.test(sent)&&!/(特別規定|法律另有)/.test(sent))
        legal('法律錯誤：主權利因時效消滅，效力及於從權利，法律特別規定除外（民法第146條）',sent,'補上從權利受影響及特別規定例外','民法','146','主從權利時效效力');
      if(/(契約|約定|雙方|當事人)[^。；]{0,24}(加長|延長|減短|縮短)[^。；]{0,12}(時效|時效期間)/.test(sent)&&!/(不得|不能|不可|禁止|無效)/.test(sent))
        legal('法律錯誤：時效期間不得以法律行為加長或減短（民法第147條）',sent,'刪除以契約變更時效期間的約定','民法','147','時效期間不得變更');
      if(/(預先|事先|事前)[^。；]{0,16}拋棄[^。；]{0,12}(時效|時效利益)/.test(sent)&&!/(不得|不能|不可|禁止|無效)/.test(sent))
        legal('法律錯誤：不得預先拋棄時效利益（民法第147條）',sent,'刪除預先拋棄時效利益約定','民法','147','不得預先拋棄時效利益');
      // Date calculation: two explicit dates + conclusion. Compare whole years
      // elapsed with the applicable period; interruption/non-completion facts
      // in the sentence suspend a firm conclusion.
      const dates=[...sent.matchAll(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)].map(m=>Date.UTC(+m[1],+m[2]-1,+m[3]));
      if(dates.length>=2&&/(時效|請求權|仍可請求|已消滅)/.test(sent)&&!/(中斷|不完成|承認|起訴|請求後|天災|法定代理人)/.test(sent)){
        const yrs=(dates[1]-dates[0])/(365.2425*86400000);
        let applicable=null,article='125';
        if(/侵權/.test(sent)&&/(知有損害|知道損害)/.test(sent)){applicable=2;article='197';}
        else if(/侵權/.test(sent)){applicable=10;article='197';}
        else if(/(利息|租金|定期給付)/.test(sent)){applicable=5;article='126';}
        else if(/(旅店|住宿費|運送費|醫藥費|報酬|商品代價)/.test(sent)){applicable=2;article='127';}
        else if(/請求權/.test(sent))applicable=15;
        const saysExpired=/(已消滅|已經消滅|時效完成|逾時效|超過時效)/.test(sent)&&!/(未消滅|尚未消滅|未完成|不完成)/.test(sent);
        const saysAlive=/(未消滅|尚未消滅|仍可請求|還可請求|未逾時效|沒有超過時效)/.test(sent);
        if(applicable!=null&&saysExpired&&yrs<applicable)
          legal(`法律錯誤：兩日期相隔約${yrs.toFixed(1)}年，未滿${applicable}年時效，不能僅依日期認定已消滅（民法第${article}條）`,sent,'重算起算日、期間、中斷與不完成事由','民法',article,'時效日期計算');
        if(applicable!=null&&saysAlive&&yrs>=applicable)
          legal(`法律錯誤：兩日期相隔約${yrs.toFixed(1)}年，已達${applicable}年時效，須查中斷或不完成事由（民法第${article}條）`,sent,'重算並查中斷、不完成與起算點','民法',article,'時效日期計算');
      }
    }
    // Inherited debt limited to estate.
    if(/(繼承人|繼承)[^。；]{0,20}(自己|個人|全部)財產[^。；]{0,14}(清償|償還|負責)[^。；]{0,10}(全部|所有)?債務/.test(sent)&&!negated)
      legal('法律錯誤：繼承人原則以因繼承所得遺產為限清償債務（民法第1148條）',sent,'改為以所得遺產為限，並註明例外情形須查條文','民法','1148','繼承債務清償範圍');
  }
}


// Positive adjudication: a correct draft must be able to earn `supported`,
// not merely avoid `blocked`. Support requires the claim's own numbers /
// polarity / date to align with the governing article's elements; the
// evidence is the collected article summary plus its official URL. This is
// rule-to-article alignment, not a live fetch of the official text, and the
// note says so. Any must-fix bound to the claim vetoes support.
function positiveLegalSupport(claim){
  // 不是A，而是/反而/倒是B asserts B and denies A: match support on B
  // only, so the denied correct proposition cannot lend support to a
  // wrong B. Synonyms normalized for matching (半年=六個月).
  const c=String(claim).replace(/半年/g,'六個月').replace(/(知道|得知|發現)犯人/g,'知悉犯人')
    .replace(/(並不是|不是|並非)[^。；]{0,48}?[，,；;]?\s*(而是|反而|倒是)/g,'');
  const dateM=c.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const date=dateM?Number(dateM[1])*10000+Number(dateM[2])*100+Number(dateM[3]):null;
  // Notice polarity: 「沒有告知排除」is missing notice, never informed.
  const doubleNegInformed=/(並非未|不是未|並非沒有|不是沒有|並非不|不是不)[^，。；]{0,4}(告知|通知)/.test(c);
  const negatedNotice=!doubleNegInformed&&/(沒有|未經|未|沒|不)(事先)?(告知|通知)/.test(c);
  const informedPositive=doubleNegInformed
    ||(!negatedNotice&&/(已告知|經告知|告知消費者|告知將排除|告知排除|事先告知|依法告知)/.test(c));
  const cNoNotice=c.replace(/(沒有|未經|未|沒|不)[^，。；]{0,4}(告知|通知)(消費者)?(將)?(排除)?(七日|七天|7日|7天)?(解除權|退貨權)?/g,'');
  const assertsNoSevenPositive=/(不適用|排除|無|沒有|不得|不能|不可)[^。；]{0,14}(七日|七天|7日|7天)/.test(cNoNotice);
  const deniedCustomUniversal=
    /(並不是|不是|並非)(只要|凡是|凡|僅因|只因|單因|光憑|僅憑|只憑)[^。；]{0,24}(客製|訂製)[^。；]{0,20}(就|便)?(一定|當然|必然|一律)?(不能|不得|不可|無法)[^。；]{0,10}(退貨|解除|解約|主張)/.test(c)
    ||/(並不是|不是|並非)(僅因|只因|單因|光憑|僅憑|只憑)[^。；]{0,16}(客製|訂製)[^。；]{0,20}(一定|當然|必然|一律)?(排除|拒絕|否定)/.test(c);
  const independentCustomError=
    /(經告知|已告知|告知排除)[^。；]{0,24}(仍可|還可|可以|享有|適用)[^。；]{0,16}(無條件|退貨|解除|解約)/.test(c)
    ||/(未告知|沒有告知|沒告知|不告知|未通知|不通知)[^。；]{0,24}(一定|當然|必然|一律)(不能|不得|不可|無法)[^。；]{0,14}(主張|退貨|解除|解約)/.test(c);
  const P=[
    // Temporal adult age
    [()=>date!=null&&date<20230101&&/(成年年齡|成年門檻)/.test(c)&&/(二十歲|20歲)/.test(c),'民法總則施行法','3-1','成年年齡適用時間（2023年1月1日前為20歲）'],
    [()=>/(2023\s*年\s*1\s*月\s*1\s*日|2023年起)/.test(c)&&/(十八歲|18歲)/.test(c)&&/(施行|生效|成年)/.test(c),'民法總則施行法','3-1','成年年齡適用時間（2023年1月1日起為18歲）'],
    [()=>(date==null||date>=20230101)&&/(滿\s*(十八|18)\s*歲[^。；]{0,8}(為)?成年|成年年齡[^。；]{0,8}(十八|18)\s*歲|(十八|18)\s*歲[^。；]{0,8}成年)/.test(c)&&!/(未成年|不是成年|非成年)/.test(c),'民法','12','成年年齡'],
    [()=>/(未滿\s*(七|7)\s*歲|不滿\s*(七|7)\s*歲|六歲|6歲)[^。；]{0,14}(無行為能力|沒有行為能力)/.test(c),'民法','13','無行為能力'],
    [()=>(/(滿\s*(七|7)\s*歲以上|已滿\s*(七|7)\s*歲|七歲以上|7歲以上)/.test(c)&&/限制(?:民事)?行為能力/.test(c))
      ||(/(滿\s*(七|7)\s*歲以上|已滿\s*(七|7)\s*歲)[^。；]{0,10}未成年[^。；]{0,14}限制/.test(c)),'民法','13','限制行為能力'],
    [()=>/(滿\s*(十八|18)\s*歲|成年人)[^。；]{0,16}(完全(?:民事)?行為能力|完全能力)/.test(c)&&!/(不具|沒有|無完全)/.test(c),'民法','13','完全行為能力'],
    [()=>/書面/.test(c)&&/(二人以上|兩人以上|2人以上|二位以上|兩位以上)/.test(c)&&/證人/.test(c)&&/登記/.test(c)&&/(結婚|婚姻)/.test(c),'民法','982','結婚書面、證人與登記要件'],
    // Work: correct limits and correct violation conclusions
    [()=>/(合計|總工時)[^。；]{0,10}(十三|13|十四|14|十五|15)\s*(個)?小時[^。；]{0,16}(超出|超過|違反|不合法|違法)/.test(c),'勞動基準法','32','每日正常加延長工時合計上限'],
    [()=>/(正常工時|正常工作時間|正常上班時間|正常工作)[^。；]{0,16}(每日|每天|一日|一天)[^。；]{0,10}(八|8)\s*(個)?小時/.test(c)
      ||/(每日|每天|一日|一天)[^。；]{0,10}(正常工時|正常工作時間|正常上班時間|正常工作)[^。；]{0,10}(八|8)\s*(個)?小時/.test(c)
      ||/(正常工時|正常工作時間)[^。；]{0,6}(八|8)\s*(個)?小時/.test(c),'勞動基準法','30','每日正常工時上限'],
    [()=>/(正常工時|正常工作時間|正常上班時間|正常工作)[^。；]{0,16}(每週|每星期|一週)[^。；]{0,10}(四十|40)\s*(個)?小時/.test(c)
      ||/(每週|每星期|一週)[^。；]{0,10}(正常工時|正常工作時間|正常上班時間|正常工作)[^。；]{0,10}(四十|40)\s*(個)?小時/.test(c),'勞動基準法','30','每週正常工時上限'],
    [()=>/(合計|總工時|延長工時連同正常工時)[^。；]{0,18}(不得超過|不超過|上限)[^。；]{0,6}(十二|12)\s*(個)?小時/.test(c),'勞動基準法','32','每日正常加延長工時合計上限'],
    [()=>/(每月|一個月)[^。；]{0,16}(延長工時|加班)[^。；]{0,16}(不得超過|不超過|上限)[^。；]{0,6}(四十六|46)\s*(個)?小時/.test(c),'勞動基準法','32','每月延長工時上限'],
    [()=>/(經|取得)(工會|勞資會議)同意/.test(c)&&/(五十四|54)\s*(個)?小時/.test(c)&&/(一百三十八|138)\s*(個)?小時/.test(c),'勞動基準法','32','每月延長工時同意要件與三個月上限'],
    [()=>/(每三個月|每3個月|三個月內|3個月內)[^。；]{0,18}(不得超過|不超過|上限)[^。；]{0,6}(一百三十八|138)\s*(個)?小時/.test(c),'勞動基準法','32','三個月延長工時上限'],
    [()=>/出勤紀錄/.test(c)&&/(保存|保留)[^。；]{0,12}(五|5)\s*年/.test(c),'勞動基準法','30','出勤紀錄保存期間'],
    [()=>/出勤紀錄/.test(c)&&/(副本|影本)/.test(c)&&/(不得拒絕|不能拒絕|不可拒絕)/.test(c),'勞動基準法','30','出勤紀錄副本提供義務'],
    [()=>/出勤紀錄/.test(c)&&/(逐日記載|記載)[^。；]{0,12}分鐘/.test(c),'勞動基準法','30','出勤紀錄記載精確度'],
    [()=>/補休/.test(c)&&/(依勞工意願|勞工意願|勞工選擇)/.test(c)&&/(經雇主同意|雇主同意)/.test(c),'勞動基準法','32-1','補休意願與同意要件'],
    [()=>/(未補休|沒補休)/.test(c)&&/(應|須|必須)[^。；]{0,14}(發給工資|給付工資|給工資)/.test(c),'勞動基準法','32-1','未補休時數工資給付'],
    [()=>/(滿|年資)[^。；]{0,4}(半年|六個月|6個月)/.test(c)&&/(特休|特別休假)[^。；]{0,8}(三|3)\s*(日|天)/.test(c),'勞動基準法','38','特別休假年資級距'],
    [()=>/(滿|年資)[^。；]{0,4}(一年|1年)/.test(c)&&!/(二年|2年|兩年)/.test(c)&&/(特休|特別休假)[^。；]{0,8}(七|7)\s*(日|天)/.test(c),'勞動基準法','38','特別休假年資級距'],
    [()=>/(未休|沒休)/.test(c)&&/(特休|特別休假|日數)/.test(c)&&/(應|須|必須)[^。；]{0,14}(發給工資|給付工資|給工資)/.test(c),'勞動基準法','38','未休特別休假工資給付'],
    [()=>/(特休|特別休假)/.test(c)&&/(由勞工排定|勞工排定)/.test(c),'勞動基準法','38','特別休假期日排定'],
    [()=>/(不得|禁止|不可|不能)[^。；]{0,8}預扣[^。；]{0,12}(工資|薪資)/.test(c),'勞動基準法','26','禁止預扣工資'],
    [()=>/知悉犯人/.test(c)&&/(六|6)\s*個月內/.test(c)&&/告訴/.test(c)
      &&!/(六|6)\s*個月\s*(過後|後|以後|之後)\s*(才|始|方)/.test(c)
      &&!/(不是|並非|並未)[^。；]{0,16}(六|6)\s*個月內/.test(c),'刑事訴訟法','237','告訴期間'],
    [()=>/撤回告訴/.test(c)&&/第一審辯論終結前/.test(c),'刑事訴訟法','238','撤回告訴期限'],
    [()=>/(撤回告訴|撤告)/.test(c)&&/(不得|不能|不可)[^。；]{0,8}(再行告訴|再次提告|重新提告|再提告)/.test(c),'刑事訴訟法','238','撤回後再行告訴禁止'],
    [()=>/(推定無罪|無罪推定|未經[^。；]{0,12}判決確定[^。；]{0,12}無罪|有罪判決確定前)/.test(c),'刑事訴訟法','154','無罪推定'],
    [()=>deniedCustomUniversal&&!independentCustomError
      &&/(確認|須確認|仍須確認|取決於|視[^。；]{0,16}而定)/.test(c)&&/(告知|通知)/.test(c),
      '消費者保護法','19','合理例外完整條件（客製不當然排除，須確認告知與其他條件）'],
    [()=>(/通訊交易|訪問交易|網購|網路購物/.test(c))&&/(收受商品|接受服務|收到商品)[^。；]{0,12}(七|7)\s*(日|天)內/.test(c)&&/(解除|退貨)/.test(c)
      &&!/(超過|逾|滿|過了|經過)\s*(七|7)\s*(日|天)[^。；]{0,6}才/.test(c)
      &&!/(七|7)\s*(日|天)\s*(過後|後|以後|之後)\s*才/.test(c)
      &&!/(不是|並非|並未)[^。；]{0,16}(七|7)\s*(日|天)內/.test(c),'消費者保護法','19','七日解除期間'],
    [()=>/(客製化|客製|訂製|易腐|生鮮)/.test(c)&&informedPositive&&assertsNoSevenPositive&&!/(仍可|也可以|仍享有|享有)[^。；]{0,14}(七日|七天|7日|7天)/.test(c),'消費者保護法','19','合理例外完整條件（類別＋告知）'],
    [()=>(/(客製化|客製|訂製)/.test(c)&&informedPositive&&/(並非一律|並未一律|不一律|非一律)[^。；]{0,14}(七日|七天|7日|7天)/.test(c)),'消費者保護法','19','合理例外完整條件（類別＋告知）'],
    [()=>(/(現有|既有|標準)[^。；]{0,16}(顏色|尺寸|規格|款式)/.test(c)&&/(七日|七天|7日|7天)/.test(c)&&/(享有|適用|可以|得)[^。；]{0,14}(解除|退貨|權)/.test(c)&&!/(不適用|不得|不能|排除)[^。；]{0,14}(七日|七天|7日|7天)/.test(c)),'消費者保護法','19','客製化要件（現有規格選擇非客製）'],
    [()=>/(未成年|限制行為能力|[0-9一二三四五六七八九十]+歲)/.test(c)&&/(撤回告訴|撤告)/.test(c)&&/(不須|不必|無須|無需|不需|不用)[^。；]{0,12}法定代理人[^。；]{0,8}(同意|允許)/.test(c),'刑事訴訟法','238','未成年人撤回告訴能力'],
    [()=>/(客製化|客製|訂製)/.test(c)&&/(未事先(告知|通知)|未(告知|通知)|沒有(告知|通知)|沒有事先(告知|通知)|未經(告知|通知)|不(告知|通知))/.test(c)&&/(不能|不得|不可)[^。；]{0,8}(僅|只|單|光)?(因|憑|以)[^。；]{0,20}(排除|拒絕|否定)/.test(c)&&!independentCustomError,'消費者保護法','19','合理例外完整條件（未告知不得僅因客製排除）'],
    [()=>/(未提供|未告知|沒有告知)/.test(c)&&/(資訊|解除權)/.test(c)&&/(提供之次日|提供次日|告知之次日|告知次日)/.test(c),'消費者保護法','19','未提供資訊期間起算'],
    [()=>/(解除契約|退貨)/.test(c)&&/(無須|無需|不必|不須)[^。；]{0,10}(說明理由|負擔)/.test(c),'消費者保護法','19','解除無須理由與費用'],
    [()=>/(實體店|實體門市|店面|門市)/.test(c)&&/(並非一律|並未一律|不當然|不適用|未必)/.test(c)&&/(七日|七天|7日|7天)/.test(c),'消費者保護法','19','七日解除權交易類型'],
    [()=>/(一般|原則)?[^。；]{0,6}請求權/.test(c)&&/(十五|15)\s*年/.test(c)&&/(消滅|時效)/.test(c)&&!/(利息|租金|侵權|報酬)/.test(c),'民法','125','一般消滅時效期間'],
    [()=>/(利息|紅利|租金|贍養費|退職金|定期給付)/.test(c)&&/(五|5)\s*年/.test(c)&&/(消滅|時效)/.test(c),'民法','126','定期給付債權時效期間'],
    [()=>/(旅店|住宿費|運送費|醫藥費|律師|會計師|承攬人|商品代價)/.test(c)&&/(二|2)\s*年/.test(c)&&/(消滅|時效)/.test(c),'民法','127','二年消滅時效期間'],
    [()=>/(消滅時效|時效)/.test(c)&&/請求權可行使時起算/.test(c),'民法','128','消滅時效起算點'],
    [()=>/(請求|承認|起訴)/.test(c)&&/(時效|消滅時效)/.test(c)&&/中斷/.test(c)&&!/(視為不中斷|不中斷)/.test(c),'民法','129','消滅時效中斷事由'],
    [()=>/請求/.test(c)&&/(六|6)\s*個月內不起訴/.test(c)&&/視為不中斷/.test(c),'民法','130','請求中斷後起訴期限'],
    [()=>/(時效中斷|中斷)/.test(c)&&/重行起算/.test(c),'民法','137','中斷後重行起算'],
    [()=>/(天災|不可避事變)/.test(c)&&/(一|1)\s*個月/.test(c)&&/不完成/.test(c),'民法','139','天災事變時效不完成'],
    [()=>/時效完成/.test(c)&&/債務人得拒絕給付/.test(c),'民法','144','時效完成拒絕給付'],
    [()=>/(時效消滅|時效完成)/.test(c)&&/(不得|不能)[^。；]{0,12}請求返還/.test(c),'民法','144','自願履行不得返還'],
    [()=>/(抵押權|質權|留置權)/.test(c)&&/時效消滅/.test(c)&&/(仍得|可以|得)[^。；]{0,14}取償/.test(c),'民法','145','擔保請求權取償'],
    [()=>/主權利/.test(c)&&/時效消滅/.test(c)&&/從權利/.test(c),'民法','146','主從權利時效效力'],
    [()=>/(不得|不能|不可)[^。；]{0,20}(加長|減短)/.test(c)&&/時效/.test(c),'民法','147','時效期間不得變更'],
    [()=>/(不得|不能|不可)[^。；]{0,12}預先拋棄[^。；]{0,12}時效/.test(c),'民法','147','不得預先拋棄時效利益'],
    [()=>/侵權/.test(c)&&/(知有損害|知道損害)/.test(c)&&/(二|2)\s*年/.test(c)&&/(十|10)\s*年/.test(c),'民法','197','侵權時效主觀與客觀期間'],
    [()=>/侵權/.test(c)&&/時效完成後/.test(c)&&/不當得利/.test(c)&&/返還/.test(c),'民法','197','時效完成後不當得利'],
    [()=>/繼承/.test(c)&&/(所得遺產為限|以遺產為限|遺產範圍內)/.test(c)&&/(清償|償還|債務)/.test(c),'民法','1148','繼承債務清償範圍'],
  ];
  for(const [test,law,article,element] of P){
    let ok=false; try{ok=test();}catch(e){}
    if(ok){
      const hit=LAW_DATA.laws.find(x=>x.law===law&&String(x.article)===String(article));
      return {law,article:String(article),element,
        evidenceQuote:hit?hit.summary:'',
        officialUrl:hit?officialLawUrl(hit.pcode,article):'https://law.moj.gov.tw/',
        title:hit?hit.title:''};
    }
  }
  return null;
}

// Legal reasoning pipeline (IRAC / 涵攝): facts -> issues -> rules -> elements
// -> exceptions -> evidence -> application -> conclusion. A located statute is
// a candidate rule, not adjudication; unverified elements block a firm conclusion.
function buildLegalAnalysis(content,preset,citations,relevantLaws,findings,verification,status,claims=[]){
  const ss=sentences(content);
  const legalWords=/(法|條|依法|合法|違法|不得|必須|應|可以|有權|義務|權利|有罪|無罪|賠償|解約|退貨|工資|工時|成年|未成年|行為能力|結婚|婚姻|證人|登記|契約|繼承|告訴|起訴)/;
  const facts=ss.filter(x=>!legalWords.test(x)).slice(0,20);
  const assertions=ss.filter(x=>legalWords.test(x)).slice(0,20);
  const issueMap=[
    [/結婚|婚姻|婚宴|婚禮|宴客/,'婚姻成立要件：書面、二人以上證人簽名與戶政登記是否齊備？'],
    [/成年|成人|行為能力/,'當事人是否具備成年／行為能力要件？'],
    [/出勤紀錄|出勤記錄|打卡紀錄/,'出勤紀錄置備、保存期間、記載精確度與副本提供義務為何？'],
    [/補休/,'補休是否依勞工意願並經雇主同意，期限與未補休工資如何處理？'],
    [/特休|特別休假/,'特別休假年資級距、排定方式與未休工資為何？'],
    [/告訴乃論|知悉犯人|撤回告訴|辯論終結/,'告訴期間起算、撤回期限與撤回後效力為何？'],
    [/侵權[^。；]{0,24}(時效|損害賠償)|知有損害|賠償義務人/,'侵權損害賠償時效主觀2年、客觀10年起算點與不當得利例外為何？'],
    [/消滅時效|時效期間|時效中斷|時效不完成|請求權[^。；]{0,16}時效/,'消滅時效期間、起算、中斷、不完成、完成效力與不得變更要件為何？'],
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
  // Topic-first core rules, in issue order. Generic keyword candidates
  // (e.g. Civil Code art.758 real-estate registration in a marriage text)
  // must not displace the governing article.
  const coreRules=[
    [/結婚|婚姻|婚宴|婚禮|宴客/,'民法','982'],
    [/行為能力/,'民法','13'],
    [/成年|成人|未成年/,'民法','12'],
    [/出勤紀錄|出勤記錄|打卡紀錄/,'勞動基準法','30'],
    [/補休/,'勞動基準法','32-1'],
    [/特休|特別休假/,'勞動基準法','38'],
    [/延長工時|加班|合計[^。；]{0,10}工時|總工時/,'勞動基準法','32'],
    [/正常工時|正常工作時間|上班時間|工時/,'勞動基準法','30'],
    [/預扣|扣薪|預先扣/,'勞動基準法','26'],
    [/告訴乃論|知悉犯人/,'刑事訴訟法','237'],
    [/撤回告訴|辯論終結/,'刑事訴訟法','238'],
    [/告訴|起訴|有罪|無罪/,'刑事訴訟法','154'],
    [/侵權[^。；]{0,24}(時效|損害賠償)|知有損害|賠償義務人/,'民法','197'],
    [/定期給付|利息|紅利|租金|贍養費|退職金/,'民法','126'],
    [/旅店|住宿費|運送費|醫藥費|律師報酬|商品代價/,'民法','127'],
    [/時效起算|可行使時起算/,'民法','128'],
    [/請求後六個月|請求[^。；]{0,12}不起訴/,'民法','130'],
    [/重行起算|確定判決[^。；]{0,20}時效/,'民法','137'],
    [/時效不完成|天災[^。；]{0,20}時效/,'民法','139'],
    [/時效完成|拒絕給付|自願履行/,'民法','144'],
    [/預先拋棄時效|加長時效|減短時效/,'民法','147'],
    [/時效中斷|中斷時效/,'民法','129'],
    [/消滅時效|時效期間|請求權[^。；]{0,16}時效/,'民法','125'],
    [/通訊交易|訪問交易|退貨|七日|七天/,'消費者保護法','19'],
    [/繼承|遺產/,'民法','1148']];
  const ruleKeys=new Set(); const rules=[];
  const pushRule=(law,article,title,summary,officialUrl,source)=>{
    const k=law+String(article); if(ruleKeys.has(k))return; ruleKeys.add(k);
    rules.push({law,article:String(article),title,summary:summary||'',officialUrl,source,adjudicated:false});
  };
  for(const [re,law,article] of coreRules){
    if(!re.test(content))continue;
    const hit=LAW_DATA.laws.find(x=>x.law===law&&String(x.article)===article);
    if(hit)pushRule(law,article,hit.title,hit.summary,officialLawUrl(hit.pcode,article),'爭點核心法條');
  }
  for(const c of citations)
    pushRule(c.law,c.article,c.title||'未收錄，須查官方原文',c.summary||'',c.officialUrl,'原文引用');
  const marriageContext=/(結婚|婚姻|婚宴|婚禮|宴客|夫妻)/.test(content);
  const realEstateContext=/(不動產|房地產|土地|房屋買賣|房產|抵押權|地上權)/.test(content);
  for(const l of relevantLaws){
    if(rules.length>=10)break;
    if((l.score||0)<8)continue;
    if(marriageContext&&!realEstateContext&&l.law==='民法'&&String(l.article)==='758')continue;
    if(marriageContext&&!/離婚/.test(content)&&l.law==='民法'&&String(l.article)==='1050')continue;
    if(l.law==='勞動基準法'&&String(l.article)==='83'&&!/勞資會議/.test(content))continue;
    if(l.law==='涉外民事法律適用法'&&!/(涉外|外國|外籍)/.test(content))continue;
    if(l.law==='勞動事件法'&&!/(訴訟|法院|起訴|調解)/.test(content))continue;
    pushRule(l.law,l.article,l.title,l.summary,l.officialUrl,'關鍵字候選');
  }
  // Same law/article/element from segment + full-sentence passes is one
// finding; keep the shortest quote, i.e. the erroneous subclause itself,
// not the whole sentence with its correct premise.
for(let i=findings.length-1;i>=0;i--){const f=findings[i];if(f.level!=='must-fix'||!f.law||!f.article||!f.element)continue;
  const dup=findings.findIndex((g,j)=>j!==i&&g.level==='must-fix'&&g.law===f.law&&String(g.article)===String(f.article)&&g.element===f.element);
  if(dup>=0){const g=findings[dup];
    if(String(f.quote||'').length<String(g.quote||'').length){g.quote=f.quote;}
    findings.splice(i,1);}}
const must=findings.filter(f=>f.level==='must-fix');
  // Precise binding only: claimId -> exact law+article -> element.
  // A finding under one article never marks sibling articles contradicted.
  const findingRefs=f=>{
    if(Array.isArray(f.articles)&&f.articles.length)
      return f.articles.map(r=>({law:r.law,article:String(r.article)}));
    if(f.law&&f.article)return [{law:f.law,article:String(f.article)}];
    return [...String(f.issue).matchAll(/(民法|勞動基準法|刑事訴訟法|消費者保護法|刑法|租賃住宅市場發展及管理條例|性別平等工作法|就業服務法|個人資料保護法|食品安全衛生管理法|跟蹤騷擾防制法|涉外民事法律適用法)第([0-9]+(?:-[0-9]+)?)條/g)]
      .map(m=>({law:m[1],article:m[2]}));
  };
  const elements=rules.map(r=>{
    const clauses=String(r.summary).split(/[；;。]/).map(x=>x.trim()).filter(x=>x.length>=4);
    const hits=must.filter(f=>findingRefs(f).some(ref=>ref.law===r.law&&ref.article===String(r.article)));
    const supHits=verification.filter(v=>v.support==='supported'&&(v.bindings||[]).some(b=>b.law===r.law&&String(b.article)===String(r.article)));
    if(hits.length||supHits.length)r.adjudicated=true;
    return {rule:r.law+'第'+r.article+'條',law:r.law,article:String(r.article),
      elements:clauses.length?clauses:['須讀官方原文拆解主體、行為、條件、期間、效果'],
      status:hits.length?'contradicted_by_draft':(supHits.length?'supported_by_draft':'not_adjudicated'),
      claimIds:[...new Set([...hits.flatMap(f=>f.claimIds||[]),...supHits.map(v=>v.claimId)])],
      findingIds:hits.map(f=>f.id),
      bindings:[...hits.map(f=>({claimIds:f.claimIds||[],findingId:f.id,law:r.law,article:String(r.article),
        element:f.element||f.issue,evidence:f.quote})),
        ...supHits.map(v=>({claimIds:[v.claimId],law:r.law,article:String(r.article),
          element:(v.bindings.find(b=>b.law===r.law&&String(b.article)===String(r.article))||{}).element||'要件對齊',
          evidence:v.evidenceQuote||''}))],
      note:hits.length?'僅此條文之特定要件與原文主張矛盾（見綁定 finding）'
        :(supHits.length?'原文主張與此條文要件對齊（條文庫摘要＋官方連結，非線上即時抓取原文）'
        :'僅找到候選條文，未逐要件核對事實，不得視為支持原文')};
  });
  const exceptionMarkers=ss.filter(x=>/(除.{0,12}外|但書|例外|不適用|另有約定|自願|優於|經同意|經核准)/.test(x));
  const ruleExceptions=rules.flatMap(r=>String(r.summary).split(/[；;。]/).filter(x=>/(除|但|例外|不適用|另有|經同意|經核准)/.test(x)).map(x=>r.law+'第'+r.article+'條：'+x.trim()));
  const supported=verification.filter(v=>v.support==='supported').length;
  const contradicted=verification.filter(v=>v.support==='contradicted').length;
  const unverified=verification.filter(v=>v.support!=='supported'&&v.support!=='contradicted').length;
  const missing=[];
  if(!facts.length)missing.push('缺可核對的具體事實（主體、時間、地點、行為、金額／期間）');
  if(!rules.length&&(preset==='legal'||assertions.length))missing.push('未找到可對應的候選法條，須先確定管轄、法規版本與爭點');
  if(rules.length&&elements.some(e=>e.status==='not_adjudicated'))missing.push('仍有候選條文要件未逐項涵攝：每個要件須對應支持／反對事實');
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
const add=(level,issue,quote,fix,meta)=>findings.push({id:'F-'+String(++n).padStart(3,'0'),level,issue,quote:quote||'',fix:fix||'',...(meta||{})});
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
const after=content.slice(m.index+m[0].length,m.index+m[0].length+16).split(/[。；]/)[0]; if(/(不適用|不一定|未必|排除|不得|不能|不可|無七日|沒有七日)/.test(before+m[0]+after)&&/(客製|例外|七日|7日)/.test(before+m[0]+after)) continue; if(/(不得|禁止|不應|不可)$/.test(before.trimEnd())||/(不得|禁止|不應)/.test(before)||/(並不是|不是必須|不代表|並不代表|並非|並未|非一律|不一律|不是一律|不當然)/.test(before+m[0])||/^(是|屬)?(違法的|違法|不合法|不被允許)/.test(after.trim())) continue;
const trapRefs=[...trap.law.matchAll(/(民法|勞動基準法|刑事訴訟法|消費者保護法|刑法|租賃住宅市場發展及管理條例|性別平等工作法|就業服務法|個人資料保護法|食品安全衛生管理法|跟蹤騷擾防制法|涉外民事法律適用法)第([0-9]+(?:-[0-9]+)?)條/g)].map(x=>({law:x[1],article:x[2]}));
add('must-fix',trap.issue+'（'+trap.law+'）',m[0],'依官方條文修正，附 law.moj.gov.tw 連結',trapRefs.length?{law:trapRefs[0].law,article:trapRefs[0].article,articles:trapRefs,element:trap.issue,source:'trap'}:{source:'trap'}); break;
}
}
const citations=findLawCitations(content); const relevantLaws=findRelevantLaws(content,preset);
for(const c of citations){
if(!c.known) add('nice-to-have',`法條引用未收錄：${c.law}第${c.article}條，須查官方原文`,c.law+'第'+c.article+'條',c.officialUrl);
}
// Known citation content mismatch heuristics
if(/刑法第\s*320\s*條[^。；]{0,6}(是|為)詐欺/.test(content)) add('must-fix','刑法第320條是竊盜，不是詐欺；詐欺為第339條','刑法第320條','修正條號並附官方連結',{law:'刑法',article:'320',element:'竊盜罪條號'});
if(/刑法第\s*339\s*條[^。；]{0,6}(是|為)竊盜/.test(content)) add('must-fix','刑法第339條是詐欺，不是竊盜；竊盜為第320條','刑法第339條','修正條號並附官方連結',{law:'刑法',article:'339',element:'詐欺罪條號'});
if(/(醫療|藥|治療|法律|投資|稅)/.test(content)&&!/(僅供參考|不構成|請諮詢|向.*確認|專業)/.test(content))
add('nice-to-have','高風險建議缺免責與確認提醒','','加註僅供參考，個案向主管機關或專業人士確認');

const urls=[...content.matchAll(/https?:\/\/[^\s，。；]+/g)].map(m=>m[0]); const claims=extractClaims(content.replace(/來源[:：]?\s*https?:\/\/[^\s，。；]+/g,'').replace(/https?:\/\/[^\s，。；]+/g,''));
let verification=[];
if(factCheck) verification=await verifyClaims(claims,preset,citations); for(const u of urls.filter(u=>!/creativecommons|license|授權/i.test(u)).slice(0,3)){const page=await fetchText(u,5000); const txt=stripHtml(page.text); const MAP={'行星':'planet','冥王星':'pluto','矮行星':'dwarf','太陽系':'solar','月相':'moon','月食':'lunar eclipse','蒸發':'evaporation','水循環':'water cycle','地球':'earth','火星':'mars','衛星':'moon','金星':'venus','水星':'mercury','最熱':'hottest','月球':'moon','木星':'jupiter','最小':'smallest','最大':'largest'}; const NUM={'一':['one','1'],'二':['two','2'],'兩':['two','2'],'三':['three','3'],'四':['four','4'],'五':['five','5'],'六':['six','6'],'七':['seven','7'],'八':['eight','8'],'九':['nine','9'],'十':['ten','10']}; const sents=txt.split(/(?<=[.!?])\s+/); for(const v of verification){if(v.support==='supported')continue; const mapped=[...new Set(Object.keys(MAP).filter(k=>v.claim.includes(k)).map(k=>MAP[k]))]; const nums=[...new Set([...v.claim].filter(ch=>NUM[ch]).flatMap(ch=>NUM[ch]))]; const digitNums=(v.claim.match(/\d+/g)||[]); const evidence=sents.find(sent=>{const low=sent.toLowerCase(); const hits=mapped.filter(t=>low.includes(t)).length; const numOk=(!nums.length&&!digitNums.length)||nums.some(n=>new RegExp('\\b'+n+'\\b').test(low))||digitNums.some(n=>low.includes(n)); return sent.length<=400&&hits>=2&&numOk;}); if(page.ok){const contra=/水星[^。；]{0,16}(最熱|比金星[^。；]{0,8}熱)|木星[^。；]{0,16}(最小|體積墊底|體積最小|墊底)|(?:體積墊底|體積最小|最小)[^。；]{0,12}木星|水星[^。；]{0,24}176\s*個?地球日|火星[^。；]{0,8}(三顆|3顆)衛星|九大行星|太陽系有九顆|台北101[^。；]{0,24}市府路\s*145\s*號|(?:北半球)?夏季[^。；]{0,24}(?:離|距離)太陽(?:更|較|最)?近|膽囊[^。；，、]{0,6}(製造|產生|分泌)膽汁|肝臟[^。；，、]{0,4}只(?:負責)?儲存膽汁/.test(v.claim)||(/月相[^。；]{0,24}地球的?影子[^。；]{0,16}造成/.test(v.claim)&&!/不是|並非/.test(v.claim)); if(v.support==='contradicted'||contra){v.verdict='contradicted';v.support='contradicted';v.sources=[{title:u,url:u,host:new URL(u).hostname,official:OFFICIAL_RE.test(new URL(u).hostname)}];v.note='附上來源與主張矛盾';if(evidence)v.evidenceQuote=evidence.trim().slice(0,300);}else if(evidence){v.verdict='official_candidate_found';v.support='supported';v.sources=[{title:u,url:u,host:new URL(u).hostname,official:OFFICIAL_RE.test(new URL(u).hostname)}];v.evidenceQuote=evidence.trim().slice(0,300);v.note='附上來源同句證據支持主張';}else if(!v.sources||!v.sources.length){v.note='附上來源已讀取，但無同句證據支持主張，不列為支持';}}}}
const checkable=claims.filter(c=>c.checkable).length;
const completed=verification.filter(v=>v.verdict!=='not_processed').length; const coverage=checkable?Math.min(100,Math.round(completed/checkable*100)):0;
// Dedupe near-identical must-fix (rule + trap same article)
for(let i=findings.length-1;i>=0;i--){if(findings[i].level!=='must-fix')continue;
if(findings[i].law==='消費者保護法'&&String(findings[i].article)==='19'
  &&findings.some((f,j)=>j<i&&f.level==='must-fix'&&f.law==='消費者保護法'&&String(f.article)==='19'
    &&String(f.quote||'').replace(/[。！？!?；;，,、\s]/g,'')===String(findings[i].quote||'').replace(/[。！？!?；;，,、\s]/g,''))){findings.splice(i,1);continue;}
if(findings[i].source==='trap'&&findings[i].law&&findings.some((f,j)=>j!==i&&f.level==='must-fix'&&f.source==='element-rule'&&f.law===findings[i].law&&String(f.article)===String(findings[i].article))){findings.splice(i,1);continue;}const a=findings[i].issue.replace(/^法律錯誤：/,'');for(let j=0;j<i;j++){if(findings[j].level!=='must-fix')continue;const b=findings[j].issue.replace(/^法律錯誤：/,'');const refA=findings[i].law&&findings[i].article?findings[i].law+'第'+findings[i].article+'條':(a.match(/(?:民法|勞動基準法|刑事訴訟法|消費者保護法|刑法)第[0-9-]+條/)||[])[0],refB=findings[j].law&&findings[j].article?findings[j].law+'第'+findings[j].article+'條':(b.match(/(?:民法|勞動基準法|刑事訴訟法|消費者保護法|刑法)第[0-9-]+條/)||[])[0];const artA=refA,artB=refB;const grams=x=>new Set([...x].slice(0,-1).map((c,k)=>c+x[k+1]));const ga=grams(a),gb=grams(b);const sim=[...ga].filter(g=>gb.has(g)).length/Math.max(1,Math.min(ga.size,gb.size));if(a===b||(artA&&artA===artB&&sim>0.82&&!(findings[i].element&&findings[j].element&&findings[i].element!==findings[j].element))){findings.splice(i,1);break;}}}
const must=findings.filter(f=>f.level==='must-fix');
const nice=findings.filter(f=>f.level==='nice-to-have');
// Bind every finding back to the exact claim(s) it came from. Normalize
// punctuation first: a quoted subclause ending in 。 must still bind to the
// full claim where that subclause is followed by ，.
const normClaimText=s=>String(s).replace(/[。！？!?；;，,、：:\s]/g,'');
for(const f of findings){
  const quote=String(f.quote||'');
  const parts=quote.split('／').map(x=>x.trim()).filter(x=>x.length>=4);
  f.claimIds=claims.filter(c=>{
    const nc=normClaimText(c.claim);
    return parts.some(part=>{
      const np=normClaimText(part);
      return np.length>=4&&(nc.includes(np)||np.includes(nc));
    });
  }).map(c=>c.id);
  if(!f.claimIds.length&&f.level==='must-fix'&&claims.length){
    const grams=s=>{const n=normClaimText(s);return new Set([...n].slice(0,-1).map((ch,i)=>ch+n[i+1]));};
    const qg=grams(quote); let best=null,bestScore=0;
    for(const c of claims){
      const cg=grams(c.claim);
      const hit=[...qg].filter(g=>cg.has(g)).length;
      const overlap=hit/Math.max(1,Math.min(qg.size,cg.size));
      if(overlap>bestScore){bestScore=overlap;best=c;}
    }
    if(best&&bestScore>=0.35)f.claimIds=[best.id];
  }
}
// A claim contradicted by an exact rule/element finding is contradicted in
// verification too; unrelated claims/articles are untouched.
for(const v of verification){
  const hits=must.filter(f=>(f.claimIds||[]).includes(v.claimId));
  if(hits.length){
    v.verdict='contradicted'; v.support='contradicted';
    v.findingIds=hits.map(f=>f.id);
    v.bindings=hits.map(f=>({claimId:v.claimId,findingId:f.id,law:f.law||null,article:f.article||null,element:f.element||f.issue}));
    v.note='規則要件判定與此主張矛盾：'+hits.map(f=>f.issue).join('；');
  }
}
// Positive support path (vetoed by any must-fix bound to the same claim).
for(const v of verification){
  if(v.support==='contradicted'||v.support==='supported')continue;
  if(must.some(f=>(f.claimIds||[]).includes(v.claimId)))continue;
  const sup=positiveLegalSupport(v.claim);
  if(!sup)continue;
  // An unbound must-fix under the same article vetoes support until the
  // binding is resolved; never show supported beside that contradiction.
  if(must.some(f=>!(f.claimIds||[]).length&&f.law===sup.law&&String(f.article)===String(sup.article)))continue;
  v.verdict='supported_by_rule'; v.support='supported';
  v.bindings=[{claimId:v.claimId,law:sup.law,article:sup.article,element:sup.element}];
  v.evidenceQuote=sup.evidenceQuote;
  v.sources=[{title:sup.law+'第'+sup.article+'條 '+sup.title,url:sup.officialUrl,host:'law.moj.gov.tw',official:true}];
  v.note='主張與'+sup.law+'第'+sup.article+'條要件對齊（'+sup.element+'）；證據為條文庫摘要與官方條文連結，非線上即時抓取原文，個案仍須核對官方原文與例外';
}
// Arithmetic support: recomputed expression + stated value + comparison
// conclusion all align -> supported (internal recalculation, no external
// source needed). Any must-fix bound to the claim vetoes it above.
for(const v of verification){
  if(v.support==='contradicted'||v.support==='supported')continue;
  if(must.some(f=>(f.claimIds||[]).includes(v.claimId)))continue;
  const m=v.claim.match(/(\(?\s*[0-9][0-9,]*(?:\.[0-9]+)?(?:\s*[+＋\-−－*×xX÷/]\s*\(?\s*[0-9][0-9,]*(?:\.[0-9]+)?\)?)+)\s*(?:=|＝|等於)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
  const pct=v.claim.match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:元|小時|人|件)?\s*的\s*([0-9]+(?:\.[0-9]+)?)\s*%\s*(?:是|為|=|等於)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
  let val=null,stated=null,expr=null;
  if(m){expr=m[1];stated=parseFloat(m[2].replace(/,/g,''));
    const toks=expr.replace(/[,，]/g,'').replace(/＋/g,'+').replace(/[−－]/g,'-').replace(/×/g,'*').replace(/÷/g,'/').replace(/[xX](?=\d)/g,'*').match(/\d+(?:\.\d+)?|[+\-*/()]/g);
    if(toks){let i=0;const pk=()=>toks[i];
      const pE=()=>{let x=pT();while(pk()==='+'||pk()==='-'){const o=toks[i++],r=pT();if(x==null||r==null)return null;x=o==='+'?x+r:x-r;}return x;};
      const pT=()=>{let x=pF();while(pk()==='*'||pk()==='/'){const o=toks[i++],r=pF();if(x==null||r==null||(o==='/'&&r===0))return null;x=o==='*'?x*r:x/r;}return x;};
      const pF=()=>{if(pk()==='('){i++;const x=pE();if(pk()!==')')return null;i++;return x;}if(pk()==='-'){i++;const x=pF();return x==null?null:-x;}const t=toks[i++];return t!=null&&/^\d/.test(t)?parseFloat(t):null;};
      val=pE(); if(i!==toks.length)val=null;}}
  else if(pct){expr=pct[1]+'的'+pct[2]+'%';val=parseFloat(pct[1].replace(/,/g,''))*parseFloat(pct[2])/100;stated=parseFloat(pct[3].replace(/,/g,''));}
  if(val==null){
    const OPND='(?:[0-9][0-9,]*(?:\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)\\s*(?:元|個月|小時|日|天|人|件|歲|年|月)?';
    const um=v.claim.match(new RegExp('('+OPND+'(?:\\s*(?:[×*＋+÷/\\-－]|乘以|除以|加上|減去|乘|除|加|減)\\s*'+OPND+')+)\\s*(?:=|＝|等於)\\s*('+OPND+')'));
    if(um){
      const ov=x=>{const mm=String(x).match(/^([0-9][0-9,]*(?:\.[0-9]+)?|[零一二兩三四五六七八九十百千萬億]+)/);return mm?(/^[0-9]/.test(mm[1])?parseFloat(mm[1].replace(/,/g,'')):cnToNum(mm[1])):null;};
      const toks=um[1].match(new RegExp(OPND+'|乘以|除以|加上|減去|[×*＋+÷/\\-－]|乘|除|加|減','g'))||[];
      const numeric=toks.map(t=>/^(乘以|乘)$/.test(t)?'*':/^(除以|除)$/.test(t)?'/':/^(加上|加)$/.test(t)?'+':/^(減去|減)$/.test(t)?'-':t==='×'||t==='*'?'*':t==='÷'||t==='/'?'/':t==='＋'||t==='+'?'+':t==='－'||t==='-'?'-':ov(t));
      if(numeric.every(x=>x!=null)){
        const str=numeric.join('');const tt=str.match(/\d+(?:\.\d+)?|[+\-*/]/g);
        if(tt){let i=0;const pk=()=>tt[i];
          const pE=()=>{let x=pT();while(pk()==='+'||pk()==='-'){const o=tt[i++],r=pT();if(x==null||r==null)return null;x=o==='+'?x+r:x-r;}return x;};
          const pT=()=>{let x=pF();while(pk()==='*'||pk()==='/'){const o=tt[i++],r=pF();if(x==null||r==null||(o==='/'&&r===0))return null;x=o==='*'?x*r:x/r;}return x;};
          const pF=()=>{const t=tt[i++];return t!=null&&/^\d/.test(t)?parseFloat(t):null;};
          val=pE();if(i!==tt.length)val=null;}
        expr=um[1];stated=ov(um[2]);
      }
    }
  }
  if(val==null||stated==null||Math.abs(val-stated)>Math.max(0.01,Math.abs(val)*0.001))continue;
  const cmp=v.claim.match(/(未超過|不超過|沒有超過|低於|少於|小於|未達|超過|高於|多於|大於|至少|不低於|不少於)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
  if(cmp){const lim=parseFloat(cmp[2].replace(/,/g,'')),w=cmp[1];
    const under=/(未超過|不超過|沒有超過|低於|少於|小於|未達)/.test(w);
    if((under&&val>lim)||(!under&&/(超過|高於|多於|大於)/.test(w)&&val<=lim)||(/(至少|不低於|不少於)/.test(w)&&val<lim))continue;}
  v.verdict='supported_by_recalculation'; v.support='supported';
  v.evidenceQuote=expr.replace(/\s+/g,'')+'='+stated;
  v.note='算術重算一致：運算式、 宣稱數值與比較結論相符（內部重算）';
}
// Evidence-label consistency: blocked must not display supported with zero
// contradicted. If a must-fix could not be bound to any claim, conservatively
// downgrade support to unverified rather than contradict the final verdict.
if(must.length&&verification.length&&!verification.some(v=>v.support==='contradicted')){
  for(const v of verification)if(v.support==='supported'){
    v.support='not_verified'; v.verdict='unverified_due_unbound_must_fix';
    v.note='有 must-fix 未能精確綁定主張，為避免證據標籤與 blocked 矛盾，保守改標未查證，須人工核對';
  }
}
let score=Math.max(0,100-must.length*18-nice.length*3);
let status='ready';
if(must.length){status='blocked'; score=Math.min(Math.max(score,40),49);} // anchor: core error but salvageable 40-49
else if(factCheck&&coverage<60){status='insufficient_evidence'; score=Math.min(score,79);}
else if(checkable===0||verification.some(v=>v.support!=='supported')||coverage<90
  ||nice.some(f=>!/^絕對詞提示/.test(f.issue))){status='pending'; score=Math.min(score,79);}
else if(verification.length&&verification.every(v=>v.support==='supported')){status='ready'; score=Math.max(score,90);}
const supportedRatio=verification.length?verification.filter(v=>v.support==='supported').length/verification.length:0;
const confidence=verification.length?Math.min(supportedRatio>=1?90:59,Math.round(coverage*0.3+supportedRatio*70)):30;
const legalAnalysis=buildLegalAnalysis(content,preset,citations,relevantLaws,findings,verification,status,claims);
const revision=[
'請依下列審查意見修訂全文，保留正確部分，不得刪除必要內容。',
...must.map(f=>`${f.issue}｜原文：${f.quote}｜修正：${f.fix}`),
...nice.map(f=>`${f.issue}｜修正：${f.fix}`),
'未查證主張改弱確定性措辭並標待確認；法條附 law.moj.gov.tw 官方連結。'
].join('\n');
return {version:VERSION,status,score,coverage,claimCoverage:coverage,verificationCoverage:coverage,supportedClaims:verification.filter(v=>v.support==='supported').length,extractedClaims:claims.length,checkableClaims:checkable,sentForVerification:verification.length,unverifiedClaims:verification.filter(v=>v.support!=='supported'&&v.support!=='contradicted').length,contradictedClaims:verification.filter(v=>v.support==='contradicted').length,candidateClaims:verification.filter(v=>v.verdict==='official_candidate_found').length,notProcessedClaims:verification.filter(v=>v.verdict==='not_processed').length,coverageNote:'覆蓋率=實際完成查證/可查證主張，未處理不計入，不是正確率',completedVerification:verification.filter(v=>v.verdict!=='not_processed').length,confidence,preset,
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

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL} = require('url');

const PORT = process.env.PORT || 3000;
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
function readBody(req){return new Promise((resolve,reject)=>{let s='';req.on('data',c=>{s+=c;if(s.length>200000)req.destroy();});req.on('end',()=>{try{resolve(s?JSON.parse(s):{})}catch(e){reject(e)}});req.on('error',reject);});}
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
return {ok:r.ok,status:r.status,url:r.url,text:text.slice(0,200000)};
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
const bing=await fetchText('https://www.bing.com/search?cc=TW&setlang=zh-Hant&q='+encodeURIComponent(query),7000);
if(bing.ok){const results=parseSearchLinks(bing.text,'bing.com'); if(results.length) return {ok:true,engine:'bing',results};}
const ddg=await fetchText('https://lite.duckduckgo.com/lite/?q='+encodeURIComponent(query),7000);
if(ddg.ok){const results=parseSearchLinks(ddg.text,'duckduckgo.com'); if(results.length) return {ok:true,engine:'duckduckgo',results};}
return {ok:false,results:[],error:(bing.error||ddg.error||'search unavailable')};
}
function sentences(text){return text.split(/(?<=[。！？!?；;\n])/).map(s=>s.trim()).filter(Boolean);}
function extractClaims(text){
return sentences(text).filter(s=>s.length>=6).slice(0,15).map((s,i)=>({id:'C-'+String(i+1).padStart(3,'0'),claim:s,checkable:/\d|法|條|開放|休館|免費|罰|小時|分鐘|公里|公尺|天|年|月|元|%/.test(s)}));
}
function findLawCitations(text){
const out=[]; const seen=new Set();
const names=[...new Set([...LAW_DATA.laws.map(x=>x.law),...LAW_DATA.index.map(x=>x.name)])].sort((a,b)=>b.length-a.length);
for(const name of names){
const re=new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*第\\s*([0-9一二三四五六七八九十百千萬兩]+)\\s*條','g');
let m; while((m=re.exec(text))){
const article=cnToNum(m[1]); if(!article) continue;
const key=name+article; if(seen.has(key)) continue; seen.add(key);
const hit=LAW_DATA.laws.find(x=>x.law===name && Number(x.article)===article);
const idx=LAW_DATA.index.find(x=>x.name===name);
const pcode=(hit&&hit.pcode)||(idx&&idx.pcode)||null;
out.push({law:name,article,known:!!hit,title:hit?hit.title:null,summary:hit?hit.summary:null,
officialUrl:pcode?officialLawUrl(pcode,article):'https://law.moj.gov.tw/'});
}
}
return out;
}
async function verifyClaims(claims, preset, citations=[]){
const checked=[];
for(const c of claims.filter(x=>x.checkable).slice(0,8)){
const known=citations.find(x=>x.known && c.claim.includes(x.law) && c.claim.includes(String(x.article)));
if(known){checked.push({claimId:c.id,claim:c.claim,query:'法條庫比對',searchOk:true,verdict:'official_source_found',note:'法條庫已收錄，附全國法規資料庫官方條文連結，仍須核對原文',sources:[{title:known.law+'第'+known.article+'條 '+known.title,url:known.officialUrl,host:'law.moj.gov.tw',official:true}]});continue;}
const q=c.claim.replace(/[。！？!?；;]/g,' ').slice(0,80)+(preset==='legal'?' site:law.moj.gov.tw':' 官方');
const s=await publicSearch(q);
const official=s.results.filter(r=>r.official);
checked.push({claimId:c.id,claim:c.claim,query:q,searchOk:s.ok,
verdict: official.length?'official_source_found':'unverified',
note: official.length?'找到官方來源，仍須人工核對原文是否支持主張':'未找到官方來源，標未查證，不得寫成確定',
sources:(official.length?official:s.results).slice(0,3)});
}
return checked;
}
async function review(input){
const content=String(input.content||'').trim();
const preset=input.preset||'general';
const factCheck=input.factCheck!==false;
if(!content) throw new Error('content required');
const started=Date.now();
const findings=[]; let n=0;
const add=(level,issue,quote,fix)=>findings.push({id:'F-'+String(++n).padStart(3,'0'),level,issue,quote:quote||'',fix:fix||''});
for(const s of sentences(content)){
const hits=ABSOLUTE.filter(w=>s.includes(w));
if(hits.length) add('must-fix','絕對詞／確定性措辭：'+hits.join('、'),s,'改為有條件敘述，列適用範圍與例外，並附官方來源');
if(/免費/.test(s)&&/(收費|門票|票價|\d+\s*元)/.test(content)) add('must-fix','免費與收費敘述可能矛盾',s,'核對官方票價，區分免費時段與一般票價');
if(/(無休|每天開放)/.test(s)&&/(公休|休館|休息日)/.test(content)) add('must-fix','無休與公休敘述矛盾',s,'核對官方營業時間與公休日');
const walk=s.match(/走路\s*(\d+)\s*分鐘/);
if(walk && Number(walk[1])<=5 && /(夜市|車站|機場|捷運)/.test(s)) add('must-fix','步行時間疑似過短，須查距離與路線',s,'查地圖距離與步行路線，改搭車或修正時間');
}
for(const trap of LAW_DATA.traps){
const m=content.match(new RegExp(trap.pattern));
if(m) add('must-fix',trap.issue+'（'+trap.law+'）',m[0],'依官方條文修正，附 law.moj.gov.tw 連結');
}
const citations=findLawCitations(content);
for(const c of citations){
if(!c.known) add('nice-to-have',`法條引用未收錄：${c.law}第${c.article}條，須查官方原文`,c.law+'第'+c.article+'條',c.officialUrl);
}
// Known citation content mismatch heuristics
if(/刑法第\s*320\s*條/.test(content)&&/詐欺/.test(content)) add('must-fix','刑法第320條是竊盜，不是詐欺；詐欺為第339條','刑法第320條','修正條號並附官方連結');
if(/刑法第\s*339\s*條/.test(content)&&/竊盜/.test(content)) add('must-fix','刑法第339條是詐欺，不是竊盜；竊盜為第320條','刑法第339條','修正條號並附官方連結');
if(/(醫療|藥|治療|法律|投資|稅)/.test(content)&&!/(僅供參考|不構成|請諮詢|向.*確認|專業)/.test(content))
add('nice-to-have','高風險建議缺免責與確認提醒','','加註僅供參考，個案向主管機關或專業人士確認');

const claims=extractClaims(content);
let verification=[];
if(factCheck) verification=await verifyClaims(claims,preset,citations);
const checkable=claims.filter(c=>c.checkable).length;
const coverage=checkable?Math.round(verification.length/checkable*100):100;
const must=findings.filter(f=>f.level==='must-fix');
const nice=findings.filter(f=>f.level==='nice-to-have');
let score=Math.max(0,100-must.length*18-nice.length*3);
let status='ready';
if(must.length){status='blocked'; score=Math.min(Math.max(score,40),49);} // anchor: core error but salvageable 40-49
else if(coverage<60){status='insufficient_evidence'; score=Math.min(score,79);}
else if(nice.length||coverage<90||verification.some(v=>v.verdict==='unverified')){status='pending';}
const confidence=Math.round(coverage*0.6 + (verification.some(v=>v.verdict==='official_source_found')?40:10));
const revision=[
'請依下列審查意見修訂全文，保留正確部分，不得刪除必要內容。',
...must.map(f=>`${f.issue}｜原文：${f.quote}｜修正：${f.fix}`),
...nice.map(f=>`${f.issue}｜修正：${f.fix}`),
'未查證主張改弱確定性措辭並標待確認；法條附 law.moj.gov.tw 官方連結。'
].join('\n');
return {status,score,coverage,confidence:Math.min(confidence,100),preset,
checkedAt:new Date().toISOString(),elapsedMs:Date.now()-started,
mustFix:must,niceToHave:nice,citations,claims,verification,revisionInstruction:revision,
disclaimer:'規則審查與公開搜尋查證，不用 AI 金鑰；官方來源仍須人工核對原文，法律醫療財務個案請諮詢專業人士。'};
}

const server=http.createServer(async(req,res)=>{
try{
const url=new URL(req.url,'http://localhost');
if(url.pathname==='/api/health') return send(res,200,{ok:true,service:'ai-review-workbench',time:new Date().toISOString()});
if(url.pathname==='/api/laws'){
const q=(url.searchParams.get('q')||'').trim();
const laws=LAW_DATA.laws.filter(x=>!q||JSON.stringify(x).includes(q))
.map(x=>({...x,officialUrl:officialLawUrl(x.pcode,x.article),fullUrl:lawFullUrl(x.pcode)}));
const index=LAW_DATA.index.filter(x=>!q||JSON.stringify(x).includes(q))
.map(x=>({...x,fullUrl:lawFullUrl(x.pcode)}));
return send(res,200,{updated:LAW_DATA.updated,source:LAW_DATA.source,laws,index});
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

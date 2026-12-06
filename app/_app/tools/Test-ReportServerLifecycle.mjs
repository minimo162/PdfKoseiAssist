import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync, rmSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn, execFileSync} from 'node:child_process';
import net from 'node:net';
import {createInterface} from 'node:readline';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const code=html.slice(html.indexOf('    function buildReportServerPs1Text()'),html.indexOf('    function buildReportOpenCmdText()'));
const text=Function(code+';return buildReportServerPs1Text();')();
const root=mkdtempSync(join(tmpdir(),'report-lifecycle-'));
mkdirSync(join(root,'_data'));
// 起動中のサーバーの記録（ポート・トークン・PID）と覚えたポートは、結果フォルダではなく利用者ごとの場所に置く
// （閲覧専用の共有フォルダでも開けるように、また同じ共有フォルダを開く人どうしで上書きし合わないように）。
// テストでは LOCALAPPDATA を一時フォルダに向ける。
const localApp=mkdtempSync(join(tmpdir(),'report-lifecycle-local-'));
const localDir=join(localApp,'PdfKoseiAssist','report-server');
const localFiles=ext=>existsSync(localDir)?readdirSync(localDir).filter(f=>f.endsWith(ext)).map(f=>join(localDir,f)):[];
const legacyIdentity=join(root,'_data','.report-server.json');
const portFile=join(root,'_data','.report-port');
const state=join(root,'_data','確認状況.json');
writeFileSync(join(root,'_data','指摘レポート.html'),'<title>report</title>');
writeFileSync(join(root,'_data','report-server.ps1'),text);
writeFileSync(join(root,'確認状況.json'),'{}');
const children=[];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// 最初の心拍までの待ち時間は長めにする。短いと、2つ目の起動（PowerShell の起動）が遅い CI では
// 1つ目のサーバーが心拍待ちで先に終わり、次の fetch が ECONNREFUSED になる（2026-09-27 main CI）。
// 心拍が来ないと終わることは、最後に 1 秒を指定して別に確かめている。
async function start(extra=[],dir=root) {
 const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',join(dir,'_data','report-server.ps1'),'-NoBrowser','-HeartbeatTimeoutSeconds','2','-ClosedGraceSeconds','1','-StartupTimeoutSeconds',extra[1] || '30'],{windowsHide:true,env:{...process.env,LOCALAPPDATA:localApp}});
 children.push(child); let errors=''; child.stderr.on('data',b=>errors+=b);
 const url=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('startup timeout '+errors)),10000);
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{if(line.startsWith('REPORT_URL=')){clearTimeout(timer);resolve(line.slice(11));}});
  child.on('exit',code=>{clearTimeout(timer);if(code)reject(Error('startup failed '+errors));});
 });
 return {child,url,errors:()=>errors};
}
async function waitExit(child) {
 for(let i=0;i<80 && child.exitCode===null;i++) await sleep(100);
 assert.equal(child.exitCode,0,'server should exit normally');
}
async function signal(server,path) {
 const url=new URL(server.url);url.pathname=path;
 const response=await fetch(url,{method:'POST',body:'{}'});assert.equal(response.status,200);
}
// 読み取り専用の結果フォルダを作る（ACL で現在の利用者の書き込みを拒否する）。後片付けで拒否を外す。
const roRoot=mkdtempSync(join(tmpdir(),'report-lifecycle-ro-'));
let roSid='';
const sys32=join(process.env.SystemRoot||'C:\\Windows','System32');
function denyWrite(dir){
 try {
  roSid=execFileSync(join(sys32,'whoami.exe'),['/user','/fo','csv','/nh'],{encoding:'utf8'}).trim().split(',').pop().replace(/"/g,'');
  execFileSync(join(sys32,'icacls.exe'),[dir,'/deny',`*${roSid}:(OI)(CI)(WD,AD)`],{stdio:'ignore'});
 } catch(e) { console.log('  note: icacls failed: '+e.message); }
}
function allowWrite(dir){ if(roSid) try{execFileSync(join(sys32,'icacls.exe'),[dir,'/remove:d',`*${roSid}`,'/T','/C'],{stdio:'ignore'});}catch{} }
try {
 // PowerShell 5.1 は文字列引数の $null を '' にするので、File.Replace に $null を渡すと毎回失敗する。
 assert(!/Replace\([^)]*\$null\s*\)/.test(text),'File.Replace must not be given $null (use [NullString]::Value)');
 assert(/\[IO\.File\]::Replace\(\$stateTmpPath, \$statePath, \[NullString\]::Value\)/.test(text),'File.Replace uses [NullString]::Value');
 let server=await start();
 // 覚えたポートが無い最初の起動は、フォルダのパスから決まる第一希望のポートを使う（動的ポート範囲の外の 20000〜29999）。
 // 第一希望はテスト側では計算しない（CI では Node と PowerShell でフォルダのパスの書き方が違い、値が食い違った）。
 const derivedPort=new URL(server.url).port;
 const derivedInRange=Number(derivedPort)>=20000 && Number(derivedPort)<=29999;
 if(!derivedInRange) console.log(`  note: the derived port was taken on this machine; the first launch fell back to ${derivedPort}`);
 assert.equal(readFileSync(portFile,'utf8').trim(),derivedPort,'the port is remembered for the next launch');
 assert.equal(localFiles('.port').length,1,'the port is also remembered per user');
 assert.equal(readFileSync(localFiles('.port')[0],'utf8').trim(),derivedPort,'the per-user port matches');
 assert.equal(localFiles('.json').length,1,'the running server is recorded per user');
 const identity=localFiles('.json')[0];
 assert.equal(JSON.parse(readFileSync(identity,'utf8')).port,Number(derivedPort),'the record has the port');
 assert(!existsSync(legacyIdentity),'the running server is not recorded in the result folder');
 assert.equal(decodeURIComponent(new URL(server.url).pathname),'/_data/指摘レポート.html','report is served from _data');
 assert(existsSync(state));assert(!existsSync(join(root,'確認状況.json')),'legacy marks migrated');
 const writable=await fetch(new URL('/__report-state',server.url));
 assert.equal(writable.headers.get('x-report-state-writable'),'1','a writable folder says marks can be saved');
 const duplicate=await start(); await waitExit(duplicate.child);
 assert.equal(duplicate.url,server.url,'second launch reuses same server and token');
 const denied=await fetch(new URL('/_data/.report-server.json',server.url));assert.equal(denied.status,403);
 const deniedPort=await fetch(new URL('/_data/.report-port',server.url));assert.equal(deniedPort.status,403);
 for(let i=0;i<5;i++){await signal(server,'/__report-heartbeat');await sleep(600);assert.equal(server.child.exitCode,null);}
 await signal(server,'/__report-closed');await sleep(400);await signal(server,'/__report-heartbeat');await sleep(1100);
 assert.equal(server.child.exitCode,null,'heartbeat cancels pending close');
 await signal(server,'/__report-closed');await waitExit(server.child);assert(!existsSync(identity));
 // 起動の間だけ第一希望のポートを別のプロセスがふさいでいた状況（CI で時々起きた、#224）。覚えたポートも無い。
 // 予備のポートに逃げても、それを _data/.report-port に覚え、開き直すと同じポートを使う。
 rmSync(portFile,{force:true}); for(const f of localFiles('.port')) rmSync(f,{force:true});
 const blocker=net.createServer();
 await new Promise((resolve,reject)=>{blocker.once('error',reject);blocker.listen(Number(derivedPort),'127.0.0.1',resolve);});
 server=await start();
 await new Promise(r=>blocker.close(r));
 const firstPort=new URL(server.url).port;
 assert.notEqual(firstPort,derivedPort,'a port another process listens on is never taken over');
 assert.equal(readFileSync(portFile,'utf8').trim(),firstPort,'the fallback port is remembered for the next launch');
 await signal(server,'/__report-closed');await waitExit(server.child);assert(!existsSync(identity));
 // 結果フォルダ側の記録が無くても（閲覧専用フォルダなど）、利用者ごとに覚えたポートで開き直す。
 rmSync(portFile,{force:true});
 server=await start();
 // 同じレポートは同じポートで開き直す（ブラウザに同じページと分かり、古いタブへ開き直しを知らせられる）。
 assert.equal(new URL(server.url).port,firstPort,`reopening the same report reuses its port (first=${firstPort} reopened=${new URL(server.url).port})`);
 await signal(server,'/__report-heartbeat');await waitExit(server.child);assert(!existsSync(identity),'heartbeat timeout cleans identity');
 // Simulate stale record after a killed server. The named mutex is free.
 // 覚えたポートが無ければ、また第一希望のポートに戻る。
 rmSync(portFile,{force:true}); for(const f of localFiles('.port')) rmSync(f,{force:true});
 writeFileSync(identity,JSON.stringify({port:1,token:'0'.repeat(32),pid:0}));
 server=await start(['-StartupTimeoutSeconds','1']);
 if(derivedInRange) assert.equal(new URL(server.url).port,derivedPort,'without a remembered port the folder uses its derived port again');
 await waitExit(server.child);assert(!existsSync(identity),'no first heartbeat exits and removes stale record');

 // 閲覧専用の共有フォルダに置いた結果フォルダ。以前は _data/.report-server.json の書き込みや
 // 旧 確認状況.json の移動で例外になり、レポートが開かなかった。
 mkdirSync(join(roRoot,'_data'));
 writeFileSync(join(roRoot,'_data','指摘レポート.html'),'<title>report</title>');
 writeFileSync(join(roRoot,'_data','report-server.ps1'),text);
 const roMarks=JSON.stringify({exported_at:'2026-01-01T00:00:00.000Z',done:['3']});
 writeFileSync(join(roRoot,'確認状況.json'),roMarks);
 denyWrite(roRoot);
 let probeDenied=false; try{writeFileSync(join(roRoot,'_data','probe.txt'),'x');}catch{probeDenied=true;}
 if(!probeDenied) { console.log('  note: could not make a read-only folder on this machine; skipped the read-only case'); }
 else {
  const ro=await start([],roRoot);
  assert.match(ro.url,/^http:\/\/127\.0\.0\.1:\d+\/_data\//,'a read-only result folder still opens the report');
  assert(!existsSync(join(roRoot,'_data','.report-server.json')) && !existsSync(join(roRoot,'_data','.report-port')),'nothing is written into the read-only folder');
  assert(existsSync(join(roRoot,'確認状況.json')),'legacy marks stay where they are');
  const roIdentity=localFiles('.json');
  assert.equal(roIdentity.length,1,'the running server of the read-only folder is recorded per user');
  const roState=await fetch(new URL('/__report-state',ro.url));
  assert.equal(roState.status,200);
  assert.equal(roState.headers.get('x-report-state-writable'),'0','a read-only folder says marks cannot be saved');
  assert.equal(await roState.text(),roMarks,'legacy marks that could not be moved are still read');
  const token=new URL(ro.url).searchParams.get('t');
  const roPut=await fetch(new URL('/__report-state',ro.url),{method:'PUT',headers:{'Content-Type':'application/json','X-Report-Token':token},body:roMarks});
  assert.equal(roPut.status,500,'a save that cannot be written fails visibly');
  assert.equal(ro.child.exitCode,null,'a failed save does not stop the server');
  const roDuplicate=await start([],roRoot); await waitExit(roDuplicate.child);
  assert.equal(roDuplicate.url,ro.url,'reopening a read-only folder reuses the running server');
  await signal(ro,'/__report-closed');await waitExit(ro.child);
  assert.equal(localFiles('.json').length,0,'the per-user record is removed on exit');
 }
 console.log('PASS ReportServerLifecycle');
} finally {
 for(const child of children) if(child.exitCode===null) {child.kill();await new Promise(r=>child.once('exit',r));}
 allowWrite(roRoot);
 rmSync(roRoot,{recursive:true,force:true});
 rmSync(root,{recursive:true,force:true});
 rmSync(localApp,{recursive:true,force:true});
}

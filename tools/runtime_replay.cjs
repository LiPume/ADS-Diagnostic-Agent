// Google Chrome on localhost. Run from the product root. No model requests.
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFileSync,spawn} = require('node:child_process');
const {setTimeout:wait} = require('node:timers/promises');
const assert = require('node:assert/strict');
const {chromium, expect} = require('../.local/frontend/node_modules/@playwright/test');
const base = process.env.ADS_UI_URL || 'http://127.0.0.1:58124';
if (new URL(base).hostname !== '127.0.0.1') throw Error('A loopback product URL is required.');
const out = path.resolve('docs/stability');
const ui = '.cockpit-experience[data-active-screen="live"] .cockpit-live ';
const slider = p => p.locator(ui+'.unified-timeline__slider');
const btn = (p,name) => p.getByRole('button',{name,exact:true});
const rates = p => p.locator(ui+'.unified-timeline__rate');
const pp = p => p.locator(ui+'.unified-timeline__play');
const stage = p => p.locator(ui+'[data-testid=apollo-three-stage]');
const r = n => Math.round(n*1000)/1000;
async function seek(p, t) {
  await slider(p).evaluate((n,t) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,String(t));
    n.dispatchEvent(new Event('input',{bubbles:true})); n.dispatchEvent(new Event('change',{bubbles:true}));
  },t);
}
async function play(p) {
  if (await pp(p).getAttribute('aria-label')==='播放回放') await pp(p).click();
}
async function live(p) {
  await btn(p,'02 分析工作台').click();
  await expect(stage(p)).toBeVisible();
  await expect.poll(async()=>Number(await slider(p).getAttribute('max'))).toBeGreaterThan(1);
}
async function load(p) {
  await p.goto(base+'/?cockpit=1&source=apollo&scene=scene03');
  await live(p); await seek(p,0); await rates(p).selectOption('2');
  await expect(p.locator(ui+'.apollo-3d-loading')).toHaveCount(0);
}
function attachMetrics() {
  window.__THREE_DEVTOOLS__ = new EventTarget();
  window.stageScenes = [];
  window.__THREE_DEVTOOLS__.addEventListener('observe',e=>{
    if(e.detail.isScene) window.stageScenes.push(new WeakRef(e.detail));
  });
  window.replayResources = {contexts:0, buffers:0, textures:0, programs:0, vertexArrays:0};
  const stats = window.replayResources;
  const counted = new WeakSet();
  for (const [type,key] of [['Buffer','buffers'],['Texture','textures'],['Program','programs'],['VertexArray','vertexArrays']]) {
    const resources = new WeakSet();
    for (const proto of [window.WebGLRenderingContext?.prototype,window.WebGL2RenderingContext?.prototype]) {
      if (!proto || typeof proto['create'+type] !== 'function') continue;
      for (const op of ['create','delete']) {
        const orig = proto[op+type];
        proto[op+type] = function(...args) {
          const result = orig.apply(this,args);
          if (!counted.has(this)) {counted.add(this); stats.contexts++;}
          if (op==='create' && result && !resources.has(result)) {resources.add(result);stats[key]++;}
          if (op==='delete' && args[0] && resources.delete(args[0])) stats[key]--;
          return result;
        };
      }
    }
  }
}
async function snapshot(browserCdp, cdp, page) {
  await cdp.send('HeapProfiler.collectGarbage');
  const js = await cdp.send('Runtime.getHeapUsage');
  const dom = await cdp.send('Memory.getDOMCounters');
  const info = await browserCdp.send('SystemInfo.getProcessInfo');
  const rssMiB = {};
  for (const {id,type} of info.processInfo) {
    try {
      const reading = Number(execFileSync('/bin/ps',['-o','rss=','-p',String(id)],{encoding:'utf8'}).trim())/1024;
      if (reading) rssMiB[type] = r((rssMiB[type]||0)+reading);
    } catch { /* A short-lived process may already have terminated. */ }
  }
  return {afterForcedGC:true,jsHeapUsedMiB:r(js.usedSize/1048576),
    v8MiB:Object.fromEntries(Object.entries(js).map(([name,value])=>[name,r(value/1048576)])), dom, rssMiB,
    webgl:await page.evaluate(()=>({...window.replayResources}))};
}
async function pass(page, tracks, dur) {
  await seek(page,0); await expect(pp(page)).toHaveAttribute('aria-label','播放回放');
  await page.waitForTimeout(450);
  const start=performance.now(); await play(page);
  const results=await page.evaluate(async ({dur,ui})=>{
    const range=document.querySelector(ui+'.unified-timeline__slider');
    const label=[...document.querySelectorAll(ui+'.apollo-kv-grid > div')].find(d=>d.querySelector('span')?.textContent==='预测发布时刻');
    const tag=document.querySelector(ui+'.apollo-focus-id');
    const dt=[],ages=[];
    let start=performance.now(), prev=null, regressed=0, moved=0, visibleIdFrames=0, lastIdPosition='', lastT=-1;
    await new Promise((resolve,reject)=>{
      function frame(now){
        if (prev!=null) dt.push(now-prev); prev=now;
        const t=Number(range.value);
        if(t+.001 < lastT)regressed++; lastT=t;
        const pred=parseFloat(label?.querySelector('strong')?.textContent ?? '');
        if (Number.isFinite(pred)) ages.push(t-pred);
        if (tag && !tag.hidden) {
          visibleIdFrames++;
          if(tag.style.transform!==lastIdPosition)moved++;
          lastIdPosition=tag.style.transform;
        }
        if (t>=dur-.005) return resolve();
        if (now-start>dur*1300+20000) return reject(new Error('Playback did not reach end'));
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    const stats=arr=>{if(!arr.length)return null;arr.sort((a,b)=>a-b);const q=k=>+arr[Math.min(arr.length-1,Math.floor(k*arr.length))].toFixed(3);
      return {samples:arr.length,min:q(0),p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};};
    return {endTimeS:lastT,intervalMs:stats(dt),framesOver50ms:dt.filter(v=>v>50).length,
      framesOver100ms:dt.filter(v=>v>100).length,predictionPublicationAgeS:stats(ages),backwardClockSteps:regressed,
      visibleIdFrames,positionUpdates:moved};
  },{dur,ui});
  await page.waitForTimeout(350);
  return {elapsedS:r((performance.now()-start)/1000),...results,frameRequests:tracks.count};
}
async function transitions(p, tracks) {
  await btn(p,'01 场景管理').click();
  const group=p.getByRole('button',{name:/仿真示例 \(12\)/});
  if (!await p.getByRole('button',{name:/Scene 01 ·/}).isVisible()) await group.click();
  const sequence = ['01','02','08','01','03'];
  const canvasRef=await p.getByTestId('apollo-webgl-canvas').elementHandle();
  for(const id of sequence)await p.getByRole('button',{name:new RegExp('Scene '+id+' ·')}).click({force:true});
  await live(p); await seek(p,6.5);
  await expect(stage(p)).toHaveAttribute('data-scene-id','scene03');
  await expect(p.locator(ui+'.apollo-3d-loading')).toHaveCount(0);
  const reused=await canvasRef.evaluate(n=>n===document.querySelector('[data-testid=apollo-webgl-canvas]'));
  const mods=['控制','预测','规划','控制','预测'];
  for(const name of mods)await p.getByRole('tab',{name,exact:true}).click();
  await expect(p.getByRole('tab',{name:'预测',exact:true})).toHaveAttribute('aria-selected','true');
  const duration=Number(await slider(p).getAttribute('max'));
  const box=await slider(p).boundingBox();
  const before=tracks.count;
  await p.mouse.move(box.x+box.width*.12,box.y+box.height/2); await p.mouse.down();
  await p.mouse.move(box.x+box.width*.72,box.y+box.height/2,{steps:90}); await p.mouse.up();
  const clock=Number(await slider(p).inputValue());
  await expect.poll(()=>tracks.lastScene).toBe('scene03');
  await expect.poll(()=>Math.abs(clock-tracks.lastTime)).toBeLessThan(.00001);
  await expect(p.locator(ui+'.apollo-3d-loading')).toHaveCount(0);
  const pane=p.locator(ui+'.apollo-kv-grid > div').filter({hasText:'预测发布时刻'}).locator('strong');
  await expect.poll(async()=>parseFloat(await pane.innerText())).toBeCloseTo(tracks.lastPrediction,2);
  const requests=tracks.count-before;
  await p.waitForTimeout(350);
  const rawPoses=tracks.lastObjects.map(({id,x,y})=>({id,x,y}));
  const rendered=await p.evaluate(raw=>{
    const compared=[];
    for(const ref of window.stageScenes) ref.deref()?.traverse(node=>{
      if(!node.parent || !node.visible || !node.isGroup || node.userData.obstacleId==null)return;
      const record=raw.find(o=>o.id===node.userData.obstacleId);
      if(record && record.x!=null && record.y!=null)compared.push({id:record.id,
        errorM:Math.hypot(node.position.x-record.x,-node.position.z-record.y)});
    });
    return compared;
  },rawPoses);
  assert.ok(rendered.length>0 && rendered.every(o=>o.errorM<1e-6),'paused mesh differs from recorded actor at drag release');
  return {pausedActorPoseErrorsM:rendered,sceneSelections:sequence,selectedScene:await stage(p).getAttribute('data-scene-id'),
    sameCanvas:reused,modules:mods,finalTab:'预测',drag:{pointerMoves:90,frameRequests:requests,
      releaseTimeS:clock,confirmedResponseTimeS:tracks.lastTime,domPredictionS:parseFloat(await pane.innerText()),
      responsePredictionS:tracks.lastPrediction,paused:Math.abs(Number(await slider(p).inputValue())-clock)<1e-8,
      durationS:duration}};
}
async function movie(browser) {
  const page=await browser.newPage({viewport:{width:1440,height:900},locale:'zh-CN'});
  const tmp=await fs.mkdtemp(path.resolve('.local/stability-runs/runtime-film-'));
  const cdp=await page.context().newCDPSession(page);
  const frames=[];const writes=[];
  try {
    await load(page);
    await page.getByTestId('apollo-3d-actor-strip').getByRole('button',{name:'#428',exact:true}).click();
    await expect(page.locator(ui+'.apollo-3d-target-pill')).toContainText('#428');
    await seek(page,0);await page.waitForTimeout(400);
    const dur=Number(await slider(page).getAttribute('max'));
    let firstStamp=0;
    cdp.on('Page.screencastFrame',({data,metadata,sessionId})=>{
      cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{});
      const stamp=metadata.timestamp;
      if(!firstStamp)firstStamp=stamp;
      // Preserve source wall time while avoiding redundant near-identical frames.
      if(frames.length && stamp-frames.at(-1).stamp<.075)return;
      const name=String(frames.length+1).padStart(5,'0')+'.jpg';frames.push({stamp,name});
      writes.push(fs.writeFile(path.join(tmp,name),Buffer.from(data,'base64')));
    });
    await cdp.send('Page.startScreencast',{format:'jpeg',quality:78,maxWidth:1280,maxHeight:800,everyNthFrame:1});
    await play(page);
    await expect.poll(async()=>Number(await slider(page).inputValue()),{timeout:dur*1300+20000}).toBeGreaterThanOrEqual(dur-.005);
    await cdp.send('Page.stopScreencast');await Promise.all(writes);
    assert.ok(frames.length>20);
    const lines=frames.flatMap((f,i)=>[`file '${f.name}'`,`duration ${i+1<frames.length?frames[i+1].stamp-f.stamp:.12}`]);
    lines.push(`file '${frames.at(-1).name}'`);
    const manifest=path.join(tmp,'frames.txt');await fs.writeFile(manifest,lines.join('\n')+'\n');
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y','-f','concat','-safe','1','-i',manifest,
      '-vf','fps=12,scale=1280:-2','-c:v','libx264','-pix_fmt','yuv420p','-crf','23','-movflags','+faststart',path.join(out,'scene03-replay.mp4')]);
    return {scene:'scene03',selectedTarget:428,rate:2,recordedLogIntervalS:[0,dur],capturedFrames:frames.length,
      recordingWallS:r(frames.at(-1).stamp-firstStamp),file:'scene03-replay.mp4'};
  } finally {
    await page.close();await fs.rm(tmp,{recursive:true,force:true});
  }
}
async function motionCheck(browser) {
  const context=await browser.newContext({viewport:{width:1440,height:900},locale:'zh-CN'});
  try {
    await context.addInitScript(attachMetrics);
    const p=await context.newPage();
    const envResponse=p.waitForResponse(res=>new URL(res.url()).pathname==='/api/v1/scenes/scene03/environment' && res.ok());
    await load(p);const env=await (await envResponse).json();
    await seek(p,14);await rates(p).selectOption('1');await p.waitForTimeout(450);await play(p);
    return await p.evaluate(async track=>{
      const slider=document.querySelector('.cockpit-live .unified-timeline__slider');
      const samples=[];
      let maxCrossTrackM=0;
      const begin=performance.now();
      await new Promise(resolve=>{
        function observe(){
          const t=Number(slider.value);
          let actor;
          for(const r of window.stageScenes)r.deref()?.traverse(o=>{
            if(o.isGroup && o.visible && o.userData.obstacleId===428)actor=o;
          });
          if(actor){
            const x=actor.position.x,y=-actor.position.z;
            let nearest;
            for(let i=1;i<track.length;i++){
              const a=track[i-1],b=track[i],dt=b.t_s-a.t_s,dx=b.x-a.x,dy=b.y-a.y;
              if(a.t_s>t+.35 || b.t_s<t-.35 || dt<=0 || dt>.5 || Math.hypot(dx,dy)/dt<1)continue;
              const f=Math.max(0,Math.min(1,((x-a.x)*dx+(y-a.y)*dy)/(dx*dx+dy*dy)));
              const dist=Math.hypot(x-a.x-f*dx,y-a.y-f*dy);
              if(!nearest || dist<nearest.dist)nearest={t:a.t_s+f*dt,dist};
            }
            if(nearest){samples.push((nearest.t-t)*1000);maxCrossTrackM=Math.max(maxCrossTrackM,nearest.dist);}
          }
          if(performance.now()-begin>=4300)resolve();else requestAnimationFrame(observe);
        }
        requestAnimationFrame(observe);
      });
      samples.sort((a,b)=>a-b);
      if(samples.length<30)throw Error('Insufficient moving actor samples');
      const pct=p=>Number(samples[Math.min(samples.length-1, Math.floor(samples.length*p))].toFixed(3));
      return {targetId:428,startS:14,endS:Number(slider.value),rate:1,samples:samples.length,
        recoveredPoseTimeMinusDisplayedSliderMs:{min:pct(0),p50:pct(.5),p95:pct(.95),max:pct(1)},
        maxCrossTrackM,method:'Nearest point on same-ID recorded motion segments within 0.35 s of displayed clock; speed above 1 m/s; segment gap at most 0.5 s.'};
    },env.motion.obstacles['428'].track);
  } finally {await context.close();}
}
// A separate Chrome instance, observed with the public CDP WebSocket directly.
// No Network.enable, request-body collection, screenshots or video during these passes.
async function nativeMemory() {
  const profile=await fs.mkdtemp(path.resolve('.local/stability-runs/runtime-chrome-'));
  const child=spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',[
    '--headless','--no-first-run','--disable-background-networking','--disable-component-update',
    '--disable-sync','--password-store=basic','--use-mock-keychain','--enable-webgl','--ignore-gpu-blocklist',
    '--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  const stopped=new Promise(resolve=>child.once('exit',resolve));
  const sockets=[];
  async function connect(url) {
    const ws=new WebSocket(url);sockets.push(ws);
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    const awaiting=new Map();let id=0;
    ws.onmessage=e=>{const msg=JSON.parse(e.data);const entry=awaiting.get(msg.id);
      if(entry){awaiting.delete(msg.id);msg.error?entry.reject(Error(msg.error.message)):entry.resolve(msg.result);}};
    return {send(method,params={}){const n=++id;return new Promise((resolve,reject)=>{
      awaiting.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));
    });}};
  }
  try {
    let port=0,browserPath;
    for(let i=0;i<100&&!port;i++) {
      try {const lines=(await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split('\n');port=Number(lines[0]);browserPath=lines[1];}catch{await wait(100);}
    }
    assert.ok(port&&browserPath);
    const browser=await connect('ws://127.0.0.1:'+port+browserPath);
    const tab=(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(t=>t.type==='page');
    const cdp=await connect(tab.webSocketDebuggerUrl);
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:'('+attachMetrics.toString()+')()'});
    await cdp.send('Page.navigate',{url:base+'/?cockpit=1&source=apollo&scene=scene03'});
    const ev=async expression=>{
      const row=await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if(row.exceptionDetails)throw Error(row.exceptionDetails.exception?.description||row.exceptionDetails.text);
      return row.result.value;
    };
    for(let i=0;i<100;i++){
      if(await ev("document.querySelector('[data-testid=apollo-three-stage]')!=null"))break;
      await wait(120);
    }
    await ev("Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='02 分析工作台').click()");
    const selectors={range:ui+'.unified-timeline__slider',speed:ui+'.unified-timeline__rate',play:ui+'.unified-timeline__play'};
    const prepare=`((sel)=>{const range=document.querySelector(sel.range),speed=document.querySelector(sel.speed);if(!range||!speed)return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(range,'0');
      range.dispatchEvent(new Event('input',{bubbles:true}));range.dispatchEvent(new Event('change',{bubbles:true}));
      speed.value='2';speed.dispatchEvent(new Event('change',{bubbles:true}));return +range.max>1;
    })(${JSON.stringify(selectors)})`;
    for(let i=0;i<100;i++){if(await ev(prepare))break;await wait(100);}
    const key=process.env.ADS_RSS_GROUP || 'normal';
    const runs=[];
    const reportPath=path.join(out,'performance.json');let report=JSON.parse(await fs.readFile(reportPath,'utf8'));
    report.nativeRssControls??={};const group={protocol:'Direct CDP without Network.enable',rate:2,startedAt:new Date().toISOString(),runs};
    report.nativeRssControls[key]=group;
    for(let i=0;i<Number(process.env.ADS_RSS_PASSES||8);i++){
      await ev(prepare);await wait(450);
      await ev(`(() => {const b=document.querySelector(${JSON.stringify(selectors.play)});if(b.getAttribute('aria-label')==='播放回放')b.click();})()`);
      const t0=Date.now();
      while(!await ev(`(e=>+e.value>=+e.max-.005)(document.querySelector(${JSON.stringify(selectors.range)}))`)){
        if(Date.now()-t0>60000)throw Error('Direct CDP replay timed out'); await wait(150);
      }
      await wait(350);
      runs.push({elapsedS:r((Date.now()-t0)/1000),memory:await snapshot(browser,cdp,{evaluate:()=>ev('({...window.replayResources})')})});
      await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
      console.log('native',key,i+1,runs.at(-1).memory.rssMiB.renderer,runs.at(-1).memory.jsHeapUsedMiB);
    }
    await cdp.send('Memory.simulatePressureNotification',{level:'critical'});await wait(1000);
    group.afterLocalCriticalPressure=await snapshot(browser,cdp,{evaluate:()=>ev('({...window.replayResources})')});
    group.completedAt=new Date().toISOString();
    group.rssScope='RSS summed per process type of the dedicated Chrome instance; GPU process RSS is not GPU VRAM.';
    await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  }finally{
    for(const ws of sockets)ws.close();
    child.kill('SIGTERM');await stopped;await fs.rm(profile,{recursive:true,force:true});
  }
}
async function main() {
  if(process.argv.includes('--native-rss'))return nativeMemory();
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-webgl','--ignore-gpu-blocklist']});
  if(process.argv.includes('--motion-only') || process.argv.includes('--video-only')) {
    try {
      const report=JSON.parse(await fs.readFile(path.join(out,'performance.json'),'utf8'));
      if(process.argv.includes('--video-only'))report.video=await movie(browser);
      else report.motionSync=await motionCheck(browser);
      await fs.writeFile(path.join(out,'performance.json'),JSON.stringify(report,null,2)+'\n');
      console.log(process.argv.includes('--video-only')?report.video:report.motionSync);
    } finally {await browser.close();}
    return;
  }
  const report={browser:browser.version(),origin:base,headless:true,viewport:[1440,900],scene:'scene03',rate:2,
    units:'MiB; wall-clock requestAnimationFrame intervals in ms',errors:[],passes:[],startedAt:new Date().toISOString()};
  const persist=async()=>fs.writeFile(path.join(out,'performance.json'),JSON.stringify(report,null,2)+'\n');
  try {
    const c=await browser.newContext({viewport:{width:1440,height:900},locale:'zh-CN'});
    await c.addInitScript(attachMetrics);
    const p=await c.newPage();const cdp=await c.newCDPSession(p), browserCdp=await browser.newBrowserCDPSession();
    const gpu=await browserCdp.send('SystemInfo.getInfo'); report.gpuRenderer=gpu.gpu.auxAttributes.glRenderer;
    p.on('pageerror',e=>report.errors.push(e.message));
    const tracks={count:0,lastTime:-1,lastPrediction:-1,lastScene:null};
    p.on('request',req=>{if(/\/frame\?/.test(req.url()))tracks.count++;});
    const onResponse=async res=>{
      const u=new URL(res.url());
      if(!u.pathname.endsWith('/frame')||!res.ok())return;
      try{
        const body=await res.json();tracks.lastTime=body.t_s; tracks.lastPrediction=body.messages?.prediction?.t_s;
        tracks.lastScene=u.pathname.split('/').at(-2);tracks.lastObjects=body.objects??[];
      }catch{ /* cancelled playback request */ }
    };
    p.on('response',onResponse);
    await load(p);
    report.transitions=await transitions(p,tracks);
    p.off('response',onResponse);
    const dur=Number(await slider(p).getAttribute('max')); report.durationS=dur;
    await rates(p).selectOption('2');await seek(p,0);await p.waitForTimeout(500);
    for(let i=0;i<8;i++) {
      tracks.count=0;
      const m=await pass(p,tracks,dur);
      report.passes.push({kind:i===0?'warmup':'measured',...m,memory:await snapshot(browserCdp,cdp,p)});
      await persist();console.log('pass',i+1,m.elapsedS,m.intervalMs.p95,report.passes.at(-1).memory.jsHeapUsedMiB);
    }
    await c.close();
    report.video=await movie(browser);
    report.motionSync=await motionCheck(browser);
    assert.equal(report.errors.length,0,report.errors.join('\n'));
    assert.ok(report.passes.every(run=>run.backwardClockSteps===0 && run.endTimeS>=dur-.005));
    report.completedAt=new Date().toISOString();
    await persist();
  } catch(e){report.failure=String(e);await persist();throw e;} finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});

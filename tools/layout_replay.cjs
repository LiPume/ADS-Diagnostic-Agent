// Run against the installed product using Google Chrome. Measurements are in CSS pixels.
const { chromium, expect } = require("../.local/frontend/node_modules/@playwright/test");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const base = process.env.ADS_UI_URL || "http://127.0.0.1:5173";
const out = process.env.ADS_LAYOUT_OUTPUT || "docs/stability";
const baseline = process.argv.includes("--baseline");
const long = process.argv.includes("--playthrough");
const nativeWindow = process.argv.includes("--mac-window");
const selectors = {
  stage: '[data-testid=apollo-three-stage]', hud: '.apollo-3d-hud-bottom',
  stagePin: '.apollo-3d-pin-btn', stageHorizon: '.apollo-3d-horizon input',
  pin: '[data-testid=workbench-pin]', horizon: '[data-testid=workbench-horizon]',
  card: '.apollo-evidence-card', timeline: '.unified-timeline', chart: '.apollo-chart-card',
  chain: '.ev-chain', chainStatus: '.ev-chain__nearest-hint', console: '.dg-diag-console',
};
const screenRoot = name => `.cockpit-experience[data-active-screen="${name}"] .cockpit-${name}`;
const visible = (page, css) => page.locator(['live','diagnosis'].map(name=>screenRoot(name)+' '+css+':visible').join(',')).first();
async function seek(page, value) {
  const slider = visible(page, '.unified-timeline__slider');
  await slider.evaluate((el, val) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(val));
    el.dispatchEvent(new Event('input', {bubbles:true}));
    el.dispatchEvent(new Event('change', {bubbles:true}));
  }, value);
}
async function play(page) {
  const button = visible(page, '.unified-timeline__play');
  if (await button.getAttribute('aria-label') === '播放回放') await button.click();
}
async function observe(page, duration) {
  return page.evaluate(async ({selectors, duration}) => {
    const metrics = {}, states = new Set(), timing = [];
    const begin = performance.now();
    let last = begin;
    const clocks = [];
    const name = document.querySelector(".cockpit-experience").dataset.activeScreen;
    const root = document.querySelector(".cockpit-"+name);
    const elements = Object.fromEntries(Object.entries(selectors).map(([key, css]) =>
      [key,[...root.querySelectorAll(css)].find(e => e.getClientRects().length && e.offsetWidth)]));
    await new Promise(resolve => {
      function sample(t) {
        timing.push(t-last); last=t;
        for (const [k, el] of Object.entries(elements)) {
          if (!el) continue;
          const box = el.getBoundingClientRect(), coords = [box.x,box.y,box.width,box.height];
          const m = metrics[k] ||= {min:[...coords],max:[...coords],samples:0,detached:0};
          if (!el.isConnected || !box.height) { m.detached++; continue; }
          m.samples++;
          coords.forEach((v,i) => {m.min[i]=Math.min(v,m.min[i]);m.max[i]=Math.max(v,m.max[i]);});
        }
        if (elements.chainStatus) states.add(elements.chainStatus.textContent);
        const clock = root.querySelector('.unified-timeline__slider');
        if (clock) clocks.push(Number(clock.value));
        if (t-begin < duration) requestAnimationFrame(sample); else resolve();
      }
      requestAnimationFrame(sample);
    });
    for (const m of Object.values(metrics)) {
      m.delta = m.max.map((v,i) => Number((v-m.min[i]).toFixed(3)));
    }
    timing.sort((a,b)=>a-b);
    return {metrics, uniqueChainMessages:states.size, frames:timing.length,
      frameMedianMs:timing[Math.floor(timing.length*.5)], frameP95Ms:timing[Math.floor(timing.length*.95)],
      longFrameCount:timing.filter(t=>t>100).length,
      playhead:[clocks[0],clocks.at(-1)], maxTime:Math.max(...clocks),
      viewport:[innerWidth,innerHeight],scrollWidth:document.documentElement.scrollWidth};
  }, {selectors,duration});
}
async function main() {
  await fs.mkdir(out,{recursive:true});
  const browser = await chromium.launch({channel:"chrome",headless:!nativeWindow,args:["--enable-webgl","--ignore-gpu-blocklist",...(nativeWindow?["--window-size=1200,816"]:[])]});
  const records = [], errors = [], missing = [], issues = [];
  const sizes = nativeWindow ? [[1200,816]] : long ? [[1440,900]] : [[1440,900],[1920,1080],[1280,800]];
  try {
    for (const [width,height] of sizes) {
      const page = await browser.newPage({viewport:nativeWindow?null:{width,height},locale:"zh-CN"});
      page.on("pageerror",err=>errors.push(err.message));
      page.on("response",r=>{ if(r.status()>=400)errors.push(r.status()+" "+new URL(r.url()).pathname); });
      const scenes = long ? (process.env.ADS_REPLAY_SCENES || 'scene01,scene02,scene03,scene04').split(',') : ['scene03'];
      for(const scene of scenes) {
        await page.goto(base+'/?cockpit=1&source=apollo&scene='+scene);
        await page.getByRole("button",{name:"02 分析工作台",exact:true}).click();
        const slider=visible(page,'.unified-timeline__slider');
        await expect(slider).toBeVisible();
        await expect.poll(async()=>Number(await slider.getAttribute("max"))).toBeGreaterThan(.01);
        await expect(visible(page,'[data-testid=apollo-three-stage] canvas')).toBeVisible();
        await page.waitForTimeout(700);
        const screens=long?['live']:['live','diagnosis'];
        for(const screen of screens) {
          if(screen==='diagnosis')await page.getByRole("button",{name:"03 智能体诊断",exact:true}).click();
          await expect(page.locator(".cockpit-experience")).toHaveAttribute("data-active-screen",screen);
          await page.waitForTimeout(700);
          await seek(page,long?0:9.5);
          await page.waitForTimeout(700);
          const dur=Number(await slider.getAttribute('max'));
          await visible(page,'.unified-timeline__rate').selectOption(long?'4':'1');
          await play(page);
          const measured=await observe(page,long?dur*260+1000:4500);
          const record={scene,screen,width,height,durationS:dur,...measured};
          if(!long) {
            record.controlOverflowPx=await page.locator(screenRoot(screen)+' .unified-timeline').evaluate(tl=>{
              const box=tl.getBoundingClientRect();
              return Math.max(0,...Array.from(tl.querySelectorAll('.unified-timeline__controls button, .unified-timeline__slider,.unified-timeline__rate')).map(el=>{
                const r=el.getBoundingClientRect();return Math.max(r.right-box.right, box.left-r.left);
              }));
            });
            if(record.controlOverflowPx>1)issues.push({width,screen,controlOverflowPx:record.controlOverflowPx});
          }
          if(long) {
            record.completed=measured.maxTime>=dur-.22;
            const t=Math.min(9.95,dur/2);
            await seek(page,t);
            await page.waitForTimeout(400);
            const p0=Number(await slider.inputValue());
            await page.waitForTimeout(200);
            record.paused=Math.abs(Number(await slider.inputValue())-p0)<.001;
            const step=page.locator(screenRoot(screen)).getByRole('button',{name:'下一帧',exact:true});
            if(await step.count() && await step.isEnabled()) {
              await step.click(); await page.waitForTimeout(350);
              record.stepDeltaS=Number(await slider.inputValue())-p0;
            }
            if(!record.completed||!record.paused||!(record.stepDeltaS>0))issues.push({scene,completed:record.completed,paused:record.paused,step:record.stepDeltaS});
          } else {
            const expected=screen==='live'?['stage','hud','stagePin','stageHorizon','pin','horizon','card','timeline','chart']:['chain','chainStatus','console','timeline'];
            for(const k of expected)if(!measured.metrics[k])missing.push([width,screen,k]);
            await page.screenshot({path:path.join(out,`chrome-${width}-${screen}.png`)});
          }
          records.push(record);
          console.log(scene,width,screen,JSON.stringify(Object.fromEntries(Object.entries(measured.metrics).map(([k,v])=>[k,v.delta]))));
        }
      }
      await page.close();
    }
  } finally {
    const bad = records.flatMap(r=>Object.entries(r.metrics).filter(([,m])=>m.detached||Math.max(...m.delta)>1).map(([k,m])=>[r.scene,r.width,r.screen,k,m.delta,m.detached]));
    await fs.writeFile(path.join(out,long?'playthrough.json':nativeWindow?'mac-window.json':'layout.json'),JSON.stringify({browser:browser.version(),records,errors,missing,issues,bad},null,2)+'\n');
    await browser.close();
    if(!baseline)assert.ok(!bad.length&&!missing.length&&!errors.length&&!issues.length,JSON.stringify({bad,missing,errors,issues}));
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});

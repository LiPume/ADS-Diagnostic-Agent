// Run from the built Mac checkout. Only the offline mode is submitted.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {chromium} = require('../.local/frontend/node_modules/playwright');
const base = process.env.DG_TEST_ORIGIN.replace(/\/$/, '');
const origin = new URL(base).origin;
const scene = process.env.DG_TEST_SCENE || 'demo-straight';
const password = fs.readFileSync(process.env.DG_TEST_PASSWORD_FILE, 'utf8').trim();
const local = origin === 'https://127.0.0.1:18443';
(async () => {
  const browser = await chromium.launch({channel:'chrome', args:['--enable-webgl','--enable-unsafe-swiftshader']});
  try {
    const guest = await browser.newContext({ignoreHTTPSErrors:local});
    for (const path of ['/app', '/api/v1/scenes', '/ws', '/scenes.json']) {
      assert.equal((await guest.request.get(base+path)).status(), 401);
    }
    if (!local) {
      const landing = await guest.newPage();
      await landing.goto(base+'/');
      await landing.getByRole('button',{name:'进入工作台',exact:true}).waitFor();
      assert.equal(await landing.locator('dialog[open]').count(), 0);
    }
    await guest.close();
    for (const [width, height] of [[1440,900], [1920,1080]]) {
      const context = await browser.newContext({viewport:{width,height}, ignoreHTTPSErrors:local,
        locale:'zh-CN'});
      const page = await context.newPage();
      const errors = [];
      const crossOrigin = new Set();
      page.on('pageerror', e => errors.push(e.message));
      page.on('request', r => {if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== origin) crossOrigin.add(new URL(r.url()).origin);});
      await page.goto(base+'/');
      const hero = page.locator('.hero-video');
      await page.waitForFunction(() => document.querySelector('.hero-video')?.videoWidth > 0);
      assert.equal(await hero.getAttribute('src'), '/driveguard/intro/road.mp4');
      await page.getByRole('link',{name:'技术路线'}).click();
      await page.waitForFunction(() => Math.abs(document.querySelector('.showcase').scrollTop - document.querySelector('#route').offsetTop) < 3 && !document.querySelector('.lenis-locked'));
      console.log(width, 'original road and route section loaded');
      await page.locator('.brand').click();
      await page.waitForFunction(() => document.querySelector('.showcase').scrollTop < 50);
      const enter = page.getByRole('button',{name:'进入工作台',exact:true});
      await enter.click();
      await page.getByLabel('访问密码').fill('incorrect-test');
      await page.getByRole('button',{name:'进入',exact:true}).click();
      await page.getByRole('alert').filter({hasText:'密码不正确'}).waitFor();
      await page.getByLabel('访问密码').fill(password);
      await page.getByRole('button',{name:'进入',exact:true}).click();
      await page.waitForURL('**/driveguard/app?**');
      console.log(width, 'wrong password rejected, session accepted');
      const sessionCookie = (await context.cookies()).find(c=>c.name==='__Secure-driveguard_session');
      assert.ok(sessionCookie?.httpOnly && sessionCookie.secure);
      await page.reload();
      assert.equal((await context.request.get(base+'/api/v1/scenes')).status(),200);
      await page.goto(base+'/app?cockpit=1&source=apollo&scene='+encodeURIComponent(scene));
      await page.getByRole('button',{name:'02 分析工作台',exact:true}).click();
      const slider = page.locator('.unified-timeline__slider:visible').first();
      await slider.waitFor();
      await slider.focus();
      await slider.press('ArrowRight');
      await page.locator('[data-testid=apollo-three-stage] canvas:visible').first().waitFor();
      const checks = await page.evaluate(async ({base,scene}) => {
        const get = async path => (await fetch(base+'/api/v1/'+path)).json();
        const catalog = await get('scenes');
        const config = await get('model-config');
        const frame = await get('scenes/'+scene+'/frame?t_s=2');
        const analysis = await get('scenes/'+scene+'/analysis?start_s=0&end_s=4');
        const denied = await fetch(base+'/api/v1/model-config/test', {method:'POST'});
        const wsMode = await new Promise((resolve,reject) => {
          const ws = new WebSocket(base.replace(/^http/,'ws')+'/ws');
          const timer=setTimeout(()=>{ws.close();reject(new Error('WebSocket timeout'));},8000);
          ws.onopen=()=>ws.send(JSON.stringify({time:1,speedKmh:8}));
          ws.onmessage=e=>{clearTimeout(timer);ws.close();resolve(JSON.parse(e.data).mode);};
          ws.onerror=()=>{clearTimeout(timer);reject(new Error('WebSocket error'));};
        });
        return {width:innerWidth,height:innerHeight,docWidth:document.documentElement.scrollWidth,
          cases:catalog.scenes.filter(s=>!s.id.startsWith('import-')).length,
          receipts:Object.keys(frame.receipts||{}).length,analysisFields:Object.keys(analysis).length,
          model:config.status, configLeak:/base_url|key_hint|api_key|data_paths/i.test(JSON.stringify(config)),
          adminDenied:denied.status,wsMode};
      }, {base,scene});
      assert.equal(checks.docWidth,width);
      assert.ok(checks.receipts>0 && checks.analysisFields>1);
      assert.equal(checks.adminDenied,403); assert.equal(checks.wsMode,'fallback'); assert.equal(checks.configLeak,false);
      await page.reload();
      assert.deepEqual(errors,[]); assert.equal(crossOrigin.size,0,Array.from(crossOrigin).join(' '));
      console.log(JSON.stringify(checks));
      await context.close();
    }
  } finally { await browser.close(); }
})().catch(e=>{console.error(e.stack);process.exitCode=1;});

// Check control containment as well as visibility; stable coordinates alone do not catch clipping.
const { chromium, expect } = require("../.local/frontend/node_modules/@playwright/test");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    const bounds = [];
    for (const [width,height] of [[1200,816],[1280,800],[1440,900],[1470,859],[1920,1080]]) {
      await page.setViewportSize({width,height});
      await page.goto((process.env.ADS_UI_URL || "http://127.0.0.1:5173")+"/?cockpit=1&source=apollo&scene=scene03");
      for (const [screen, label] of [["live","02 分析工作台"],["diagnosis","03 智能体诊断"]]) {
        await page.getByRole("button",{name:label,exact:true}).click();
        const root = page.locator(".cockpit-"+screen);
        await expect(root.getByRole("slider",{name:"场景回放时间轴"})).toBeVisible();
        await page.waitForTimeout(650);
        const observed = await root.evaluate((el) => {
          const controls = el.querySelector(".unified-timeline");
          const frame = controls.getBoundingClientRect();
          const button = controls.querySelector(".unified-timeline__win-btn");
          const measured = [...controls.querySelectorAll(".unified-timeline__controls > *")].map(e=>{
            const r=e.getBoundingClientRect();
            return {control:e.getAttribute("aria-label") || e.textContent, x:r.x, right:r.right,
              inside:r.left >= frame.left-1 && r.right <= frame.right+1 && r.width>0};
          });
          return {frame:[frame.left,frame.right], windowRight:button.getBoundingClientRect().right,
            buttonTextFits:button.scrollWidth <= button.clientWidth+1,
            horizonWidth: el.querySelector(".apollo-horizon-inline input")?.getBoundingClientRect().width,
            hudFontPx:parseFloat(getComputedStyle(el.querySelector(".apollo-3d-hud-metrics span")||el).fontSize),
            controls:measured};
        });
        bounds.push({width,height,screen,...observed});
        assert.ok(observed.controls.every(c=>c.inside) && observed.buttonTextFits,JSON.stringify(bounds.at(-1)));
        if (screen === "live") assert.ok(observed.horizonWidth >= 45, "工作台滑块可拖动长度不足 45 CSS px");
      }
    }
    console.log(JSON.stringify({browser:await browser.version(),bounds},null,2));
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});

// Exercise the running installation against real media, Record caches and the local API.
const { chromium, expect } = require("../.local/frontend/node_modules/@playwright/test");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");

const base = process.env.ADS_UI_URL || "http://127.0.0.1:5173";
const api = process.env.ADS_API_URL || "http://127.0.0.1:8080";
const capture = process.argv.includes("--screenshots");
const pictures = new Map();
const checks = [];
const errors = [];
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function step(name, work) {
  await work();
  checks.push(name);
  console.log("PASS", name);
}

async function exportedJson(page, link) {
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  assert.equal(await download.failure(), null);
  assert.match(download.suggestedFilename(), /\.json$/i);
  return JSON.parse(await fs.readFile(await download.path(), "utf8"));
}

async function screenshot(name, page, region) {
  if (!capture) return;
  await page.evaluate(() => document.fonts.ready);
  pictures.set(name, region ? await region.screenshot() : await page.screenshot());
}

async function checkFontFloor(locator, minimum) {
  await expect(locator.first()).toBeVisible();
  const sizes = await locator.evaluateAll(elements =>
    elements.map(el => Number.parseFloat(getComputedStyle(el).fontSize))
  );
  assert.ok(sizes.every(size => size >= minimum), "低于字号底线：" + sizes.join(", "));
}

async function roadFlow(page) {
  const cockpit = page.locator(".cockpit-experience");
  const roadReport = page.getByRole("region", { name: "诊断报告" });
  const frameResults = [];
  let roadReportId;
  page.on("websocket", socket => {
    if (new URL(socket.url()).pathname !== "/ws") return;
    socket.on("socketerror", e => errors.push("WebSocket " + e));
    socket.on("framereceived", ({ payload }) => frameResults.push(JSON.parse(String(payload))));
  });
  await step("首页进入驾驶舱，切换 nuScenes 场景并播放真实视频", async () => {
    await page.goto(base);
    await button(page, "进入效果展示").click();
    // The movie can already be playing while the cockpit is sliding into view.
    // Send the first wheel gesture only after its screen owns pointer input.
    await expect(page.getByTestId("view-transition-stage")).toHaveAttribute(
      "data-view-transition-phase", "cockpit",
    );
    const select = page.getByLabel("选择数据场景");
    await expect(select.locator("option")).toHaveCount(10);
    await select.selectOption("scene-0061");
    const video = page.getByTestId("cockpit-scene-video-entry");
    await expect(video).toHaveAttribute("src", /scene-0061\/sample\.mp4$/);
    await expect.poll(() => video.evaluate(v => v.videoWidth)).toBeGreaterThan(0);
    await expect.poll(() => video.evaluate(v => v.currentTime)).toBeGreaterThan(.2);
  });
  async function nextScreen(screen) {
    await page.mouse.move(30, 450);
    await page.mouse.wheel(0, 1000);
    await expect(cockpit).toHaveAttribute("data-active-screen", screen, { timeout: 15000 });
    const region = cockpit.locator('[data-cockpit-screen="' + screen + '"]');
    await expect.poll(async () => Math.abs((await region.boundingBox()).y)).toBeLessThan(8);
  }
  await step("实时解析和 WebSocket 当前帧诊断", async () => {
    await nextScreen("live");
    await button(page, "诊断当前帧").click();
    const dialog = page.getByRole("dialog", { name: "当前帧诊断" });
    await expect.poll(() => frameResults.length).toBe(1);
    assert.equal(frameResults[0].mode, "fallback");
    await expect(dialog).toContainText(frameResults[0].conclusion);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");
  });
  await step("全场景风险诊断和驾驶舱报告", async () => {
    await nextScreen("diagnosis");
    await button(page, "启动全域诊断").click();
    await expect(roadReport).toContainText("当前使用本地可验证分析", { timeout: 60000 });
    await expect(roadReport.getByRole("heading", { name: "工区左转跟车" })).toBeVisible();
    await checkFontFloor(roadReport.locator(".report-executive p"), 14);
    await checkFontFloor(roadReport.locator(".report-score-strip dt"), 12);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/diagnoses"),
      button(roadReport, "重新诊断").click(),
    ]);
    assert.equal(response.request().postDataJSON().force, true);
    roadReportId = (await response.json()).jobId;
    await expect(roadReport).toContainText("当前使用本地可验证分析", { timeout: 60000 });
  });
  await step("道路报告档案重新打开与 JSON 导出", async () => {
    await button(page, "报告档案").click();
    const dialog = page.getByRole("dialog", { name: "道路场景报告档案" });
    const select = dialog.getByLabel("已保存的道路报告");
    await select.selectOption(roadReportId);
    const data = await exportedJson(page, dialog.getByRole("link", { name: "导出 JSON" }));
    assert.equal(data.scene_id, "scene-0061");
    assert.equal(data.origin, "live");
    assert.equal(data.id, await select.inputValue());
    await button(dialog, "在驾驶舱打开").click();
    await expect(dialog).toBeHidden();
    await expect(roadReport).toContainText(data.report.analysis.executive_summary);
    await button(page, "报告档案").click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(cockpit).toHaveAttribute("data-active-screen", "report");
  });
  await page.getByRole("link", { name: "Apollo 故障诊断", exact: true }).click();
}

async function apolloFlow(page) {
  const select = page.getByLabel("统一场景库");
  const desk = page.locator(".ads-workspace");
  const range = page.getByLabel("Record 回放时间");
  const inspector = page.getByRole("region", { name: "多模块分析工作台" });
  const report = page.locator("article.ads-report");
  let data, samples;
  const analysisResponse = (res, test) => {
    const url = new URL(res.url());
    return url.pathname === "/api/v1/scenes/scene03/analysis" && test(url.searchParams);
  };
  await step("Apollo 场景库、BEV 轨迹回放与实际拖动时间轴", async () => {
    for (const id of ["scene04", "scene03"]) {
      await select.selectOption(id);
      await expect(page.getByRole("heading", { name: "Apollo Scene " + id.slice(-2), exact: true })).toBeVisible();
    }
    const initial = Number(await range.inputValue());
    await button(page, "播放回放").click();
    await expect.poll(async () => Number(await range.inputValue())).toBeGreaterThan(initial);
    await button(page, "暂停回放").click();
    await range.scrollIntoViewIfNeeded();
    const box = await range.boundingBox();
    await page.mouse.move(box.x + box.width * .4, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * .7, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    assert.ok(Number(await range.inputValue()) > Number(await range.getAttribute("max")) * .65);
    await expect(page.locator(".ads-bev .ads-trace[d^='M']").first()).toBeVisible();
    await checkFontFloor(desk.locator(".ads-state .ads-meter small"), 12);
    const [response] = await Promise.all([
      page.waitForResponse(r => analysisResponse(r, q => q.get("target_id") === "428")),
      page.getByLabel("分析目标").selectOption("428"),
    ]);
    samples = (await response.json()).samples;
  });
  await step("点击真实测量曲线后时间轴定位到对应样本", async () => {
    await button(inspector, "规划与控制").click();
    const chart = inspector.getByRole("img", { name: "窗口测量曲线" });
    const sample = samples[Math.floor(samples.length * .75)];
    const fraction = (sample.t_s - samples[0].t_s) / (samples.at(-1).t_s - samples[0].t_s);
    await chart.scrollIntoViewIfNeeded();
    const point = await chart.evaluate((svg, fraction) => {
      const grid = svg.querySelector("line");
      const left = grid.x1.baseVal.value, right = grid.x2.baseVal.value;
      const p = new DOMPoint(left + (right - left) * fraction, 72).matrixTransform(svg.getScreenCTM());
      return { x: p.x, y: p.y };
    }, fraction);
    await page.mouse.click(point.x, point.y);
    await expect.poll(async () => Math.abs(Number(await range.inputValue()) - sample.t_s)).toBeLessThan(.011);
  });
  await step("Prediction / Planning / Control 与上下游消息", async () => {
    for (const [tab, metric] of [
      ["预测与观测", "预测分类"], ["轨迹与净空", "规划首点目标"],
      ["规划与控制", "控制参考加速度"], ["消息消费", "查看源消息"],
    ]) {
      await button(inspector, tab).click();
      await expect(button(inspector, tab)).toHaveAttribute("aria-pressed", "true");
      await expect(inspector.getByText(metric, { exact: false }).first()).toBeVisible();
    }
    const raw = inspector.locator("details").filter({ has: page.locator("summary", { hasText: "查看消息解析字段" }) });
    await expect(raw).not.toHaveAttribute("open", "");
    await raw.locator("summary").click();
    await expect(raw.locator("pre")).toContainText("{");
    await raw.locator("summary").click();
  });
  await step("完整日志覆盖折叠与查看", async () => {
    await button(page, "数据详情").click();
    const details = page.getByRole("region", { name: "场景数据详情" });
    const cell = details.getByRole("cell", { name: "/apollo/planning", exact: true });
    await expect(cell).toBeHidden();
    await details.locator("summary").filter({ hasText: "Topic 消息计数" }).click();
    await expect(cell).toBeVisible();
  });
  await step("生成 Apollo 本次报告，保存记录与 JSON 导出核对", async () => {
    await button(page, "诊断与报告").click();
    await button(page, "启动诊断").click();
    await expect(report).toBeVisible({ timeout: 30000 });
    data = await exportedJson(page, report.getByRole("link", { name: /导出/ }));
    assert.equal(data.scene_id, "scene03");
    assert.equal(data.origin, "live");
    assert.equal(data.mode, "offline");
    assert.equal(data.window.target_id, 428);
    assert.ok(data.evidence.length > 0);
    await expect(report).toContainText(data.conclusion);
    await checkFontFloor(report.locator(".ads-evidence-detail"), 14);
    await screenshot("apollo-report", page, report);
    const history = page.getByLabel("已保存的诊断报告");
    await history.selectOption("");
    await expect(report).toBeHidden();
    await history.selectOption(data.id);
    await expect(report).toContainText(data.conclusion);
  });
  await step("证据回跳至同一 Record 时间和目标，读取对应模块消息", async () => {
    const finding = data.evidence.find(e => e.source === "prediction_error");
    assert.ok(finding);
    await button(page, "运行回放").click();
    await page.getByLabel("分析目标").selectOption("");
    await button(page, "诊断与报告").click();
    const controls = page.getByRole("region", { name: "诊断任务与报告" });
    await controls.locator("summary").filter({ hasText: "调整诊断窗口" }).click();
    await controls.getByLabel("终点 / s").fill("2");
    await Promise.all([
      page.waitForResponse(r => analysisResponse(r, q => q.get("end_s") === "2" && !q.has("target_id"))),
      button(controls, "分析窗口").click(),
    ]);
    const [restored] = await Promise.all([
      page.waitForResponse(r => analysisResponse(r, q =>
        Number(q.get("start_s")) === data.window.start_s && Number(q.get("end_s")) === data.window.end_s
        && q.get("target_id") === String(data.window.target_id))),
      report.locator(".ads-evidence button").filter({ hasText: finding.id }).click(),
    ]);
    assert.equal((await restored.json()).end_s, data.window.end_s);
    await expect(range).toBeVisible();
    assert.ok(Math.abs(Number(await range.inputValue()) - finding.t_s) <= .011);
    await expect(page.getByLabel("分析目标")).toHaveValue(String(finding.target_id));
    await expect(page.locator(".ads-bev svg text").filter({ hasText: "自车" })).toBeVisible();
    assert.ok(await desk.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await desk.evaluate(el => { el.scrollTop = 0; });
    await screenshot("apollo-workspace", page);
    await button(inspector, "消息消费").click();
    await expect(inspector.getByText("完整输入头唯一匹配").first()).toBeVisible();
    const clocks = inspector.locator("summary").filter({ hasText: "对齐消息及原始时钟" });
    await clocks.click();
    await expect(inspector.getByRole("cell", { name: "/apollo/planning", exact: true })).toBeVisible();
    await screenshot("apollo-evidence", page, inspector);
  });
  await step("从统一场景库切回指定 nuScenes 路段", async () => {
    await select.selectOption("scene-0103");
    await expect(page.getByLabel("选择数据场景")).toHaveValue("scene-0103");
    await expect(page.getByTestId("cockpit-scene-video-entry")).toHaveAttribute("src", /scene-0103\/sample\.mp4$/);
  });
  return { reportId: data.id, evidenceCount: data.evidence.length };
}

async function main() {
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: capture ? 1.5 : 1, locale: "zh-CN" });
    page.setDefaultTimeout(15000);
    const health = await page.request.get(api + "/health");
    assert.equal((await health.json()).mode, "fallback", "浏览器回归需要以默认离线模式启动服务。");
    page.on("console", msg => { if (msg.type() === "error") errors.push("console: " + msg.text()); });
    page.on("pageerror", e => errors.push("page: " + e.message));
    page.on("response", res => { if (res.status() >= 400) errors.push(res.status() + " " + res.url()); });
    await roadFlow(page);
    const result = await apolloFlow(page);
    assert.deepEqual(errors, []);
    if (capture) {
      const out = path.resolve(__dirname, "../docs/assets");
      await fs.mkdir(out, { recursive: true });
      for (const [name, png] of pictures) await fs.writeFile(path.join(out, name + ".png"), png);
    }
    console.log(JSON.stringify({ checks: checks.length, browserErrors: errors.length, screenshots: pictures.size, ...result }));
  } finally {
    if (errors.length) console.error(errors.join("\n"));
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

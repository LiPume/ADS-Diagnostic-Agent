// Exercise the unified 4-stage Autodrive cockpit against real nuScenes media, Apollo 3D Record replay, and the local API.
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

async function setRangeValue(locator, val) {
  await locator.evaluate((el, v) => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(el, String(v));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, val);
}

async function exportedJson(page, trigger) {
  const [download] = await Promise.all([page.waitForEvent("download"), trigger.click()]);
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
  const sizes = await locator.evaluateAll((elements) =>
    elements.map((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
  );
  assert.ok(
    sizes.every((size) => size >= minimum),
    "低于字号底线：" + sizes.join(", "),
  );
}

async function roadFlow(page) {
  const cockpit = page.locator(".cockpit-experience");
  const roadReport = page.getByRole("region", { name: "诊断报告" });
  const frameResults = [];
  let roadReportId;

  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws") return;
    socket.on("socketerror", (e) => errors.push("WebSocket " + e));
    socket.on("framereceived", ({ payload }) =>
      frameResults.push(JSON.parse(String(payload))),
    );
  });

  await step("首页进入统一驾驶舱，验证 22 场景筛选并播放 nuScenes 真实视频", async () => {
    await page.goto(base);
    await page.getByRole("button", { name: /进入工作台/ }).click();
    await expect(page.getByTestId("view-transition-stage")).toHaveAttribute(
      "data-view-transition-phase",
      "cockpit",
      { timeout: 12000 },
    );
    await expect(page.getByRole("button", { name: /全部 \(\d+\)/ })).toBeVisible();
    await page.getByRole("button", { name: /真实道路 \(10\)/ }).click();
    await page.getByRole("button", { name: /工区左转跟车/ }).click();
    const video = page.getByTestId("cockpit-scene-video-entry");
    await expect(video).toHaveAttribute("src", /scene-0061\/sample\.mp4$/);
    await expect.poll(() => video.evaluate((v) => v.videoWidth)).toBeGreaterThan(0);
    await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeGreaterThan(0.15);
    await screenshot("cockpit-entry", page);
  });

  await step("nuScenes 02 分析工作台与 WebSocket 当前帧诊断", async () => {
    await button(page, "02 分析工作台").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");
    await page.waitForTimeout(600);
    await screenshot("nuscenes-live", page);
    await button(page, "诊断当前帧").click();
    const dialog = page.getByRole("dialog", { name: "当前帧诊断" });
    await expect.poll(() => frameResults.length, { timeout: 25000 }).toBe(1);
    assert.ok(["fallback", "model"].includes(frameResults[0].mode));
    await expect(dialog).toContainText(frameResults[0].conclusion);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");
  });

  await step("nuScenes 03 智能体诊断与 04 诊断报告重跑", async () => {
    await button(page, "03 智能体诊断").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "diagnosis");
    await button(page, "启动全域诊断").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "report", { timeout: 60000 });
    await expect(roadReport.getByRole("heading", { name: "工区左转跟车" })).toBeVisible();
    await checkFontFloor(roadReport.locator(".report-executive p"), 14);
    await checkFontFloor(roadReport.locator(".report-score-strip dt"), 12);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/diagnoses",
      ),
      button(roadReport, "重新诊断").click(),
    ]);
    assert.equal(response.request().postDataJSON().force, true);
    roadReportId = (await response.json()).jobId;
    await expect(cockpit).toHaveAttribute("data-active-screen", "report", { timeout: 60000 });
    await expect(roadReport.getByRole("heading", { name: "工区左转跟车" })).toBeVisible();
  });

  await step("统一报告档案重新打开道路报告与 JSON 导出", async () => {
    await button(page, "报告档案").click();
    const dialog = page.getByRole("dialog", { name: "诊断报告档案" });
    const select = dialog.getByLabel("已保存的诊断报告");
    await expect.poll(async () => select.locator(`option[value="${roadReportId}"]`).count()).toBe(1);
    await select.selectOption(roadReportId);
    const data = await exportedJson(page, dialog.getByRole("link", { name: "导出 JSON" }));
    assert.equal(data.scene_id, "scene-0061");
    assert.equal(data.origin, "live");
    await button(dialog, "在驾驶舱打开").click();
    await expect(dialog).toBeHidden();
    await expect(roadReport).toContainText(data.report.analysis.executive_summary);
  });
}

async function apolloFlow(page) {
  const cockpit = page.locator(".cockpit-experience");
  const reportRegion = page.getByRole("region", { name: "诊断报告" });
  const liveSlider = page.locator(".cockpit-live").getByLabel("场景回放时间轴");
  let exportedReport;
  let analysisSamples = [];

  await step("同一驾驶舱内无缝切换至 Apollo Scene 03，验证高精地图三维动态运动", async () => {
    await button(page, "01 场景管理").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "entry");
    await page.getByRole("button", { name: /仿真示例 \(12\)/ }).click();
    await page.getByRole("button", { name: /Scene 03 · 双车道绕障与邻道会车/ }).click();
    await expect(page.getByTestId("apollo-three-stage")).toBeVisible();
    await expect(page.getByTestId("apollo-three-stage")).toContainText("高精地图");

    // Verify visual Model Settings modal opens and closes cleanly from top navbar
    await page.getByTestId("nav-model-config-btn").click();
    const settingsDialog = page.getByRole("dialog", { name: "模型与系统设置" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "关闭" }).click();
    await expect(settingsDialog).toBeHidden();

    await button(page, "02 分析工作台").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");
    await page.waitForTimeout(550);
    const t0 = Number(await liveSlider.inputValue());
    await expect.poll(async () => Number(await liveSlider.inputValue())).toBeGreaterThan(t0 + 0.15);
    // Verify live first-pass telemetry sync & zero-jitter timeline layout during active playback
    await expect.poll(async () => page.locator(".apollo-evidence-card").innerText()).toContain("预测发布时刻");
    const tlLayout = await page.evaluate(() => {
      const play = document.querySelector(".cockpit-live .unified-timeline__play").getBoundingClientRect();
      const clk = document.querySelector(".cockpit-live .unified-timeline__clock").getBoundingClientRect();
      const win = document.querySelector(".cockpit-live .unified-timeline__win-btn").getBoundingClientRect();
      return {
        yDiff: Math.abs((play.top + play.height / 2) - (clk.top + clk.height / 2)),
        winH: win.height,
      };
    });
    assert.ok(tlLayout.yDiff <= 2, "时间轴读秒未与按钮水平居中：" + tlLayout.yDiff);
    assert.ok(tlLayout.winH <= 34, "窗口按钮发生折行：" + tlLayout.winH);
  });

  await step("点击三维目标 #428，固定预测 #10081 并验证事后观测误差与下游消费链", async () => {
    // Pause & seek to 10.8s where #428 is directly in front of ego
    const [analysisResp] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/api/v1/scenes/scene03/analysis" &&
          new URL(r.url()).searchParams.get("target_id") === "428",
      ),
      (async () => {
        await setRangeValue(liveSlider, 10.8);
        await page.waitForTimeout(350);
        const tag428 = page.locator(".apollo-3d-tag").filter({ hasText: "#428" });
        if (await tag428.count()) {
          await tag428.first().click();
        } else {
          await page.getByTestId("apollo-3d-actor-strip").getByRole("button", { name: "#428" }).click();
        }
      })(),
    ]);
    analysisSamples = (await analysisResp.json()).samples;
    assert.ok(analysisSamples.length > 20);

    // Seek to 14.98731s (Prediction #10081 -> Planning #3838 -> Control #48969)
    await setRangeValue(liveSlider, 14.98731);
    await page.waitForTimeout(450);
    await button(page, "聚焦目标").click();
    await page.getByRole("button", { name: /固定当前预测版本|固定预测版本/ }).first().click();
    await expect(page.getByTestId("apollo-3d-pin-hud")).toContainText("46.38 m");

    // Verify 02 分析工作台 stays cleanly scoped to 3 module tabs (NO 证据链 tab before diagnosis)
    await expect(page.getByRole("tab", { name: "预测", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "规划", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "控制", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "证据链", exact: true })).toHaveCount(0);

    // Verify scrolling inside 02 right monitor panel NEVER jumps to 03/04
    const monitorBox = await page.locator(".cockpit-monitor").boundingBox();
    assert.ok(monitorBox, "找不到 02 右侧实时监测面板");
    await page.mouse.move(monitorBox.x + monitorBox.width * 0.5, monitorBox.y + monitorBox.height * 0.75);
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, 320);
      await page.waitForTimeout(50);
    }
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");

    // Verify raw JSON & Topic counts on-demand dialog
    await page.getByRole("button", { name: /原始报文/ }).first().click();
    const rawDialog = page.getByRole("dialog", { name: "原始报文与场景数据详情" });
    await expect(rawDialog).toBeVisible();
    const topicDetails = rawDialog.locator("details").filter({ hasText: "全量 Topic 通道计数" });
    await topicDetails.locator("summary").click();
    await expect(topicDetails.getByRole("cell", { name: "/apollo/planning", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(rawDialog).toBeHidden();

    // Unpin before clicking chart / running diagnosis
    await page.getByRole("button", { name: /已固定预测|取消固定/ }).first().click();
    await page.getByRole("tab", { name: "预测", exact: true }).click();
  });

  await step("单击时序图表定位对应采样时刻", async () => {
    const chart = page.locator(".cockpit-live").getByRole("img", { name: /多序列联动时序曲线/ });
    await chart.scrollIntoViewIfNeeded();
    const box = await chart.boundingBox();
    // Click at 60% width inside plot area (padL=44, padR=14)
    const frac = 0.6;
    const clickX = box.x + 44 + (box.width - 58) * frac;
    const clickY = box.y + box.height * 0.5;
    const before = Number(await liveSlider.inputValue());
    await page.mouse.click(clickX, clickY);
    await expect.poll(async () => Math.abs(Number(await liveSlider.inputValue()) - before)).toBeGreaterThan(0.1);
  });

  await step("Apollo 03 中文数据传递链路、滚动防误触与离线 HINT 诊断", async () => {
    // Seek back to 14.98731s so 03 shows the verified Prediction -> Planning -> Control chain
    await setRangeValue(liveSlider, 14.98731);
    await page.waitForTimeout(450);

    await button(page, "03 智能体诊断").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "diagnosis");
    await page.waitForTimeout(350);

    // Verify crisp Chinese chain cards (no raw #seq or cryptic OK)
    const chain = page.locator(".ev-chain");
    await expect(chain).toContainText("预测模块");
    await expect(chain).toContainText("规划模块");
    await expect(chain).toContainText("控制模块");
    await expect(chain).toContainText("已传递");
    await expect(chain).toContainText("时刻 14.99 秒");
    await screenshot("apollo-evidence", page);

    // Verify scrolling inside 03 bottom-right Diagnosis Console NEVER jumps to 04
    const diagActionBox = await page.locator(".cockpit-diagnosis__action").boundingBox();
    assert.ok(diagActionBox, "找不到 03 右下角故障诊断控制台");
    await page.mouse.move(diagActionBox.x + diagActionBox.width * 0.5, diagActionBox.y + diagActionBox.height * 0.6);
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, 360);
      await page.waitForTimeout(50);
    }
    await expect(cockpit).toHaveAttribute("data-active-screen", "diagnosis");

    await page.getByRole("tab", { name: "离线诊断" }).click();
    await page.getByTestId("start-diagnosis-btn").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "report", { timeout: 35000 });
    await expect(reportRegion).toContainText("预测模块");
    await expect(reportRegion).toContainText("六项模块专项核验结果");
    await page.waitForTimeout(500);
    await screenshot("apollo-report", page);

    exportedReport = await exportedJson(page, reportRegion.getByRole("link", { name: "导出 JSON" }));
    assert.equal(exportedReport.scene_id, "scene03");
    assert.equal(exportedReport.origin, "live");
    assert.equal(exportedReport.mode, "offline");
    assert.equal(exportedReport.window.target_id, 428);

    const finding = exportedReport.evidence.find((e) => e.source === "prediction_error");
    assert.ok(finding, "缺少预测误差证据");

    // Change window to [0, 4] first, then click evidence in 04 to verify full state restoration!
    await button(page, "返回分析工作台").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");
    await page.locator(".cockpit-live").getByRole("button", { name: /窗口/ }).click();
    await page.locator(".cockpit-live").getByLabel("分析终点秒").fill("4");
    await page.locator(".cockpit-live").getByRole("button", { name: "应用窗口" }).click();

    await button(page, "04 诊断报告").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "report");
    await reportRegion
      .locator(".report-evidence-index button")
      .filter({ hasText: "预测中心与后续观测偏离" })
      .first()
      .click();
    await button(page, "返回分析工作台").click();
    await expect(cockpit).toHaveAttribute("data-active-screen", "live");
    await expect
      .poll(async () => Math.abs(Number(await liveSlider.inputValue()) - finding.t_s))
      .toBeLessThan(0.011);
    const expectedErr = (finding.detail.match(/(\d+\.\d+)\s*(?:m|米)/) || [])[1];
    assert.ok(expectedErr, "无法从证据文本解析误差数值：" + finding.detail);
    await expect(page.getByTestId("apollo-3d-pin-hud")).toContainText(`${expectedErr} m`);
    await page.waitForTimeout(850);
    await screenshot("apollo-workspace", page);
  });

  await step("缺感知障碍物场景 (Scene 08) 诚实展示与跨源切回 nuScenes", async () => {
    const switcher = page.locator(".cockpit-live").getByLabel("选择数据场景");
    await switcher.selectOption("scene08");
    await expect(page.getByTestId("apollo-three-stage")).toHaveAttribute("data-scene-id", "scene08");
    await page.waitForTimeout(400);

    await switcher.selectOption("scene-0103");
    const liveVid = page.getByTestId("cockpit-scene-video-live");
    await expect(liveVid).toHaveAttribute("src", /scene-0103\/sample\.mp4$/);
  });

  return { reportId: exportedReport.id, evidenceCount: exportedReport.evidence.length };
}

async function main() {
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || "chrome",
    headless: true,
    args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: capture ? 1.5 : 1,
      locale: "zh-CN",
    });
    page.setDefaultTimeout(20000);
    const health = await page.request.get(api + "/health");
    assert.equal((await health.json()).status, "ok", "后端健康检查未就绪。");
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push("console: " + msg.text());
    });
    page.on("pageerror", (e) => errors.push("page: " + e.message));
    page.on("response", (res) => {
      if (res.status() >= 400) errors.push(res.status() + " " + res.url());
    });

    await roadFlow(page);
    const result = await apolloFlow(page);
    assert.deepEqual(errors, []);

    if (capture) {
      const out = path.resolve(__dirname, "../docs/assets");
      await fs.mkdir(out, { recursive: true });
      for (const [name, png] of pictures) {
        await fs.writeFile(path.join(out, name + ".png"), png);
      }
    }
    console.log(
      JSON.stringify({
        checks: checks.length,
        browserErrors: errors.length,
        screenshots: pictures.size,
        ...result,
      }),
    );
  } finally {
    if (errors.length) console.error(errors.join("\n"));
    await browser.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

// Capture the running unified cockpit for registration materials and private-delivery verification.
const { chromium, expect } = require("../.local/frontend/node_modules/@playwright/test");
const fs = require("node:fs/promises");
const path = require("node:path");

const delivery = process.env.ADS_CAPTURE_DIR || path.join(__dirname, "../private-delivery");
const out = path.join(delivery, "screens");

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

async function main() {
  await fs.mkdir(out, { recursive: true });
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || "chrome",
    headless: true,
    args: ["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1.25,
      locale: "zh-CN",
    });
    page.setDefaultTimeout(25000);
    const exceptions = [];
    page.on("pageerror", (error) => exceptions.push(String(error)));

    const port = process.env.ADS_UI_URL || "http://127.0.0.1:5173";
    const btn = (name) => page.getByRole("button", { name, exact: true });

    // 1. Open Apollo Scene 03 directly in unified cockpit
    await page.goto(port + "/?cockpit=1&source=apollo&scene=scene03");
    await expect(page.getByTestId("apollo-three-stage")).toBeVisible();
    await btn("02 分析工作台").click();
    await expect(page.locator(".cockpit-experience")).toHaveAttribute("data-active-screen", "live");
    await page.waitForTimeout(700);

    const slider = page.locator(".cockpit-live").getByLabel("场景回放时间轴");
    await setRangeValue(slider, 14.98731);
    await page.waitForTimeout(450);
    await page.getByTestId("apollo-3d-actor-strip").getByRole("button", { name: "#428" }).click();
    await page.waitForTimeout(500);
    await btn("聚焦目标").click();
    await page.getByRole("button", { name: /固定当前预测版本|固定预测版本/ }).first().click();
    await page.waitForTimeout(450);

    // 01-apollo-replay.png & 02-prediction.png
    await page.screenshot({ path: path.join(out, "01-apollo-replay.png") });
    await page.locator(".cockpit-evidence-stack").screenshot({ path: path.join(out, "02-prediction.png") });

    // 04-source.png (Raw details & Topic counts modal)
    await page.getByRole("button", { name: /原始报文/ }).first().click();
    const rawDialog = page.getByRole("dialog", { name: "原始报文与场景数据详情" });
    await expect(rawDialog).toBeVisible();
    const topicDetails = rawDialog.locator("details").filter({ hasText: "全量 Topic 通道计数" });
    await topicDetails.locator("summary").click();
    await expect(topicDetails.getByRole("cell", { name: "/apollo/planning", exact: true })).toBeVisible();
    await rawDialog.screenshot({ path: path.join(out, "04-source.png") });
    await page.keyboard.press("Escape");
    await expect(rawDialog).toBeHidden();

    // Unpin & open 03 智能体诊断 -> 03-receipts.png (clean Chinese module chain + diagnosis console)
    await page.getByRole("button", { name: /已固定预测|取消固定/ }).first().click();
    await btn("03 智能体诊断").click();
    await expect(page.locator(".cockpit-experience")).toHaveAttribute("data-active-screen", "diagnosis");
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(out, "03-receipts.png") });

    // Run diagnosis -> 05-report.png & scene03-report.json
    await page.getByRole("tab", { name: "离线诊断" }).click();
    await page.getByTestId("start-diagnosis-btn").click();
    await expect(page.locator(".cockpit-experience")).toHaveAttribute(
      "data-active-screen",
      "report",
      { timeout: 35000 },
    );
    await page.waitForTimeout(600);
    const reportRegion = page.getByRole("region", { name: "诊断报告" });
    await page.screenshot({ path: path.join(out, "05-report.png") });

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      reportRegion.getByRole("link", { name: "导出 JSON" }).click(),
    ]);
    const dest = path.join(out, "..", "scene03-report.json");
    await download.saveAs(dest);
    const result = JSON.parse(await fs.readFile(dest, "utf8"));
    if (result.origin !== "live" || result.scene_id !== "scene03" || !result.evidence.length) {
      throw new Error("导出不是本次场景的有效证据报告。");
    }
    const finding = result.evidence.find((e) => e.source === "prediction_error");
    if (!finding) throw new Error("本次报告缺少可核对的预测误差证据");

    await reportRegion
      .locator(".report-evidence-index button")
      .filter({ hasText: "预测中心与后续观测偏离" })
      .first()
      .click();
    await btn("返回分析工作台").click();
    await expect(page.locator(".cockpit-experience")).toHaveAttribute("data-active-screen", "live");
    const seek = Number(await slider.inputValue());
    if (Math.abs(seek - finding.t_s) > 0.011) throw new Error("证据与回放游标不一致");

    // 2. Switch inside unified SceneEntryScreen to nuScenes -> 06-nuscenes.png
    await btn("01 场景管理").click();
    await page.getByRole("button", { name: /真实道路 \(10\)/ }).click();
    await page.getByRole("button", { name: /工区左转跟车/ }).click();
    const video = page.getByTestId("cockpit-scene-video-entry");
    await expect.poll(() => video.evaluate((v) => v.readyState), { timeout: 30000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => video.evaluate((v) => v.videoWidth)).toBeGreaterThan(0);
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(out, "06-nuscenes.png") });

    // 3. Model settings modal screenshot -> 07-model-settings.png
    await page.getByTestId("nav-model-config-btn").click();
    const settingsModal = page.getByRole("dialog", { name: "模型与系统设置" });
    await expect(settingsModal).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "07-model-settings.png") });
    await settingsModal.getByRole("button", { name: "关闭" }).click();

    if (exceptions.length) throw new Error(exceptions.join("\n"));
    console.log(
      JSON.stringify({
        report_id: result.id,
        target: result.window.target_id,
        seek,
        screenshots: 6,
        uncaught_errors: exceptions.length,
      }),
    );
  } finally {
    await browser.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

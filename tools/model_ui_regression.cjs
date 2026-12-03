// Exercise the model settings UI using a fresh local backend and a local protocol fixture.
// The running product supplies the UI. Only its model-config routes use the isolated backend.
const assert = require("node:assert/strict");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium, expect } = require("../.local/frontend/node_modules/@playwright/test");
const root = path.resolve(__dirname, "..");
const ui = process.env.ADS_UI_URL || "http://127.0.0.1:5173";
const listen = (server) => new Promise((resolve) =>
  server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

async function run() {
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, tools } = JSON.parse(body);
    requests.push({ model, purpose: tools ? "function_calling_test" : "connection_test" });
    const canCall = tools && model === "tool-capable";
    const message = canCall ? { role: "assistant", content: null,
      tool_calls: [{ id: "local-probe", type: "function", function: { name: "ping", arguments: "{}" } }] }
      : { role: "assistant", content: "OK" };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "local-probe", object: "chat.completion", created: 1, model,
      choices: [{ index: 0, message, finish_reason: canCall ? "tool_calls" : "stop" }] }));
  });
  const port = await listen(provider);
  const slot = http.createServer();
  const backendPort = await listen(slot);
  await close(slot);
  const api = "http://127.0.0.1:" + backendPort;
  const state = await fs.mkdtemp(path.join(root, ".local/model-ui-"));
  const proc = spawn(path.join(root, ".venv/bin/python"), ["-m", "uvicorn", "server.app:app",
    "--host", "127.0.0.1", "--port", String(backendPort)], {
    cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, ADS_STATE_DIR: state,
      ADS_ENABLE_MODEL: "0", ADS_CREDENTIAL_BACKEND: "file" }, stdio: "ignore",
  });
  let browser;
  try {
    await expect.poll(async () => fetch(api + "/health").then(r => r.ok).catch(() => false)).toBe(true);
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const page = await browser.newPage();
    const failures = [];
    page.on("pageerror", (err) => failures.push(err.message));
    await page.route("**/api/v1/model-config**", async (route) => {
      const requested = new URL(route.request().url());
      const response = await route.fetch({ url: api + requested.pathname + requested.search });
      await route.fulfill({ response });
    });
    await page.goto(ui + "/?cockpit=1");
    await page.getByTestId("nav-model-config-btn").click();
    const modal = page.getByRole("dialog", { name: "模型与系统设置" });
    async function addProfile(model) {
      await modal.getByRole("button", { name: "新增", exact: true }).click();
      await modal.getByLabel("服务提供商名称").fill("本机协议测试");
      await modal.getByLabel("Base URL").fill("http://127.0.0.1:" + port + "/v1");
      await modal.getByLabel("API Key", { exact: true }).fill("inert-ui-fixture");
      await modal.getByLabel("Model Name").fill(model);
      await modal.getByRole("button", { name: "保存配置", exact: true }).click();
      await expect(modal.getByRole("status")).toContainText("已添加");
    }
    async function probe(label, ok) {
      await modal.getByRole("button", { name: label, exact: true }).click();
      await expect(modal.locator(ok ? ".dg-banner--ok" : ".dg-banner--err")).toBeVisible();
      await expect(modal.getByRole("button", { name: label, exact: true })).toBeEnabled();
    }
    await addProfile("tool-capable");
    await probe("测试连接", true);
    await probe("测试工具调用", true);
    await addProfile("text-only");
    await probe("测试连接", true);
    await probe("测试工具调用", false);
    const first = modal.locator(".dg-profile-list li").filter({ hasText: "tool-capable" });
    await first.getByRole("button", { name: "切换使用" }).click();
    await expect(first).toContainText("当前使用");
    await modal.getByRole("tab", { name: "调用记录" }).click();
    await expect(modal.locator(".dg-kpi-strip")).toContainText("未返回");
    await expect(modal.locator("tbody tr")).toHaveCount(4);
    const stateReply = await fetch(api + "/api/v1/model-config").then((r) => r.json());
    assert.equal(stateReply.active_profile.model, "tool-capable");
    assert.equal(stateReply.usage.totals.prompt_tokens, null);
    assert.equal(stateReply.usage.totals.success_calls, 3);
    assert.equal(stateReply.usage.totals.failed_calls, 1);
    assert.equal(JSON.stringify(stateReply).includes("inert-ui-fixture"), false);
    assert.deepEqual(failures, []);
    console.log(JSON.stringify({ browser: await browser.version(), profiles: 2, active: "tool-capable",
      protocol: "localhost OpenAI-compatible fixture", calls: requests, successes: 3, failures: 1,
      missingUsageShown: true, pageErrors: 0 }, null, 2));
  } finally {
    if (browser) await browser.close();
    if (proc.exitCode == null) { const ended = once(proc, "exit"); proc.kill(); await ended; }
    await close(provider);
    // Fresh directory from mkdtemp, exclusively owned by this check.
    await fs.rm(state, { recursive: true });
  }
}
run().catch((err) => { console.error(err); process.exitCode = 1; });

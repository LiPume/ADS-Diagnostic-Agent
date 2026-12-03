import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Check,
  CheckCircle2,
  Cpu,
  FolderOpen,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Settings,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  request,
  type ModelConfigSnapshot,
  type ModelProfile,
  type ModelTestResult,
  type SystemSettings,
} from "./data";

type SettingsTab = "model" | "usage" | "system";

const PROVIDER_TEMPLATES = [
  { label: "DeepSeek", provider: "DeepSeek", base_url: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "OpenAI", provider: "OpenAI", base_url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "本地服务", provider: "Local OpenAI", base_url: "http://127.0.0.1:11434/v1", model: "" },
];

export function ModelStatusPill({
  snapshot,
  onClick,
}: {
  snapshot: ModelConfigSnapshot | null | undefined;
  onClick: () => void;
}) {
  const status = snapshot?.status ?? "unconfigured";
  const active = snapshot?.active_profile;
  const dotClass =
    status === "connected"
      ? "is-ok"
      : status === "failed"
        ? "is-err"
        : status === "configured"
          ? "is-ready"
          : "is-empty";
  const label = active
    ? `${active.model}`
    : "配置模型";

  return (
    <button
      type="button"
      className={`dg-model-pill dg-model-pill--${status}`}
      onClick={onClick}
      data-testid="nav-model-config-btn"
      title={active ? `当前模型：${active.provider} / ${active.model}（${snapshot?.status_label}）` : "点击配置 OpenAI 兼容大模型 API"}
    >
      <span className={`dg-status-dot ${dotClass}`} aria-hidden="true" />
      <Cpu size={15} aria-hidden="true" />
      <span className="dg-model-pill__text">{label}</span>
    </button>
  );
}

export function ModelSettingsModal({
  open,
  initialTab = "model",
  snapshot,
  onClose,
  onSnapshotUpdated,
}: {
  open: boolean;
  initialTab?: SettingsTab;
  snapshot: ModelConfigSnapshot | null | undefined;
  onClose: () => void;
  onSnapshotUpdated: (next: ModelConfigSnapshot) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [provider, setProvider] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [timeoutS, setTimeoutS] = useState("60");
  const [maxTokens, setMaxTokens] = useState("2048");

  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  // System settings form state
  const [sysDraft, setSysDraft] = useState<Record<string, string>>({});
  const [sysBusy, setSysBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setFeedback(null);
      const active = snapshot?.active_profile;
      if (active) {
        loadProfileIntoForm(active);
      } else {
        resetNewForm();
      }
      if (snapshot?.system_settings) {
        syncSysDraft(snapshot.system_settings);
      }
    }
  }, [initialTab, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  function syncSysDraft(s: SystemSettings) {
    setSysDraft({
      pred_error_threshold_m: String(s.pred_error_threshold_m),
      control_speed_diff_kmh: String(Number((s.control_speed_diff_mps * 3.6).toFixed(8))),
      max_agent_steps: String(s.max_agent_steps),
      default_ego_length_m: s.default_ego_length_m != null ? String(s.default_ego_length_m) : "",
      default_ego_width_m: s.default_ego_width_m != null ? String(s.default_ego_width_m) : "",
      default_ego_rear_axle_offset_m:
        s.default_ego_rear_axle_offset_m != null ? String(s.default_ego_rear_axle_offset_m) : "",
    });
  }

  function loadProfileIntoForm(p: ModelProfile) {
    setEditingId(p.id);
    setProvider(p.provider);
    setBaseUrl(p.base_url);
    setApiKey(""); // Never prefill raw key
    setModel(p.model);
    setTimeoutS(String(p.timeout_s));
    setMaxTokens(String(p.max_tokens));
  }

  function resetNewForm() {
    setEditingId(null);
    setProvider("");
    setBaseUrl("");
    setApiKey("");
    setModel("");
    setTimeoutS("60");
    setMaxTokens("2048");
    setFeedback(null);
  }

  if (!open) return null;

  const profiles = snapshot?.profiles ?? [];
  const editingProfile = editingId ? profiles.find((p) => p.id === editingId) ?? null : null;
  const usage = snapshot?.usage;

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        provider: provider.trim(),
        base_url: baseUrl.trim(),
        model: model.trim(),
        timeout_s: Number(timeoutS) || 60,
        max_tokens: Number(maxTokens) || 2048,
        set_active: true,
      };
      if (apiKey.trim()) payload.api_key = apiKey.trim();

      if (editingId) {
        const res = await request<{ profile: ModelProfile; snapshot: ModelConfigSnapshot }>(
          `model-config/profiles/${encodeURIComponent(editingId)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        onSnapshotUpdated(res.snapshot);
        loadProfileIntoForm(res.profile);
        setFeedback({ tone: "ok", text: `已保存配置「${res.profile.provider} · ${res.profile.model}」` });
      } else {
        const res = await request<{ profile: ModelProfile; snapshot: ModelConfigSnapshot }>(
          "model-config/profiles",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        onSnapshotUpdated(res.snapshot);
        loadProfileIntoForm(res.profile);
        setFeedback({ tone: "ok", text: `已添加并启用「${res.profile.provider} · ${res.profile.model}」` });
      }
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleTestConnection(targetProfileId?: string, capability: "connection" | "function_calling" = "connection") {
    setTesting(true);
    setFeedback(null);
    try {
      const body: Record<string, unknown> = targetProfileId
        ? { profile_id: targetProfileId }
        : {
            profile_id: editingId ?? undefined,
            provider: provider.trim() || undefined,
            base_url: baseUrl.trim() || undefined,
            api_key: apiKey.trim() || undefined,
            model: model.trim() || undefined,
            timeout_s: Math.min(60, Number(timeoutS) || 20),
          };
      body.capability = capability;
      const res = await request<ModelTestResult>("model-config/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      onSnapshotUpdated(res.snapshot);
      if (res.ok) {
        const tok =
          res.prompt_tokens != null || res.completion_tokens != null
            ? ` · Token ${res.prompt_tokens ?? "—"}/${res.completion_tokens ?? "—"}`
            : "";
        setFeedback({ tone: "ok", text: `${res.message}${tok}` });
      } else {
        setFeedback({ tone: "err", text: res.message });
      }
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  }

  async function handleActivate(id: string) {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await request<{ profile: ModelProfile; snapshot: ModelConfigSnapshot }>(
        `model-config/profiles/${encodeURIComponent(id)}/activate`,
        { method: "POST" },
      );
      onSnapshotUpdated(res.snapshot);
      loadProfileIntoForm(res.profile);
      setFeedback({ tone: "ok", text: `已切换至「${res.profile.provider} · ${res.profile.model}」` });
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(id: string) {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await request<{ snapshot: ModelConfigSnapshot }>(
        `model-config/profiles/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      onSnapshotUpdated(res.snapshot);
      if (editingId === id) {
        if (res.snapshot.active_profile) loadProfileIntoForm(res.snapshot.active_profile);
        else resetNewForm();
      }
      setFeedback({ tone: "info", text: "已删除该模型配置并清除对应密钥。" });
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSystemSettings(e: React.FormEvent) {
    e.preventDefault();
    setSysBusy(true);
    setFeedback(null);
    try {
      const body: Record<string, unknown> = {
        pred_error_threshold_m: Number(sysDraft.pred_error_threshold_m),
        control_speed_diff_mps: Number(sysDraft.control_speed_diff_kmh) / 3.6,
        max_agent_steps: Number(sysDraft.max_agent_steps),
        default_ego_length_m: sysDraft.default_ego_length_m.trim()
          ? Number(sysDraft.default_ego_length_m)
          : null,
        default_ego_width_m: sysDraft.default_ego_width_m.trim()
          ? Number(sysDraft.default_ego_width_m)
          : null,
        default_ego_rear_axle_offset_m: sysDraft.default_ego_rear_axle_offset_m.trim()
          ? Number(sysDraft.default_ego_rear_axle_offset_m)
          : null,
      };
      await request("system-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const fresh = await request<ModelConfigSnapshot>("model-config");
      onSnapshotUpdated(fresh);
      setFeedback({ tone: "ok", text: "诊断参数与车辆尺寸设置已保存。" });
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSysBusy(false);
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="dg-settings-dialog"
      aria-label="模型与系统设置"
      onClose={onClose}
    >
      <header className="dg-settings-dialog__head">
        <div>
          <h2>模型与系统设置</h2>
          <p className="dg-settings-dialog__sub">
            <ShieldCheck size={14} aria-hidden="true" />
            {snapshot?.credential_backend === "macos_keychain"
              ? "密钥存储于本机 macOS 钥匙串，仅本机后端发起调用"
              : "密钥存储于本机受保护凭据文件（0600），由本机后端向配置的服务认证"}
          </p>
        </div>
        <button type="button" className="dg-icon-close" onClick={() => dialogRef.current?.close()}>
          <X size={18} aria-hidden="true" />
          关闭
        </button>
      </header>

      <div className="dg-settings-tabs" role="tablist" aria-label="设置分类">
        {(
          [
            ["model", "模型 API 配置", KeyRound],
            ["usage", "调用记录", Activity],
            ["system", "诊断与系统设置", Settings],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "is-active" : ""}
            onClick={() => {
              setTab(id);
              setFeedback(null);
            }}
          >
            <Icon size={15} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>

      <div className="dg-settings-dialog__body">
        <div className="dg-feedback-slot">
        {feedback && (
          <div className={`dg-banner dg-banner--${feedback.tone}`} role="status">
            {feedback.tone === "ok" ? (
              <CheckCircle2 size={16} aria-hidden="true" />
            ) : feedback.tone === "err" ? (
              <XCircle size={16} aria-hidden="true" />
            ) : (
              <RefreshCw size={16} aria-hidden="true" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        </div>

        {tab === "model" && (
          <div className="dg-model-grid">
            <aside className="dg-profile-list">
              <div className="dg-profile-list__head">
                <h3>已保存模型（{profiles.length}）</h3>
                <button type="button" className="dg-btn-ghost" onClick={resetNewForm}>
                  <Plus size={14} aria-hidden="true" />
                  新增
                </button>
              </div>
              {profiles.length === 0 ? (
                <div className="dg-empty-box">
                  尚未配置模型。请在右侧填写您的 OpenAI 兼容 API 信息并保存。
                </div>
              ) : (
                <ul>
                  {profiles.map((p) => (
                    <li
                      key={p.id}
                      className={`dg-profile-card ${p.is_active ? "is-active" : ""} ${editingId === p.id ? "is-editing" : ""}`}
                    >
                      <button
                        type="button"
                        className="dg-profile-card__select"
                        onClick={() => loadProfileIntoForm(p)}
                      >
                        <div className="dg-profile-card__top">
                          <strong>{p.provider}</strong>
                          <span
                            className={`dg-tag dg-tag--${p.last_test_status === "connected" ? "ok" : p.last_test_status === "failed" ? "err" : "muted"}`}
                          >
                            {p.last_test_status === "connected"
                              ? "连接成功"
                              : p.last_test_status === "failed"
                                ? "连接失败"
                                : "已配置"}
                          </span>
                        </div>
                        <span className="dg-profile-card__model">{p.model}</span>
                        <span className="dg-profile-card__hint">Key：{p.key_hint}</span>
                      </button>
                      <div className="dg-profile-card__actions">
                        {p.is_active ? (
                          <span className="dg-active-badge">
                            <Check size={13} aria-hidden="true" />
                            当前使用
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="dg-btn-link"
                            disabled={busy}
                            onClick={() => void handleActivate(p.id)}
                          >
                            切换使用
                          </button>
                        )}
                        <button
                          type="button"
                          className="dg-btn-link"
                          disabled={testing}
                          onClick={() => void handleTestConnection(p.id)}
                        >
                          测试
                        </button>
                        <button
                          type="button"
                          className="dg-btn-link dg-btn-link--danger"
                          disabled={busy}
                          aria-label={`删除 ${p.provider}`}
                          onClick={() => void handleDelete(p.id)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </aside>

            <form className="dg-profile-form" onSubmit={handleSaveProfile}>
              <div className="dg-profile-form__head">
                <h3>{editingId ? "编辑模型配置" : "添加 OpenAI 兼容模型"}</h3>
                <div className="dg-quick-templates" aria-label="快捷地址模板">
                  {PROVIDER_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.label}
                      type="button"
                      onClick={() => {
                        setProvider(tpl.provider);
                        setBaseUrl(tpl.base_url);
                        if (tpl.model) setModel(tpl.model);
                      }}
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="dg-field">
                <span>服务提供商名称</span>
                <input
                  type="text"
                  required
                  placeholder="例如 DeepSeek、OpenAI 或自建服务"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                />
              </label>

              <label className="dg-field">
                <span>Base URL</span>
                <input
                  type="url"
                  required
                  placeholder="https://api.deepseek.com/v1"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </label>

              <label className="dg-field">
                <span>API Key</span>
                <div className="dg-key-input">
                  <input
                    type="password"
                    required={!editingId}
                    autoComplete="off"
                    placeholder={
                      editingProfile
                        ? `已保存（${editingProfile.key_hint}），留空保持不变`
                        : "输入您的 API Key"
                    }
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />

                </div>
              </label>

              <label className="dg-field">
                <span>Model Name</span>
                <input
                  type="text"
                  required
                  placeholder="例如 deepseek-chat、gpt-4o、qwen-max"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </label>

              <details className="dg-advanced-box">
                <summary>高级设置（超时与输出上限）</summary>
                <div className="dg-field-row">
                  <label className="dg-field">
                    <span>请求超时时间（秒）</span>
                    <input
                      type="number"
                      min={5}
                      max={300}
                      value={timeoutS}
                      onChange={(e) => setTimeoutS(e.target.value)}
                    />
                  </label>
                  <label className="dg-field">
                    <span>最大输出 Token</span>
                    <input
                      type="number"
                      min={128}
                      max={16384}
                      value={maxTokens}
                      onChange={(e) => setMaxTokens(e.target.value)}
                    />
                  </label>
                </div>
              </details>

              <p className="dg-scene-asset-box__hint">智能体诊断会向此服务发送所选时间窗的日志观测、证据和工具结果。</p>
              <div className="dg-form-actions">
                <button type="submit" className="dg-btn-primary" disabled={busy || testing}>
                  {busy ? <Loader2 size={15} className="spin" /> : null}
                  {editingId ? "保存修改" : "保存配置"}
                </button>
                <button
                  type="button"
                  className="dg-btn-secondary"
                  disabled={busy || testing}
                  onClick={() => void handleTestConnection()}
                >
                  {testing ? <Loader2 size={15} className="spin" /> : null}
                  测试连接
                </button>
                <button type="button" className="dg-btn-secondary" disabled={busy || testing}
                  onClick={() => void handleTestConnection(undefined, "function_calling")}>
                  测试工具调用
                </button>
              </div>
            </form>
          </div>
        )}

        {tab === "usage" && (
          <div className="dg-usage-pane">
            <div className="dg-kpi-strip">
              <div className="dg-kpi-card">
                <span>总调用次数</span>
                <strong>{usage?.totals.total_calls ?? 0}</strong>
              </div>
              <div className="dg-kpi-card">
                <span>成功 / 失败</span>
                <strong>
                  {usage?.totals.success_calls ?? 0} / {usage?.totals.failed_calls ?? 0}
                </strong>
              </div>
              <div className="dg-kpi-card">
                <span>累计输入 Token</span>
                <strong>{usage?.totals.prompt_tokens?.toLocaleString() ?? "未返回"}</strong>
              </div>
              <div className="dg-kpi-card">
                <span>累计输出 Token</span>
                <strong>{usage?.totals.completion_tokens?.toLocaleString() ?? "未返回"}</strong>
              </div>
            </div>

            <div className="dg-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>调用时间</th>
                    <th>模型</th>
                    <th>用途</th>
                    <th>输入 Token</th>
                    <th>输出 Token</th>
                    <th>耗时</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {!usage?.records.length ? (
                    <tr>
                      <td colSpan={7} className="dg-table-empty">
                        暂无模型调用记录。完成连接测试或智能体诊断后自动记录真实用量。
                      </td>
                    </tr>
                  ) : (
                    usage.records.map((r) => (
                      <tr key={r.id}>
                        <td>{new Date(r.created_at).toLocaleString()}</td>
                        <td>{r.model}</td>
                        <td>{r.purpose === "connection_test" ? "连接测试" : r.purpose === "function_calling_test" ? "工具调用测试" : "智能体诊断"}</td>
                        <td>{r.prompt_tokens != null ? r.prompt_tokens.toLocaleString() : "—"}</td>
                        <td>{r.completion_tokens != null ? r.completion_tokens.toLocaleString() : "—"}</td>
                        <td>{r.latency_ms} ms</td>
                        <td>
                          <span className={`dg-tag dg-tag--${r.status === "success" ? "ok" : "err"}`}>
                            {r.status === "success" ? "成功" : "失败"}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === "system" && (
          <form className="dg-system-pane" onSubmit={handleSaveSystemSettings}>
            <section className="dg-system-group">
              <h3>诊断参数阈值</h3>
              <div className="dg-field-row dg-field-row--3">
                <label className="dg-field">
                  <span>预测偏差阈值（m）</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0.5}
                    max={50}
                    value={sysDraft.pred_error_threshold_m ?? "3"}
                    onChange={(e) => setSysDraft((d) => ({ ...d, pred_error_threshold_m: e.target.value }))}
                  />
                </label>
                <label className="dg-field">
                  <span>控制速度差阈值（km/h）</span>
                  <input
                    type="number"
                    step="any"
                    min={0.72}
                    max={72}
                    value={sysDraft.control_speed_diff_kmh ?? "3.6"}
                    onChange={(e) => setSysDraft((d) => ({ ...d, control_speed_diff_kmh: e.target.value }))}
                  />
                </label>
                <label className="dg-field">
                  <span>智能体最大推理步数</span>
                  <input
                    type="number"
                    min={2}
                    max={12}
                    value={sysDraft.max_agent_steps ?? "6"}
                    onChange={(e) => setSysDraft((d) => ({ ...d, max_agent_steps: e.target.value }))}
                  />
                </label>
              </div>
            </section>

            <section className="dg-system-group">
              <h3>外部导入日志默认自车外形（可选，用于计算两车车距）</h3>
              <div className="dg-field-row dg-field-row--3">
                <label className="dg-field">
                  <span>车长（m）</span>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="如 4.70（留空不估算）"
                    value={sysDraft.default_ego_length_m ?? ""}
                    onChange={(e) => setSysDraft((d) => ({ ...d, default_ego_length_m: e.target.value }))}
                  />
                </label>
                <label className="dg-field">
                  <span>车宽（m）</span>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="如 2.06"
                    value={sysDraft.default_ego_width_m ?? ""}
                    onChange={(e) => setSysDraft((d) => ({ ...d, default_ego_width_m: e.target.value }))}
                  />
                </label>
                <label className="dg-field">
                  <span>后轴至中心偏置（m）</span>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="如 1.35"
                    value={sysDraft.default_ego_rear_axle_offset_m ?? ""}
                    onChange={(e) => setSysDraft((d) => ({ ...d, default_ego_rear_axle_offset_m: e.target.value }))}
                  />
                </label>
              </div>
            </section>

            <section className="dg-system-group">
              <h3>
                <FolderOpen size={15} aria-hidden="true" />
                本机数据存储路径与版本（{snapshot?.software_version ?? "V1.0"}）
              </h3>
              <dl className="dg-paths-list">
                {Object.entries(snapshot?.data_paths ?? {}).map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>
                      <code>{v}</code>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>

            <div className="dg-form-actions">
              <button type="submit" className="dg-btn-primary" disabled={sysBusy}>
                保存系统设置
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>,
    document.body,
  );
}

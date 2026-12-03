import { useCallback, useEffect, useState } from "react";
import type { RefObject } from "react";

export const API = (
  import.meta.env.VITE_API_URL ??
  import.meta.env.VITE_API_BASE_URL ??
  "http://127.0.0.1:8080"
).replace(/\/$/, "");
export const API_BASE = API;
export const WS_BASE = `${API.replace(/^http/i, "ws")}/ws`;
export const url = (path: string) => `${API}/api/v1/${path.replace(/^\//, "")}`;
export const scenePath = (id: string) => "scenes/" + encodeURIComponent(id);

export type N = number | null;
export type SceneCategory = "real_road" | "sim_fault" | "user_import";
export type SceneFilter = "all" | SceneCategory;

export type VisualizationCapabilities = {
  hasVideo: boolean;
  hasLidar: boolean;
  has3DReconstruction: boolean;
  hasHdMap: boolean;
  hasAdsModules: boolean;
  hasFrameWsDiagnosis: boolean;
};

export type ModelProfile = {
  id: string;
  provider: string;
  base_url: string;
  model: string;
  timeout_s: number;
  max_tokens: number;
  key_hint: string;
  has_api_key: boolean;
  key_backend: "macos_keychain" | "protected_local_file" | string;
  is_active: boolean;
  last_test_status: "untested" | "connected" | "failed" | string;
  last_test_message: string | null;
  last_tested_at: string | null;
  created_at: string;
  updated_at: string;
};

export type UsageRecord = {
  id: number;
  created_at: string;
  profile_id: string | null;
  provider: string;
  model: string;
  purpose: string;
  scene_id: string | null;
  call_count: number;
  prompt_tokens: N;
  completion_tokens: N;
  total_tokens: N;
  latency_ms: number;
  status: "success" | "failed" | string;
  error_code: string | null;
  error_message: string | null;
};

export type UsageSummary = {
  totals: {
    total_calls: number;
    success_calls: number;
    failed_calls: number;
    prompt_tokens: N;
    completion_tokens: N;
    total_tokens: N;
  };
  records: UsageRecord[];
};

export type SystemSettings = {
  pred_error_threshold_m: number;
  control_speed_diff_mps: number;
  moving_speed_mps: number;
  static_displacement_m: number;
  low_speed_gate_mps: number;
  max_agent_steps: number;
  default_ego_length_m: N;
  default_ego_width_m: N;
  default_ego_rear_axle_offset_m: N;
};

export type ModelConfigSnapshot = {
  status: "unconfigured" | "configured" | "connected" | "failed";
  status_label: string;
  model_enabled: boolean;
  active_profile: ModelProfile | null;
  profiles: ModelProfile[];
  credential_backend: string;
  usage: UsageSummary;
  system_settings: SystemSettings;
  data_paths: Record<string, string>;
  software_version: string;
};

export type ModelTestResult = {
  ok: boolean;
  status: "connected" | "failed";
  provider: string;
  model: string;
  latency_ms: number;
  prompt_tokens?: N;
  completion_tokens?: N;
  total_tokens?: N;
  reply_preview?: string;
  error_code?: string;
  message: string;
  snapshot: ModelConfigSnapshot;
};

export type Point = {
  x: N;
  y: N;
  dt?: N;
  v?: N;
  a?: N;
  heading?: N;
  stamp?: number;
  t_s?: number;
};

export type Ego = Point & {
  heading: N;
  speed_mps: N;
  accel_mps2: N;
  record_ns?: string;
  t_s?: number;
};

export type Actor = Point & {
  id: number;
  heading: N;
  speed_mps: N;
  length: N;
  width: N;
  type?: string | null;
  polygon?: [number, number][];
};

export type ForecastErrorItem = {
  mode: number;
  probability: N;
  error_m: number;
  forecast_xy: [number, number];
  observed_xy: [number, number];
  observation_ns?: [string, string];
};

export type ObservedSample = {
  x: number;
  y: number;
  dt: number;
  stamp: number;
  t_s: number;
};

export type Forecast = Partial<Actor> & {
  id: number;
  is_static: boolean | null;
  speed_mps: N;
  origin_s: N;
  priority?: string | null;
  pred_seq?: N;
  pred_t_s?: N;
  pred_record_ns?: string;
  modes: { probability: N; points: Point[] }[];
  observed_track?: Point[];
  observed_samples?: ObservedSample[];
  errors_1s?: ForecastErrorItem[];
  errors_3s?: ForecastErrorItem[];
};

export type PinnedPrediction = {
  targetId: number;
  seq: N;
  issuedTimeS: number;
  originStampS: N;
  isStatic: boolean | null;
  speedMps: N;
  modes: { probability: N; points: Point[] }[];
  observedSamples: ObservedSample[];
  downstream?: DownstreamChain | null;
};

export type DownstreamControlItem = {
  seq: N;
  t_s: number;
  record_ns: string;
  speed_ref: N;
  accel_ref: N;
  throttle: N;
  brake: N;
  status?: string | null;
};

export type DownstreamPlanningConsumer = {
  seq: N;
  t_s: number;
  record_ns: string;
  status?: string | null;
  decisions: {
    id: number | string | null;
    action: string;
    type?: string | null;
    reason?: string | null;
    object_name?: string;
  }[];
  point_count: number;
  control_count: number;
  controls: DownstreamControlItem[];
};

export type DownstreamChain = {
  prediction_seq: N;
  prediction_t_s: number;
  directly_consumed: boolean;
  ambiguous?: boolean;
  planning_consumers: DownstreamPlanningConsumer[];
  nearest_consumed?: {
    prediction_seq: N;
    prediction_t_s: number;
    planning_consumers: DownstreamPlanningConsumer[];
  } | null;
};

export type TargetClearanceGeometry = {
  computable: boolean;
  reason?: string | null;
  target_corners?: [number, number][];
  actual_m?: N;
  actual_line?: [[number, number], [number, number]] | null;
  planned_m?: N;
  planned_line?: [[number, number], [number, number]] | null;
  predicted_m?: N;
  method?: string;
};

export type ClearanceGeometry = {
  computable: boolean;
  reason?: string | null;
  ego_corners: [number, number][] | null;
  planned_ego_corners: [number, number][] | null;
  targets: Record<string, TargetClearanceGeometry>;
};

export type Event = {
  t_s: number;
  module: string;
  title: string;
  detail: string;
  source: string;
  target_id?: N;
  seq?: N;
  record_ns?: string;
};

export type MessageRef = {
  topic: string;
  seq: N;
  record_ns: string;
  t_s: number;
  header_s: N;
};

export type ConsumedPlanning = {
  seq: N;
  t_s: number;
  header_s: N;
  record_ns: string;
  status?: string | null;
  status_message?: string | null;
  points: Point[];
  decisions: {
    id: number | string | null;
    action: string;
    type?: string | null;
    reason?: string | null;
    object_name?: string;
  }[];
};

export type ConsumedPrediction = {
  seq: N;
  t_s: number;
  header_s: N;
  record_ns: string;
  items: Forecast[];
};

export type ReceiptLink = {
  from: string;
  to: string;
  status: string;
  seq: N;
  t_s: N;
  consumer_seq?: N;
  consumer_t_s?: N;
  record_ns?: string;
  consumer_record_ns?: string;
};

export type Frame = {
  adjacent_frames?: { topic: string; prev_s: N; next_s: N };
  t_s: number;
  ego: Ego | null;
  trail: Point[];
  objects: Actor[];
  predictions: Forecast[];
  planning: {
    seq: N;
    t_s?: number;
    status?: string | null;
    status_message?: string | null;
    replan_reason?: string | null;
    is_estop?: boolean | null;
    estop_reason?: string | null;
    main_stop_reason?: string | null;
    points: Point[];
    decisions: {
      id: number | string | null;
      action: string;
      type?: string | null;
      reason?: string | null;
      object_name?: string;
    }[];
  } | null;
  control: {
    seq: N;
    t_s?: number;
    status?: string | null;
    status_message?: string | null;
    speed_ref: N;
    accel_ref: N;
    speed_actual: N;
    accel_actual: N;
    speed_error?: N;
    lateral_error?: N;
    throttle: N;
    brake: N;
    steering: N;
    accel_cmd: N;
    reference_x: N;
    reference_y: N;
  } | null;
  chassis: {
    speed_mps: N;
    throttle: N;
    brake: N;
    steering: N;
  } | null;
  messages: Record<string, MessageRef | null>;
  receipts: ReceiptLink[];
  consumed_planning: ConsumedPlanning | null;
  consumed_prediction: ConsumedPrediction | null;
  downstream?: DownstreamChain | null;
  clearance_geometry?: ClearanceGeometry | null;
  events: Event[];
};

export type MapLane = {
  id: string;
  turn: string;
  center: [number, number][][];
  left: [number, number][][];
  left_type: string;
  right: [number, number][][];
  right_type: string;
};

export type MapPolygonFeature = {
  id: string;
  points: [number, number][];
};

export type MapStopFeature = {
  id: string;
  kind: "signal" | "stop_sign" | "yield" | string;
  stop_lines: [number, number][][];
  locations: [number, number, number][];
};

export type ApolloMapData = {
  available: boolean;
  name: string | null;
  label: string;
  reason?: string;
  lanes: MapLane[];
  roads: { id: string; edges: [number, number][][]; edge_types: (string | null)[] }[];
  junctions: MapPolygonFeature[];
  crosswalks: MapPolygonFeature[];
  signals: MapStopFeature[];
  stop_signs: MapStopFeature[];
  yields: MapStopFeature[];
};

export type EgoMotionPoint = {
  t_s: number;
  x: number;
  y: number;
  heading: number;
  speed_mps: N;
  accel_mps2: N;
  throttle: N;
  brake: N;
  steering: N;
};

export type ObstacleMotionTrack = {
  id: number;
  type: string;
  length: N;
  width: N;
  track: {
    t_s: number;
    x: number;
    y: number;
    heading: number;
    speed_mps: N;
  }[];
};

export type ApolloEnvironment = {
  scene_id: string;
  profile: {
    display_name: string;
    description: string;
    category: SceneCategory;
    map_name: string | null;
    map_label: string;
    has_map: boolean;
    target_count: number;
    preview_t_s: number;
  };
  bounds: { min_x: number; max_x: number; min_y: number; max_y: number };
  map: ApolloMapData;
  motion: {
    ego: EgoMotionPoint[];
    obstacles: Record<string, ObstacleMotionTrack>;
  };
};

export type Sample = {
  t_s: number;
  target_speed_mps: N;
  is_static: boolean | null;
  prediction_error_m: N;
  prediction_error_3s_m: N;
  predicted_clearance_m: N;
  plan_speed_mps: N;
  plan_accel_mps2?: N;
  control_speed_ref: N;
  actual_speed_mps: N;
  control_accel_ref: N;
  throttle: N;
  brake: N;
  clearance_m: N;
  plan_clearance_m: N;
  geometry?: string | null;
  decisions: string[];
  receipt_status?: string;
};

export type Analysis = {
  start_s: number;
  end_s: number;
  target_id: N;
  samples: Sample[];
  events: Event[];
  method?: string;
  limitations?: string[];
};

export type Scene = {
  id: string;
  name: string;
  display_name?: string;
  description?: string;
  source: "apollo" | "nuscenes";
  category?: SceneCategory;
  ready?: boolean;
  duration_s?: N;
  first_ego_s?: N;
  preview_t_s?: N;
  map_name?: string | null;
  map_label?: string;
  has_map?: boolean;
  target_count?: number;
  integrity?: "complete" | "partial";
  filename?: string;
  size_bytes?: number;
  record_sha256?: string;
  record_revision?: string;
  completeness?: string;
  missing_topics?: string[];
  targets?: number[];
  topics?: Record<string, number>;
  capabilities?: Record<string, boolean>;
  ego_geometry?: { length: number; width: number; rear_axle_offset: number; source: string } | null;
  diagnosis_count?: number;
  latest_report_mode?: string | null;
  latest_report_at?: string | null;
  stl?: {
    name: string;
    kind?: string;
    status?: string;
    violated?: boolean | null;
    robustness?: N;
    t_s?: N;
  }[];
  events?: Event[];
  historical?: HistoricalHintRun | null;
};

export type Evidence = Event & { id: string; skill?: string };

export type StlRuleResult = {
  coverage?: { total_frames: number; decidable_frames: number; window_covered: boolean };
  name: string;
  title: string;
  formula: string;
  kind: string;
  status: string;
  verdict?: "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";
  applicable: boolean;
  reason?: string | null;
  violated: boolean | null;
  robustness: N;
  first_violation_t_s: N;
  first_violation_ns?: string | null;
};

export function stlVerdict(rule: Pick<StlRuleResult, "verdict" | "applicable" | "violated">) {
  if (rule.verdict) return rule.verdict;
  if (rule.applicable === false) return "NOT_APPLICABLE";
  if (rule.violated === true) return "FAIL";
  if (rule.violated === false) return "PASS";
  return "UNKNOWN";
}

export function stlReportStatus(rule: Pick<StlRuleResult, "verdict" | "applicable" | "violated" | "coverage">) {
  const verdict = stlVerdict(rule);
  return verdict === "UNKNOWN" && (rule.coverage?.decidable_frames ?? 0) > 0 ? "PARTIAL" : verdict;
}

export function stlReportDetail(rule: StlRuleResult, lateFirstPose?: number) {
  const coverage = rule.coverage;
  if (stlVerdict(rule) !== "UNKNOWN") return rule.reason ?? "按规约完成检查";
  if (!coverage) return rule.reason ?? "缺少可判定的记录。";
  // Archived reports have counts but only a generic sentence for UNKNOWN.
  const detail = rule.reason && rule.reason !== "观测、消息新鲜度或时间窗口覆盖不足。"
    ? rule.reason
    : !coverage.window_covered
      ? lateFirstPose != null ? `首条自车定位在 ${lateFirstPose.toFixed(2)} 秒，此前时段无法核验。` : "定位未覆盖整个所选时段。"
      : "";
  const unit = rule.name === "RED_LIGHT_COMPLIANCE" ? "段" : "帧";
  const checked = coverage.decidable_frames > 0
    ? `可判 ${coverage.decidable_frames}/${coverage.total_frames} ${unit}，未见违规。`
    : `可判 0/${coverage.total_frames} ${unit}。`;
  return checked + detail;
}

export type StlMonitorResult = {
  engine: string;
  applicable: boolean;
  reason?: string | null;
  frame_count?: number;
  map_available?: boolean;
  has_traffic_lights?: boolean;
  has_ego_geometry?: boolean;
  geometry_note?: string | null;
  rules: StlRuleResult[];
  violations: StlRuleResult[];
  violation_interval?: {
    specification: string;
    title: string;
    first_violation_t_s: number;
    start_s: number;
    end_s: number;
    robustness: number;
    source: string;
  } | null;
};

export type HintSkillResult = {
  skill: string;
  title: string;
  applicable: boolean;
  status: "passed" | "anomalous" | "not_applicable" | string;
  summary: string;
  gates_triggered: string[];
  responsibility_hint: string | null;
  metrics: Record<string, unknown>;
  findings: Event[];
  failure_reason?: string | null;
};

export type AgentToolCall = {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  status: string;
  duration_ms: number;
  summary: string;
};

export type JobStep = {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "failed" | string;
  detail: string;
  duration_ms: N;
};

export type AgentDiagnosisResult = {
  status: string;
  provider: string;
  model: string;
  profile_id?: string;
  root_cause_module: string | null;
  confidence: N;
  conclusion: string;
  rationale?: string;
  causal_chain: {
    stage: string;
    module: string;
    observation: string;
    evidence_ids: string[];
  }[];
  evidence_ids: string[];
  recommendations?: string[];
  limitations: string[];
  tool_calls: AgentToolCall[];
  llm_calls: {
    step: number;
    response_id?: string | null;
    prompt_tokens?: N;
    completion_tokens?: N;
    latency_ms: number;
  }[];
  usage: {
    calls: number;
    prompt_tokens: N;
    completion_tokens: N;
    total_tokens: N;
    total_latency_ms?: number;
  };
};

export type ModelReviewPayload = {
  status: string;
  model?: string;
  provider?: string;
  module?: string | null;
  evidence_ids?: string[];
  rationale?: string;
  reason?: string;
  error_type?: string;
  confidence?: number;
};

export type Report = {
  id: string;
  scene_id: string;
  schema_version?: string;
  created_at: string;
  origin: string;
  mode: string;
  engine?: string;
  conclusion: string;
  conclusion_status?: string;
  window: { start_s: number; end_s: number; target_id: N };
  scene: Scene;
  candidates: { module: string; evidence_ids: string[]; role?: string; score?: N }[];
  evidence: Evidence[];
  recommendations: string[];
  limitations: string[];
  stl_monitor?: StlMonitorResult;
  hint_skills?: HintSkillResult[];
  gates_triggered?: string[];
  agent_diagnosis?: AgentDiagnosisResult | null;
  execution_steps?: JobStep[];
  trajectory_control?: {
    sample_count: number;
    target_id: N;
    method?: string;
    metrics: Record<string, { min: number; max: number; sample_count: number }>;
  };
  model_review?: ModelReviewPayload;
};

export type HistoricalHintRun = {
  module?: string;
  summary?: string;
  status?: string;
  verification_status?: string;
  chain_id?: string;
  source: string;
  sha256?: string;
  origin: string;
};

export type History = {
  history_warning?: string | null;
  reports: Pick<Report, "id" | "created_at" | "mode" | "conclusion">[];
  historical: HistoricalHintRun[];
};

export type Job<T> = {
  jobId: string;
  stage: string;
  percent: number;
  phaseLabel?: string;
  mode?: string;
  steps?: JobStep[];
  toolCalls?: AgentToolCall[];
  error?: string | null;
  report?: T | null;
};

export function useJob<T>() {
  const [job, setJob] = useState<Job<T> | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [retry, setRetry] = useState(0);
  const [controller] = useState(() => ({
    active: null as AbortController | null,
  }));
  const terminal =
    !!job && ["complete", "failed", "cancelled"].includes(job.stage);
  useEffect(() => () => controller.active?.abort(), [controller]);
  useEffect(() => {
    if (!job || terminal) return;
    const pollController = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await request<Job<T>>(
          "jobs/" + encodeURIComponent(job.jobId),
          { signal: pollController.signal },
        );
        if (pollController.signal.aborted) return;
        setJob(next);
        if (!["complete", "failed", "cancelled"].includes(next.stage))
          timer = window.setTimeout(poll, 320);
      } catch (e) {
        if (!pollController.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      }
    };
    timer = window.setTimeout(poll, 220);
    return () => {
      pollController.abort();
      window.clearTimeout(timer);
    };
  }, [job?.jobId, retry, terminal]);

  const start = useCallback(
    async (path: string, init: RequestInit) => {
      controller.active?.abort();
      const abort = new AbortController();
      controller.active = abort;
      setSending(true);
      setError("");
      setJob(null);
      try {
        const next = await request<Job<T>>(path, {
          ...init,
          signal: abort.signal,
        });
        if (!abort.signal.aborted) {
          setJob(next);
          setRetry((r) => r + 1);
        }
        return next;
      } catch (e) {
        if (!abort.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
        return null;
      } finally {
        if (controller.active === abort) {
          controller.active = null;
          setSending(false);
        }
      }
    },
    [controller],
  );

  const cancel = useCallback(async () => {
    controller.active?.abort();
    if (!job) return;
    try {
      const cancelled = await request<Job<T>>("jobs/" + encodeURIComponent(job.jobId), { method: "DELETE" });
      setJob((current) => current?.jobId === job.jobId ? cancelled : current);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [controller, job]);

  const reset = useCallback(() => {
    controller.active?.abort();
    setJob(null);
    setError("");
    setSending(false);
  }, [controller]);

  return {
    job,
    error,
    sending,
    active: sending || (!!job && !terminal),
    start,
    cancel,
    reset,
  };
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url(path), init);
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* Non-JSON body */
  }
  if (!response.ok) {
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : `请求失败 (${response.status})`,
    );
  }
  return body as T;
}

export function useResource<T>(path: string | null, revision = 0) {
  const [state, setState] = useState<{
    path: string;
    value?: T;
    error?: string;
  } | null>(null);
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    request<T>(path, { signal: abort.signal }).then(
      (value) => { if (!abort.signal.aborted) setState({ path, value }); },
      (e) =>
        !abort.signal.aborted &&
        setState({ path, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => abort.abort();
  }, [path, revision]);
  return path && state?.path === path ? state : null;
}

export function useDialog(
  open: boolean,
  ref: RefObject<HTMLDialogElement | null>,
) {
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open, ref]);
}

export const speedKmh = (speedMps: N | undefined): N =>
  typeof speedMps === "number" && Number.isFinite(speedMps) ? speedMps * 3.6 : null;

export const formatSpeed = (speedMps: N | undefined) => fmt(speedKmh(speedMps), 1, " km/h");

// Evidence also contains routine actions, receipt gaps and successful tool observations.
const anomalySources = new Set([
  "prediction_static_motion", "prediction_moving_empty", "prediction_probability", "prediction_error",
  "prediction_status", "prediction_output_integrity", "prediction_timeliness",
  "planning_status", "planning_estop", "planning_empty_trajectory", "planning_accel_bounds",
  "planning_time_order", "planning_stop_near_violation", "missing_input",
  "control_actuation", "control_tracking", "control_lateral_error", "live_stl_violation",
]);
export const isAnomaly = (event: Event) => anomalySources.has(event.source);

export const fmt = (v: N | undefined, digits = 2, unit = "") =>
  typeof v === "number" && Number.isFinite(v)
    ? `${v.toFixed(digits)}${unit}`
    : "—";

// ---------------------------------------------------------------------------
// Explanatory Trajectory Horizon Comparison (Pure math — strictly NO extrapolation!)
// ---------------------------------------------------------------------------

export type HorizonEvaluation = {
  computable: boolean;
  reason?: string;
  horizonS: number;
  forecastXY?: [number, number];
  observedXY?: [number, number];
  observationTimeS?: number;
  errorM?: number;
  modeIndex: number;
  modeProbability?: N;
};

function interpolateXYByDt(
  pts: readonly { x: N; y: N; dt?: N }[],
  dtTarget: number,
  maxGapS = 0.25,
): [number, number] | null {
  const valid = pts.filter(
    (p): p is { x: number; y: number; dt: number } =>
      typeof p.x === "number" &&
      typeof p.y === "number" &&
      typeof p.dt === "number" &&
      Number.isFinite(p.dt),
  );
  if (!valid.length) return null;
  if (dtTarget < valid[0].dt - 1e-4 || dtTarget > valid[valid.length - 1].dt + 1e-4) {
    return null;
  }
  for (let i = 0; i < valid.length; i++) {
    if (Math.abs(valid[i].dt - dtTarget) <= 1e-4) {
      return [valid[i].x, valid[i].y];
    }
    if (i > 0 && valid[i - 1].dt <= dtTarget && valid[i].dt >= dtTarget) {
      const gap = valid[i].dt - valid[i - 1].dt;
      if (gap > maxGapS) return null;
      const u = gap > 0 ? (dtTarget - valid[i - 1].dt) / gap : 0;
      return [
        valid[i - 1].x + u * (valid[i].x - valid[i - 1].x),
        valid[i - 1].y + u * (valid[i].y - valid[i - 1].y),
      ];
    }
  }
  return null;
}

export function evaluateForecastAtHorizon(
  source: Forecast | PinnedPrediction | null | undefined,
  horizonS: number,
  modeIndex = 0,
): HorizonEvaluation {
  if (!source) {
    return { computable: false, reason: "未选中有效预测目标", horizonS, modeIndex };
  }
  const modes = source.modes ?? [];
  if (!modes.length) {
    return {
      computable: false,
      reason: "当前预测消息未输出候选轨迹",
      horizonS,
      modeIndex,
    };
  }
  const idx = Math.min(Math.max(0, modeIndex), modes.length - 1);
  const mode = modes[idx];
  const fXY = interpolateXYByDt(mode.points, horizonS, Infinity);
  if (!fXY) {
    return {
      computable: false,
      reason: `候选 ${idx + 1} 未覆盖 +${horizonS.toFixed(1)}s 预测时距`,
      horizonS,
      modeIndex: idx,
      modeProbability: mode.probability,
    };
  }

  // Exact backend match for standard 1s / 3s horizons when available on live Forecast
  if ("errors_1s" in source && (Math.abs(horizonS - 1) < 1e-3 || Math.abs(horizonS - 3) < 1e-3)) {
    const precomp = (Math.abs(horizonS - 1) < 1e-3 ? source.errors_1s : source.errors_3s)?.find(
      (e) => e.mode === idx,
    );
    if (precomp) {
      const obsSample = source.observed_samples?.find((s) => Math.abs(s.dt - horizonS) < 0.25);
      return {
        computable: true,
        horizonS,
        forecastXY: precomp.forecast_xy,
        observedXY: precomp.observed_xy,
        observationTimeS: obsSample?.t_s ?? (source.pred_t_s != null ? source.pred_t_s + horizonS : undefined),
        errorM: precomp.error_m,
        modeIndex: idx,
        modeProbability: precomp.probability,
      };
    }
  }

  const samples =
    "observedSamples" in source
      ? source.observedSamples
      : (source.observed_samples ?? []);
  const oXY = interpolateXYByDt(samples, horizonS, 0.25);
  if (!oXY) {
    return {
      computable: false,
      reason: `后续实测感知未覆盖 +${horizonS.toFixed(1)}s（无同 ID 观测）`,
      horizonS,
      forecastXY: fXY,
      modeIndex: idx,
      modeProbability: mode.probability,
    };
  }

  const nearestObs = samples.reduce<ObservedSample | null>((best, cur) => {
    if (!best || Math.abs(cur.dt - horizonS) < Math.abs(best.dt - horizonS)) return cur;
    return best;
  }, null);

  return {
    computable: true,
    horizonS,
    forecastXY: fXY,
    observedXY: oXY,
    observationTimeS: nearestObs?.t_s,
    errorM: Math.hypot(fXY[0] - oXY[0], fXY[1] - oXY[1]),
    modeIndex: idx,
    modeProbability: mode.probability,
  };
}

// ---------------------------------------------------------------------------
// 60fps Pose Interpolation Helper (Honest gap refusal: no bridging > 0.55s!)
// ---------------------------------------------------------------------------

export function wrapAngleLerp(a: number, b: number, u: number): number {
  let diff = ((b - a + Math.PI) % (2 * Math.PI)) - Math.PI;
  if (diff < -Math.PI) diff += 2 * Math.PI;
  return a + diff * u;
}

export type InterpolatedScenePose = {
  ego: EgoMotionPoint | null;
  trail: { x: number; y: number }[];
  obstacles: {
    id: number;
    type: string;
    x: number;
    y: number;
    heading: number;
    speed_mps: N;
    length: number;
    width: number;
  }[];
};

function binarySearchTrack<T extends { t_s: number }>(track: readonly T[], t: number): number {
  let lo = 0;
  let hi = track.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (track[mid].t_s <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function interpolateMotionAt(
  env: ApolloEnvironment | undefined,
  tS: number,
): InterpolatedScenePose | null {
  if (!env) return null;
  const egoTrack = env.motion.ego;
  let ego: EgoMotionPoint | null = null;
  const trail: { x: number; y: number }[] = [];

  if (egoTrack.length > 0) {
    const idx = binarySearchTrack(egoTrack, tS);
    const a = egoTrack[idx];
    const b = egoTrack[Math.min(idx + 1, egoTrack.length - 1)];
    if (tS >= a.t_s && tS - a.t_s <= 0.55) {
      const gap = b.t_s - a.t_s;
      if (gap > 1e-4 && gap <= 0.55 && tS >= a.t_s && tS <= b.t_s) {
        const u = (tS - a.t_s) / gap;
        ego = {
          t_s: tS,
          x: a.x + (b.x - a.x) * u,
          y: a.y + (b.y - a.y) * u,
          heading: wrapAngleLerp(a.heading, b.heading, u),
          speed_mps:
            a.speed_mps != null && b.speed_mps != null
              ? a.speed_mps + (b.speed_mps - a.speed_mps) * u
              : (a.speed_mps ?? b.speed_mps),
          accel_mps2:
            a.accel_mps2 != null && b.accel_mps2 != null
              ? a.accel_mps2 + (b.accel_mps2 - a.accel_mps2) * u
              : (a.accel_mps2 ?? b.accel_mps2),
          throttle: a.throttle ?? b.throttle,
          brake: a.brake ?? b.brake,
          steering: a.steering ?? b.steering,
        };
      } else {
        ego = a;
      }
    }
    const minTrailT = tS - 8.0;
    for (let i = Math.max(0, idx - 110); i <= idx; i++) {
      if (egoTrack[i].t_s >= minTrailT && egoTrack[i].t_s <= tS) {
        trail.push({ x: egoTrack[i].x, y: egoTrack[i].y });
      }
    }
    if (ego) trail.push({ x: ego.x, y: ego.y });
  }

  const obstacles: InterpolatedScenePose["obstacles"] = [];
  for (const obs of Object.values(env.motion.obstacles)) {
    const tr = obs.track;
    if (!tr.length) continue;
    if (tS < tr[0].t_s || tS > tr[tr.length - 1].t_s + 0.25) continue;
    const idx = binarySearchTrack(tr, tS);
    const a = tr[idx];
    const b = tr[Math.min(idx + 1, tr.length - 1)];
    if (tS - a.t_s > 0.5) continue;
    const gap = b.t_s - a.t_s;
    let x = a.x;
    let y = a.y;
    let heading = a.heading;
    let speed = a.speed_mps;
    if (gap > 1e-4 && gap <= 0.5 && tS >= a.t_s && tS <= b.t_s) {
      const u = (tS - a.t_s) / gap;
      x = a.x + (b.x - a.x) * u;
      y = a.y + (b.y - a.y) * u;
      heading = wrapAngleLerp(a.heading, b.heading, u);
      if (a.speed_mps != null && b.speed_mps != null) {
        speed = a.speed_mps + (b.speed_mps - a.speed_mps) * u;
      }
    }
    obstacles.push({
      id: obs.id,
      type: obs.type,
      x,
      y,
      heading,
      speed_mps: speed,
      length: obs.length && obs.length > 0.1 ? obs.length : 4.5,
      width: obs.width && obs.width > 0.1 ? obs.width : 1.95,
    });
  }

  return { ego, trail, obstacles };
}

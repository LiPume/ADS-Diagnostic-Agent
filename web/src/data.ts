import { useEffect, useState } from "react";

const base = (import.meta.env.VITE_API_URL ?? "http://localhost:8080").replace(
  /\/$/,
  "",
);
export const API_BASE = base;
export const WS_BASE =
  import.meta.env.VITE_WS_URL ?? base.replace(/^http/, "ws") + "/ws";
export const url = (path: string) => base + "/api/v1/" + path;
export const scenePath = (id: string) => "scenes/" + encodeURIComponent(id);
export const fmt = (n: number | null | undefined, digits = 2) =>
  typeof n === "number" && Number.isFinite(n) ? n.toFixed(digits) : "缺失";

export async function request<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  const response = await fetch(url(path), options);
  if (!response.ok) {
    let detail: unknown;
    try {
      detail = (await response.json()).detail;
    } catch {
      /* Empty HTTP response. */
    }
    throw new Error(
      typeof detail === "string"
        ? detail
        : `请求失败（HTTP ${response.status}）`,
    );
  }
  return response.json();
}

export function useResource<T>(path: string | null, version = 0) {
  const [state, set] = useState<{
    path: string;
    version: number;
    value?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    request<T>(path, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) set({ path, version, value });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          set({ path, version, error: String(error.message ?? error) });
      });
    return () => controller.abort();
  }, [path, version]);
  return state?.path === path && state?.version === version ? state : undefined;
}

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

export type Forecast = {
  id: number;
  is_static: boolean | null;
  speed_mps: N;
  origin_s: N;
  pred_seq?: N;
  pred_t_s?: N;
  pred_record_ns?: string;
  modes: { probability: N; points: Point[] }[];
  observed_track?: Point[];
  observed_samples?: ObservedSample[];
  errors_1s?: ForecastErrorItem[];
  errors_3s?: ForecastErrorItem[];
};

export type Event = {
  t_s: number;
  title: string;
  module: string;
  source: string;
  detail: string;
  target_id?: N;
  seq?: N;
  record_ns?: string;
};

export type Rule = {
  name: string;
  status: string;
  kind: string;
  violated: boolean | null;
  robustness: N;
  t_s: N;
};

export type DownstreamControl = {
  seq: N;
  t_s: number;
  record_ns: string;
  speed_ref: N;
  accel_ref: N;
  throttle: N;
  brake: N;
  status?: string | null;
};

export type DownstreamPlanning = {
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
  controls: DownstreamControl[];
};

export type DownstreamChain = {
  prediction_seq: N;
  prediction_t_s: N;
  directly_consumed: boolean;
  planning_consumers: DownstreamPlanning[];
  nearest_consumed?: {
    prediction_seq: N;
    prediction_t_s: number;
    planning_consumers: DownstreamPlanning[];
  } | null;
};

export type TargetClearanceGeometry = {
  computable: boolean;
  reason?: string | null;
  target_corners?: [number, number][] | null;
  actual_m?: N;
  actual_line?: [[number, number], [number, number]] | null;
  planned_m?: N;
  planned_line?: [[number, number], [number, number]] | null;
  predicted_m?: N;
  method?: string | null;
};

export type ClearanceGeometry = {
  computable: boolean;
  reason?: string | null;
  ego_corners?: [number, number][] | null;
  planned_ego_corners?: [number, number][] | null;
  targets: Record<string, TargetClearanceGeometry>;
};

export type Scene = {
  id: string;
  name: string;
  display_name?: string;
  description?: string;
  category?: SceneCategory;
  source: "nuscenes" | "apollo" | string;
  duration_s: N;
  integrity?: string;
  completeness?: string;
  first_ego_s?: N;
  preview_t_s?: number;
  has_map?: boolean;
  map_name?: string | null;
  map_label?: string;
  target_count?: number;
  ready?: boolean;
  capabilities: {
    has_video: boolean;
    has_lidar: boolean;
    has_ads_modules: boolean;
  };
  field_provenance?: Record<string, string>;
  filename?: string;
  record_sha256?: string;
  size_bytes?: number;
  topics?: Record<string, number>;
  indexed_topics?: Record<string, number>;
  missing_topics?: string[];
  targets?: number[];
  stl?: Rule[];
  events?: Event[];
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
    throttle: N;
    brake: N;
    steering: N;
    accel_cmd?: N;
    reference_x?: N;
    reference_y?: N;
  } | null;
  chassis: { speed_mps: N; throttle: N; brake: N; steering: N } | null;
  consumed_planning?: ConsumedPlanning | null;
  consumed_prediction?: ConsumedPrediction | null;
  published_planning_input?: ReceiptLink | null;
  receipts: ReceiptLink[];
  downstream?: DownstreamChain | null;
  clearance_geometry?: ClearanceGeometry | null;
  events?: Event[];
  messages: Record<
    string,
    {
      topic: string;
      seq: N;
      t_s: number;
      record_ns: string;
      header_s: N;
      age_s?: number;
      fresh?: boolean;
    } | null
  >;
};

export type HdMapLane = {
  id: string;
  turn: string;
  center: [number, number][][];
  left: [number, number][][];
  left_type: string;
  right: [number, number][][];
  right_type: string;
};

export type HdMapPolygon = {
  id: string;
  points: [number, number][];
};

export type HdMapStopFeature = {
  id: string;
  kind: "signal" | "stop_sign" | "yield";
  stop_lines: [number, number][][];
  locations: [number, number, number][];
};

export type ApolloMapData = {
  available: boolean;
  name: string | null;
  label: string;
  reason?: string;
  lanes: HdMapLane[];
  roads: { id: string; edges: [number, number][][] }[];
  junctions: HdMapPolygon[];
  crosswalks: HdMapPolygon[];
  signals: HdMapStopFeature[];
  stop_signs: HdMapStopFeature[];
  yields: HdMapStopFeature[];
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
  samples: Sample[];
  events: Event[];
  target_id: N;
  start_s: number;
  end_s: number;
  method?: string;
};

export type Evidence = Event & { id: string };

export type ModelReviewPayload = {
  status: "disabled" | "completed" | "fallback";
  model?: string;
  module?: string | null;
  evidence_ids?: string[];
  rationale?: string;
  reason?: string;
  error_type?: string;
};

export type Report = {
  id: string;
  schema_version?: string;
  scene_id: string;
  created_at: string;
  origin: string;
  mode: string;
  engine?: string;
  scene: Scene;
  evidence: Evidence[];
  window: { start_s: number; end_s: number; target_id?: N };
  candidates: { module: string; evidence_ids: string[] }[];
  conclusion: string;
  conclusion_status?: string;
  recommendations: string[];
  limitations: string[];
  trajectory_control?: {
    sample_count: number;
    target_id?: N;
    metrics: Record<string, { min: number; max: number; sample_count: number }>;
    samples?: Sample[];
    method?: string;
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
          timer = window.setTimeout(poll, 350);
      } catch (e) {
        if (!pollController.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      }
    };
    timer = window.setTimeout(poll, 100);
    return () => {
      window.clearTimeout(timer);
      pollController.abort();
    };
  }, [job?.jobId, terminal, retry]);
  async function start(path: string, options: RequestInit) {
    if (controller.active || (job && !terminal)) return;
    setError("");
    setJob(null);
    setSending(true);
    const c = new AbortController();
    controller.active = c;
    try {
      const next = await request<Job<T>>(path, {
        ...options,
        signal: c.signal,
      });
      if (!c.signal.aborted) setJob(next);
    } catch (e) {
      if (!c.signal.aborted)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      controller.active = null;
      if (!c.signal.aborted) setSending(false);
    }
  }
  async function cancel() {
    if (sending) {
      controller.active?.abort();
      setSending(false);
      return;
    }
    if (!job || terminal) return;
    try {
      setJob(
        await request<Job<T>>("jobs/" + encodeURIComponent(job.jobId), {
          method: "DELETE",
        }),
      );
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  return {
    job,
    error,
    sending,
    active: sending || (!!job && !terminal),
    cancel,
    start,
    reset: () => {
      controller.active?.abort();
      controller.active = null;
      setSending(false);
      setError("");
      setJob(null);
    },
    retry: () => {
      setError("");
      setRetry((v) => v + 1);
    },
  };
}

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

export type ForecastHorizonComparison = {
  computable: boolean;
  reason?: string;
  horizonS: number;
  modeIndex: number;
  probability: N;
  forecastXY: [number, number] | null;
  observedXY: [number, number] | null;
  observationTimeS: number | null;
  observationStampS: number | null;
  errorM: number | null;
};

function lerpAngle(a: number, b: number, u: number): number {
  const tau = Math.PI * 2;
  const diff = ((((b - a + Math.PI) % tau) + tau) % tau) - Math.PI;
  return a + diff * u;
}

/**
 * Evaluate a forecast candidate vs post-hoc observation at horizon `horizonS` (seconds).
 * Never extrapolates outside recorded trajectory or bridges observation gaps > 0.15s.
 */
export function evaluateForecastAtHorizon(
  pred: Forecast | PinnedPrediction | null | undefined,
  horizonS: number,
  modeIdx = 0,
): ForecastHorizonComparison {
  const base: ForecastHorizonComparison = {
    computable: false,
    horizonS,
    modeIndex: modeIdx,
    probability: null,
    forecastXY: null,
    observedXY: null,
    observationTimeS: null,
    observationStampS: null,
    errorM: null,
  };
  if (!pred || !pred.modes.length) {
    return { ...base, reason: "当前目标暂无预测候选轨迹" };
  }
  const clampedMode = Math.max(0, Math.min(pred.modes.length - 1, modeIdx));
  const mode = pred.modes[clampedMode];
  base.modeIndex = clampedMode;
  base.probability = mode.probability;

  // 1. Interpolate predicted point at dt = horizonS
  const pts = mode.points.filter(
    (p): p is Point & { x: number; y: number; dt: number } =>
      typeof p.x === "number" &&
      typeof p.y === "number" &&
      typeof p.dt === "number" &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y) &&
      Number.isFinite(p.dt),
  );
  if (pts.length < 2) {
    return { ...base, reason: "预测候选点数不足，无法按时距插值" };
  }
  if (horizonS < pts[0].dt - 1e-6 || horizonS > pts[pts.length - 1].dt + 1e-6) {
    return {
      ...base,
      reason: `预测时距仅覆盖 ${pts[0].dt.toFixed(1)}–${pts[pts.length - 1].dt.toFixed(1)} s`,
    };
  }
  let fx = pts[0].x;
  let fy = pts[0].y;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    if (horizonS >= a.dt - 1e-6 && horizonS <= b.dt + 1e-6) {
      const span = b.dt - a.dt;
      const u = span > 1e-9 ? Math.max(0, Math.min(1, (horizonS - a.dt) / span)) : 0;
      fx = a.x + (b.x - a.x) * u;
      fy = a.y + (b.y - a.y) * u;
      break;
    }
  }
  base.forecastXY = [fx, fy];

  // Check exact server precomputed 1s/3s first when pred is Forecast
  if ("errors_3s" in pred && Math.abs(horizonS - 3.0) < 0.01 && pred.errors_3s?.length) {
    const exact = pred.errors_3s.find((e) => e.mode === clampedMode);
    if (exact) {
      const samples = pred.observed_samples ?? [];
      const near = samples.reduce<ObservedSample | null>(
        (best, s) => (!best || Math.abs(s.dt - 3.0) < Math.abs(best.dt - 3.0) ? s : best),
        null,
      );
      return {
        computable: true,
        horizonS,
        modeIndex: clampedMode,
        probability: exact.probability,
        forecastXY: exact.forecast_xy,
        observedXY: exact.observed_xy,
        observationTimeS: near ? near.t_s : null,
        observationStampS: near ? near.stamp : null,
        errorM: exact.error_m,
      };
    }
  }
  if ("errors_1s" in pred && Math.abs(horizonS - 1.0) < 0.01 && pred.errors_1s?.length) {
    const exact = pred.errors_1s.find((e) => e.mode === clampedMode);
    if (exact) {
      const samples = pred.observed_samples ?? [];
      const near = samples.reduce<ObservedSample | null>(
        (best, s) => (!best || Math.abs(s.dt - 1.0) < Math.abs(best.dt - 1.0) ? s : best),
        null,
      );
      return {
        computable: true,
        horizonS,
        modeIndex: clampedMode,
        probability: exact.probability,
        forecastXY: exact.forecast_xy,
        observedXY: exact.observed_xy,
        observationTimeS: near ? near.t_s : null,
        observationStampS: near ? near.stamp : null,
        errorM: exact.error_m,
      };
    }
  }

  // 2. Interpolate post-hoc observed sample at dt = horizonS
  const obsSamples =
    "observedSamples" in pred ? pred.observedSamples : (pred.observed_samples ?? []);
  if (!obsSamples.length) {
    return {
      ...base,
      reason: "后续感知记录未覆盖该时刻（可能接近日志末尾或目标驶离）",
    };
  }
  if (
    horizonS < obsSamples[0].dt - 0.02 ||
    horizonS > obsSamples[obsSamples.length - 1].dt + 0.02
  ) {
    return {
      ...base,
      reason: `后续同 ID 观测仅覆盖至 +${obsSamples[obsSamples.length - 1].dt.toFixed(2)} s`,
    };
  }
  for (let i = 0; i < obsSamples.length - 1; i += 1) {
    const a = obsSamples[i];
    const b = obsSamples[i + 1];
    if (horizonS >= a.dt - 0.02 && horizonS <= b.dt + 0.02) {
      const gap = b.dt - a.dt;
      if (gap > 0.25) {
        return { ...base, reason: "该未来时刻两侧感知采样存在缺口，不跨缺口插值" };
      }
      const u = gap > 1e-9 ? Math.max(0, Math.min(1, (horizonS - a.dt) / gap)) : 0;
      const ox = a.x + (b.x - a.x) * u;
      const oy = a.y + (b.y - a.y) * u;
      const ot = a.t_s + (b.t_s - a.t_s) * u;
      const ostamp = a.stamp + (b.stamp - a.stamp) * u;
      return {
        computable: true,
        horizonS,
        modeIndex: clampedMode,
        probability: mode.probability,
        forecastXY: [fx, fy],
        observedXY: [ox, oy],
        observationTimeS: ot,
        observationStampS: ostamp,
        errorM: Math.hypot(fx - ox, fy - oy),
      };
    }
  }
  const single = obsSamples[0];
  if (Math.abs(single.dt - horizonS) <= 0.05) {
    return {
      computable: true,
      horizonS,
      modeIndex: clampedMode,
      probability: mode.probability,
      forecastXY: [fx, fy],
      observedXY: [single.x, single.y],
      observationTimeS: single.t_s,
      observationStampS: single.stamp,
      errorM: Math.hypot(fx - single.x, fy - single.y),
    };
  }
  return { ...base, reason: "该提前量处无连续观测点" };
}

export type InterpolatedScenePose = {
  ego: EgoMotionPoint | null;
  trail: { x: number; y: number; dt: number }[];
  obstacles: Array<{
    id: number;
    type: string;
    x: number;
    y: number;
    heading: number;
    speed_mps: N;
    length: number;
    width: number;
  }>;
};

/**
 * Smooth 60fps pose lookup over the 10–12.5Hz indexed motion tracks.
 * Refuses to interpolate across logging gaps > 0.55s.
 */
export function interpolateMotionAt(
  env: ApolloEnvironment | undefined,
  timeS: number,
): InterpolatedScenePose | null {
  if (!env) return null;
  const egoTrack = env.motion.ego;
  let ego: EgoMotionPoint | null = null;
  if (egoTrack.length > 0) {
    if (timeS >= egoTrack[0].t_s - 0.15 && timeS <= egoTrack[egoTrack.length - 1].t_s + 0.25) {
      let lo = 0;
      let hi = egoTrack.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (egoTrack[mid].t_s < timeS) lo = mid + 1;
        else hi = mid;
      }
      if (lo === 0) {
        ego = Math.abs(egoTrack[0].t_s - timeS) <= 0.25 ? egoTrack[0] : null;
      } else {
        const a = egoTrack[lo - 1];
        const b = egoTrack[lo];
        const span = b.t_s - a.t_s;
        if (span <= 0.55) {
          const u = span > 1e-6 ? Math.max(0, Math.min(1, (timeS - a.t_s) / span)) : 0;
          ego = {
            t_s: timeS,
            x: a.x + (b.x - a.x) * u,
            y: a.y + (b.y - a.y) * u,
            heading: lerpAngle(a.heading, b.heading, u),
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
        }
      }
    }
  }

  const trail: { x: number; y: number; dt: number }[] = [];
  for (let i = 0; i < egoTrack.length; i += 1) {
    const pt = egoTrack[i];
    if (pt.t_s >= timeS - 8.0 && pt.t_s <= timeS) {
      trail.push({ x: pt.x, y: pt.y, dt: pt.t_s - timeS });
    }
  }
  if (ego) {
    trail.push({ x: ego.x, y: ego.y, dt: 0 });
  }

  const obstacles: InterpolatedScenePose["obstacles"] = [];
  for (const item of Object.values(env.motion.obstacles)) {
    const tr = item.track;
    if (!tr.length) continue;
    if (timeS < tr[0].t_s - 0.15 || timeS > tr[tr.length - 1].t_s + 0.25) continue;
    let lo = 0;
    let hi = tr.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tr[mid].t_s < timeS) lo = mid + 1;
      else hi = mid;
    }
    let x: number | null = null;
    let y: number | null = null;
    let heading = 0;
    let speed: N = null;
    if (lo === 0) {
      if (Math.abs(tr[0].t_s - timeS) <= 0.25) {
        x = tr[0].x;
        y = tr[0].y;
        heading = tr[0].heading;
        speed = tr[0].speed_mps;
      }
    } else {
      const a = tr[lo - 1];
      const b = tr[lo];
      const span = b.t_s - a.t_s;
      if (span <= 0.55) {
        const u = span > 1e-6 ? Math.max(0, Math.min(1, (timeS - a.t_s) / span)) : 0;
        x = a.x + (b.x - a.x) * u;
        y = a.y + (b.y - a.y) * u;
        heading = lerpAngle(a.heading, b.heading, u);
        speed =
          a.speed_mps != null && b.speed_mps != null
            ? a.speed_mps + (b.speed_mps - a.speed_mps) * u
            : (a.speed_mps ?? b.speed_mps);
      } else if (Math.abs(a.t_s - timeS) <= 0.18) {
        x = a.x;
        y = a.y;
        heading = a.heading;
        speed = a.speed_mps;
      } else if (Math.abs(b.t_s - timeS) <= 0.18) {
        x = b.x;
        y = b.y;
        heading = b.heading;
        speed = b.speed_mps;
      }
    }
    if (x !== null && y !== null) {
      const fallbackDims =
        item.type === "PEDESTRIAN"
          ? [0.7, 0.7]
          : item.type === "BICYCLE"
            ? [1.8, 0.7]
            : [4.5, 1.95];
      obstacles.push({
        id: item.id,
        type: item.type,
        x,
        y,
        heading,
        speed_mps: speed,
        length: item.length && item.length > 0.1 ? item.length : fallbackDims[0],
        width: item.width && item.width > 0.1 ? item.width : fallbackDims[1],
      });
    }
  }

  return { ego, trail, obstacles };
}

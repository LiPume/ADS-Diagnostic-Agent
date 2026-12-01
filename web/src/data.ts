import { useEffect, useState } from "react";

const base = (import.meta.env.VITE_API_URL ?? "http://localhost:8080").replace(
  /\/$/,
  "",
);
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
export type Point = { x: N; y: N; dt?: N; v?: N; a?: N };
export type Ego = Point & { heading: N; speed_mps: N; accel_mps2: N };
export type Actor = Point & {
  id: number;
  heading: N;
  speed_mps: N;
  length: N;
  width: N;
};
export type Forecast = {
  observed_track?: Point[];
  id: number;
  is_static: boolean | null;
  speed_mps: N;
  modes: { probability: N; points: Point[] }[];
};
export type Event = {
  t_s: number;
  title: string;
  module: string;
  source: string;
  detail: string;
  target_id?: N;
};
export type Rule = {
  name: string;
  status: string;
  kind: string;
  violated: boolean | null;
  robustness: N;
  t_s: N;
};
export type Scene = {
  id: string;
  name: string;
  source: string;
  duration_s: N;
  integrity?: string;
  completeness?: string;
  first_ego_s?: N;
  ready?: boolean;
  capabilities: {
    has_video: boolean;
    has_lidar: boolean;
    has_ads_modules: boolean;
  };
  filename?: string;
  record_sha256?: string;
  size_bytes?: number;
  topics?: Record<string, number>;
  targets?: number[];
  stl?: Rule[];
  events?: Event[];
};
export type Frame = {
  t_s: number;
  ego: Ego | null;
  trail: Point[];
  objects: Actor[];
  predictions: Forecast[];
  planning: {
    seq: N;
    points: Point[];
    decisions: {
      id: number | string | null;
      action: string;
      object_name?: string;
    }[];
  } | null;
  control: {
    seq: N;
    speed_ref: N;
    accel_ref: N;
    speed_actual: N;
    accel_actual: N;
    throttle: N;
    brake: N;
    steering: N;
  } | null;
  chassis: { speed_mps: N; throttle: N; brake: N; steering: N } | null;
  consumed_planning?: unknown;
  consumed_prediction?: unknown;
  receipts: { from: string; to: string; status: string; seq: N; t_s: N }[];
  messages: Record<
    string,
    {
      topic: string;
      seq: N;
      t_s: number;
      record_ns: string;
      header_s: N;
    } | null
  >;
};
export type Sample = {
  t_s: number;
  target_speed_mps: N;
  is_static: boolean | null;
  prediction_error_m: N;
  prediction_error_3s_m: N;
  predicted_clearance_m: N;
  plan_speed_mps: N;
  control_speed_ref: N;
  actual_speed_mps: N;
  control_accel_ref: N;
  throttle: N;
  brake: N;
  clearance_m: N;
  plan_clearance_m: N;
  decisions: string[];
  receipt_status?: string;
};
export type Analysis = {
  samples: Sample[];
  events: Event[];
  target_id: N;
  start_s: number;
  end_s: number;
  method?: unknown;
};
export type Evidence = Event & { id: string };
export type Report = {
  id: string;
  scene_id: string;
  created_at: string;
  origin: string;
  mode: string;
  scene: Scene;
  evidence: Evidence[];
  window: { start_s: number; end_s: number; target_id?: N };
  candidates: { module: string; evidence_ids: string[] }[];
  conclusion: string;
  recommendations: string[];
  limitations: string[];
  trajectory_control?: {
    sample_count: number;
    metrics: Record<string, { min: number; max: number; sample_count: number }>;
  };
  model_review?: unknown;
};
export type History = {
  history_warning?: string | null;
  reports: Pick<Report, "id" | "created_at" | "mode" | "conclusion">[];
  historical: {
    module?: string;
    summary?: string;
    source: string;
    sha256?: string;
    origin: string;
  }[];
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
          timer = window.setTimeout(poll, 450);
      } catch (e) {
        if (!pollController.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      }
    };
    timer = window.setTimeout(poll, 120);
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
    retry: () => {
      setError("");
      setRetry((v) => v + 1);
    },
  };
}

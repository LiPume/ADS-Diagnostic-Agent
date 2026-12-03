import { describe, expect, it } from "vitest";
import { apolloToThree } from "./ApolloThreeStage";
import { buildNonBridgingSegments } from "./Plots";
import {
  evaluateForecastAtHorizon,
  interpolateMotionAt,
  formatSpeed,
  isAnomaly,
  wrapAngleLerp,
  stlVerdict,
  stlReportStatus,
  stlReportDetail,
  type StlRuleResult,
  type ApolloEnvironment,
  type Forecast,
  type Report,
  type Sample,
} from "./data";
import { adaptApolloReportToV2, humanizeReportText } from "./reportAdapter";

describe("unified cockpit core math & adapters", () => {
  it("formats user speed without modifying acceleration, zero or missing data", () => {
    expect(formatSpeed(10.37)).toBe("37.3 km/h");
    expect(formatSpeed(0)).toBe("0.0 km/h");
    expect(formatSpeed(null)).toBe("—");
    expect(humanizeReportText("车速 -2 m/s，加速度 -1.05 m/s²")).toBe("车速 -7.2 km/h，加速度 -1.05 m/s²");
  });

  it("reads historical STL status from applicability and observed violations", () => {
    expect(stlVerdict({ applicable: false, violated: false })).toBe("NOT_APPLICABLE");
    expect(stlVerdict({ applicable: true, violated: null })).toBe("UNKNOWN");
    expect(stlVerdict({ applicable: true, violated: true })).toBe("FAIL");
    expect(stlVerdict({ applicable: true, violated: false })).toBe("PASS");
    expect(stlVerdict({ applicable: true, violated: false, verdict: "UNKNOWN" })).toBe("UNKNOWN");
  });

  it("retains whole-window UNKNOWN while reporting checked samples from archived reports", () => {
    const rule: StlRuleResult = {
      name: "NO_COLLISION", title: "", kind: "safety_rule", formula: "", status: "unknown",
      verdict: "UNKNOWN", violated: null, applicable: true, robustness: null, first_violation_t_s: null,
      coverage: { total_frames: 239, decidable_frames: 238, window_covered: false },
      reason: "观测、消息新鲜度或时间窗口覆盖不足。",
    };
    expect(stlVerdict(rule)).toBe("UNKNOWN");
    expect(stlReportStatus(rule)).toBe("PARTIAL");
    expect(stlReportDetail(rule)).toBe("238/239 帧可判，已查部分无违规");
    const complete = { ...rule, coverage: { total_frames: 182, decidable_frames: 182, window_covered: false } };
    expect(stlReportStatus(complete)).toBe("SAMPLE_PASS");
    expect(stlVerdict(complete)).toBe("UNKNOWN");
    expect(stlReportDetail(complete)).toBe("—");
    expect(stlReportStatus({ ...complete, verdict: "FAIL" })).toBe("FAIL");
    expect(stlReportStatus({ ...rule, verdict: "FAIL" })).toBe("FAIL");
    expect(stlReportStatus({ ...rule, coverage: { ...rule.coverage!, decidable_frames: 0 } })).toBe("UNKNOWN");
    expect(stlReportStatus({ ...rule, coverage: undefined })).toBe("UNKNOWN");
    expect(stlReportDetail({ ...rule, name: "RED_LIGHT_COMPLIANCE" })).toContain("238/239 段");
  });

  it("takes the shortest heading arc through both sides of ±π", () => {
    expect(wrapAngleLerp(3.12, -3.12, 0.5)).toBeCloseTo(Math.PI);
    expect(wrapAngleLerp(-3.12, 3.12, 0.5)).toBeCloseTo(-Math.PI);
  });

  it("preserves right-handed ENU orientation in Three.js space", () => {
    const east = apolloToThree(10, 0, 0);
    const northLeft = apolloToThree(0, 5, 0);
    expect([east.x, east.y, east.z]).toEqual([10, 0, 0]);
    expect([northLeft.x, northLeft.y, northLeft.z]).toEqual([0, 0, -5]);
    const cross = east.clone().cross(northLeft);
    expect(cross.y).toBeGreaterThan(0);
  });

  it("evaluates forecast horizon error and refuses to extrapolate or bridge gaps", () => {
    const pred: Forecast = {
      id: 428,
      is_static: false,
      speed_mps: 8.5,
      origin_s: 100,
      modes: [
        {
          probability: 1,
          points: [
            { dt: 0, x: 36, y: 2 },
            { dt: 3, x: 34, y: 2 },
          ],
        },
      ],
      observed_samples: [
        { dt: 0, x: 36, y: 2, stamp: 100, t_s: 15 },
        { dt: 0.1, x: 37, y: 2, stamp: 100.1, t_s: 15.1 },
        // deliberate 1.5s gap between 0.1 and 1.6
        { dt: 1.6, x: 52, y: 2, stamp: 101.6, t_s: 16.6 },
        { dt: 1.7, x: 53, y: 2, stamp: 101.7, t_s: 16.7 },
      ],
    };

    const valid = evaluateForecastAtHorizon(pred, 1.65, 0);
    expect(valid.computable).toBe(true);
    expect(valid.observedXY?.[0]).toBeCloseTo(52.5, 3);
    expect(valid.errorM).toBeGreaterThan(17);

    const gapped = evaluateForecastAtHorizon(pred, 0.8, 0);
    expect(gapped.computable).toBe(false);

    const outOfBounds = evaluateForecastAtHorizon(pred, 4.5, 0);
    expect(outOfBounds.computable).toBe(false);
  });

  it("never zero-fills missing samples or draws across null gaps in TelemetryChart", () => {
    const makeSample = (t_s: number, val: number | null): Sample => ({
      t_s,
      target_speed_mps: null,
      is_static: null,
      prediction_error_m: val,
      prediction_error_3s_m: null,
      predicted_clearance_m: null,
      plan_speed_mps: null,
      control_speed_ref: null,
      actual_speed_mps: null,
      control_accel_ref: null,
      throttle: null,
      brake: null,
      clearance_m: null,
      plan_clearance_m: null,
      decisions: [],
    });

    const samples = [
      makeSample(0, 1.5),
      makeSample(0.5, 2.5),
      makeSample(1.0, null),
      makeSample(1.5, 4.0),
    ];
    const segs = buildNonBridgingSegments(samples, "prediction_error_m");
    expect(segs).toHaveLength(2);
    expect(segs[0].map((p) => p.value)).toEqual([1.5, 2.5]);
    expect(segs[1].map((p) => p.value)).toEqual([4.0]);
  });

  it("interpolates smooth 60fps vehicle poses without crossing logging gaps", () => {
    const env: ApolloEnvironment = {
      scene_id: "scene03",
      profile: {
        display_name: "Scene 03 · 双车道绕障与邻道会车",
        description: "test",
        category: "sim_fault",
        map_name: "lanechange",
        map_label: "双车道直道",
        has_map: true,
        target_count: 1,
        preview_t_s: 15,
      },
      bounds: { min_x: 0, max_x: 100, min_y: -5, max_y: 5 },
      map: {
        available: true,
        name: "lanechange",
        label: "双车道直道",
        lanes: [],
        roads: [],
        junctions: [],
        crosswalks: [],
        signals: [],
        stop_signs: [],
        yields: [],
      },
      motion: {
        ego: [
          { t_s: 10, x: 20, y: -2, heading: 0, speed_mps: 10, accel_mps2: 0, throttle: 40, brake: 0, steering: 0 },
          { t_s: 10.2, x: 22, y: -2, heading: 0, speed_mps: 10, accel_mps2: 0, throttle: 40, brake: 0, steering: 0 },
          { t_s: 14.0, x: 60, y: -2, heading: 0, speed_mps: 10, accel_mps2: 0, throttle: 40, brake: 0, steering: 0 },
        ],
        obstacles: {},
      },
    };
    expect(interpolateMotionAt(env, 10.1)?.ego?.x).toBeCloseTo(21, 3);
    expect(interpolateMotionAt(env, 12.0)?.ego).toBeNull();
  });

  it("adapts Apollo Report into ReportV2 while preserving raw evidence and historical separation", () => {
    const raw: Report = {
      id: "rep-1",
      scene_id: "scene03",
      created_at: "2026-12-02T00:00:00Z",
      origin: "live",
      mode: "offline",
      scene: {
        id: "scene03",
        name: "Apollo Scene 03",
        source: "apollo",
        duration_s: 25.44,
        record_sha256: "a".repeat(64),
        capabilities: { has_video: false, has_lidar: false, has_ads_modules: true },
      },
      window: { start_s: 0, end_s: 25.44, target_id: 428 },
      candidates: [{ module: "Prediction", evidence_ids: ["E0001"] }],
      evidence: [
        {
          id: "E0001",
          t_s: 15.006,
          module: "Prediction",
          source: "prediction_error",
          title: "预测中心与后续观测偏离",
          detail: "目标 428 在 3 s 时的最佳候选中心误差 46.56 m",
          target_id: 428,
          seq: 10082,
        },
      ],
      conclusion: "按窗口内的日志证据，建议复核 Prediction。",
      recommendations: ["核对同一目标的静态标记、候选概率、预测时距与后续感知位置。"],
      limitations: ["候选表示需要排查的模块。"],
    };

    const adapted = adaptApolloReportToV2(raw, "Scene 03 · 双车道绕障与邻道会车", [
      { origin: "historical", module: "Prediction", summary: "历史归档", source: "frozen.json" },
    ]);
    expect(adapted.v2.meta.scene_name).toBe("Scene 03 · 双车道绕障与邻道会车");
    expect(adapted.v2.evidence.default_evidence_id).toBe("ev-0001");
    expect(adapted.evidenceByV2Id.get("ev-0001")?.target_id).toBe(428);
    expect(adapted.historical).toHaveLength(1);
    const observation = { ...raw.evidence[0], id: "E0002", source: "tool_observation" };
    expect(isAnomaly(observation)).toBe(false);
    const withObservation = adaptApolloReportToV2({ ...raw, evidence: [observation, ...raw.evidence] });
    expect(withObservation.v2.evidence.index).toHaveLength(2);
    expect(withObservation.v2.evidence.timeline).toHaveLength(1);
    expect(withObservation.v2.evidence.timeline[0].evidence_ids).toEqual(["ev-0002"]);
    expect(withObservation.v2.analysis.causal_chains).toEqual([]);
  });
});

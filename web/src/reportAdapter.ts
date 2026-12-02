import type {
  CausalChain,
  DataQualityFinding,
  EvidenceRef,
  Finding,
  GenerationMetadata,
  Recommendation,
  ReportV2,
  RiskEpisode,
} from "../features/diagnosis/contracts";
import { fmt, type Evidence, type HistoricalHintRun, type Report } from "./data";

export type AdaptedApolloReport = {
  raw: Report;
  v2: ReportV2;
  evidenceByV2Id: Map<string, Evidence>;
  v2IdByRawId: Map<string, string>;
  historical: HistoricalHintRun[];
};

const MODULE_ZH: Record<string, string> = {
  Prediction: "预测模块",
  Planning: "规划模块",
  Control: "控制模块",
  Perception: "感知模块",
  Localization: "定位模块",
  STL: "安全规约",
};

function moduleZh(mod: string | null | undefined): string {
  if (!mod) return "系统";
  return MODULE_ZH[mod] ?? mod;
}

const JARGON_MAP: [RegExp, string][] = [
  [/\bSTOP_REASON_OBSTACLE\b/g, "障碍物停车避让"],
  [/\bSTOP_REASON_DESTINATION\b/g, "到达终点停车"],
  [/\bSTOP_REASON_SIGNAL\b/g, "红灯停车"],
  [/\bSTOP_REASON_STOP_SIGN\b/g, "停牌让行停车"],
  [/\bPLANNING_ERROR\b/g, "规划器报错"],
  [/\bNO_COLLISION\b/g, "防碰撞安全间距"],
  [/\bNO_STUCK\b/g, "车辆无故停滞限制"],
  [/\bSAFE_LANE_CHANGE\b/g, "安全变道间距"],
  [/\bOBSTACLE_NUDGE\b/g, "绕障安全间距"],
  [/\bSAFE_MERGE\b/g, "安全汇入间距"],
  [/\bNO_STOP_IN_JUNCTION\b/g, "路口禁止停滞"],
  [/\bRED_LIGHT_COMPLIANCE\b/g, "红灯合规停车"],
  [/\bSTOP_LINE_COMPLIANCE\b/g, "停止线合规让行"],
  [/is_static\s*=\s*(?:true|True)/g, "误判为静止目标"],
  [/is_static\s*=\s*(?:false|False)/g, "判定为运动目标"],
  [/priority\s*=\s*IGNORE/g, "优先级被标为忽略"],
  [/exact_ref_point_matched\s*=\s*(?:false|False)/g, "参考轨迹点未精确对齐"],
  [/\bE-?STOP\b/g, "紧急制动"],
  [/\bLEFT_NUDGE\b/g, "向左绕障"],
  [/\bRIGHT_NUDGE\b/g, "向右绕障"],
  [/planning\s*→\s*control[，,]\s*状态\s*unmatched[；;]?\s*现有记录无法唯一解析该输入。?/g, "控制模块未能关联到对应的上游规划指令。"],
  [/prediction\s*→\s*planning[，,]\s*状态\s*unmatched[；;]?\s*现有记录无法唯一解析该输入。?/g, "规划模块未能关联到对应的上游预测指令。"],
  [/\bunmatched\b/g, "未关联到上游指令"],
  [/\bmissing_header\b/g, "缺少上游关联信息"],
  [/本条规划未再发布此前的\s*STOP/g, "提前取消了先前的停车避让决策"],
  [/冻结监测结果中的首次违反[；;]数值为该规约的鲁棒度\s*[-+]?\d+(?:\.\d+)?/g, "历史监测提醒：该时刻首次触及安全边界"],
  [/输入引用证据不足/g, "未匹配到对应的上游指令"],
  [/规划报文含异常状态/g, "规划器回报运行异常"],
  [/规划输出空轨迹/g, "规划未能生成可行行驶路线"],
  [/规约违反[：:]\s*防碰撞安全间距[（(]\s*防碰撞安全间距\s*[）)]/g, "突破「防碰撞安全间距」安全边界"],
  [/\bPrediction\b/g, "预测模块"],
  [/\bPlanning\b/g, "规划模块"],
  [/\bControl\b/g, "控制模块"],
  [/\bPerception\b/g, "感知模块"],
  [/\bLocalization\b/g, "定位模块"],
  [/\bSTL\b/g, "安全规约"],
];

export function humanizeReportText(text: string): string {
  let out = (text || "").trim();
  if (!out) return out;
  for (const [pat, repl] of JARGON_MAP) {
    out = out.replace(pat, repl);
  }
  out = out
    .replace(/（\s*(防碰撞安全间距|车辆无故停滞限制|安全变道间距|绕障安全间距|安全汇入间距)\s*）/g, "")
    .replace(/\(\s*(防碰撞安全间距|车辆无故停滞限制|安全变道间距|绕障安全间距|安全汇入间距)\s*\)/g, "")
    .replace(/(预测|规划|控制|感知|定位)模块\s*模块/g, "$1模块")
    .replace(/（\s*）|\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ");
  return out.trim();
}

function mapSource(e: Evidence): EvidenceRef["source"] {
  if (e.module === "Prediction") return "perception";
  if (e.module === "Planning") return "trajectory";
  if (e.module === "Control") return "telemetry";
  return "ego_pose";
}

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function adaptApolloReportToV2(
  report: Report,
  displayName?: string,
  historical: HistoricalHintRun[] = [],
): AdaptedApolloReport {
  const evidenceByV2Id = new Map<string, Evidence>();
  const v2IdByRawId = new Map<string, string>();

  const index: EvidenceRef[] = report.evidence.map((item, idx) => {
    const v2Id = `ev-${String(idx + 1).padStart(4, "0")}`;
    evidenceByV2Id.set(v2Id, item);
    v2IdByRawId.set(item.id, v2Id);
    const modName = moduleZh(item.module);
    const targetTag = item.target_id != null ? `（目标 ${item.target_id}）` : "";
    const cleanTitle = humanizeReportText(item.title);
    const cleanDetail = humanizeReportText(item.detail);
    return {
      id: v2Id,
      source: mapSource(item),
      provenance: item.source === "archived_stl" ? "real-derived" : "real",
      start_time: item.t_s,
      end_time: Math.min(report.window.end_s, item.t_s + 0.1),
      detail: `${fmt(item.t_s, 2)} 秒 · ${modName}${targetTag}：${cleanTitle} — ${cleanDetail}`,
    };
  });

  const timeline: RiskEpisode[] = report.evidence.map((item, idx) => {
    const v2Id = `ev-${String(idx + 1).padStart(4, "0")}`;
    const isHigh =
      item.source === "prediction_error" ||
      item.source === "prediction_output_integrity" ||
      item.source === "missing_input" ||
      item.source === "live_stl_violation" ||
      item.source === "planning_estop";
    const modName = moduleZh(item.module);
    const targetTag = item.target_id != null ? `（目标 ${item.target_id}）` : "";
    const cleanTitle = humanizeReportText(item.title);
    return {
      id: `ep-${String(idx + 1).padStart(4, "0")}`,
      start_time: item.t_s,
      end_time: Math.min(report.window.end_s, item.t_s + 0.1),
      peak_time: item.t_s,
      risk: isHigh ? "high" : "medium",
      summary: `${modName}${targetTag}：${cleanTitle}`,
      evidence_ids: [v2Id],
      control_conflict: item.module === "Control",
    };
  });

  const findings: Finding[] = [];
  const findingExplanations: ReportV2["analysis"]["finding_explanations"] = [];

  report.candidates.forEach((cand, idx) => {
    const mappedIds = cand.evidence_ids
      .map((id) => v2IdByRawId.get(id))
      .filter((id): id is string => Boolean(id));
    if (!mappedIds.length) return;
    const primaryEv = evidenceByV2Id.get(mappedIds[0]);
    const findingId = `finding-${String(idx + 1).padStart(4, "0")}`;
    const modName = moduleZh(cand.module);
    findings.push({
      id: findingId,
      title: `${modName}异常（${mappedIds.length} 条关键证据）`,
      summary: primaryEv
        ? `${fmt(primaryEv.t_s, 2)} 秒：${humanizeReportText(primaryEv.detail)}`
        : `检测到${modName}异常信号。`,
      severity: idx === 0 ? "high" : "medium",
      evidence_ids: mappedIds,
    });
    if (report.agent_diagnosis?.rationale && idx === 0) {
      findingExplanations.push({
        finding_id: findingId,
        interpretation: humanizeReportText(report.agent_diagnosis.rationale),
        evidence_ids: mappedIds,
      });
    }
  });

  const coveredV2 = new Set(findings.flatMap((f) => f.evidence_ids));
  const contextItems = index.filter((item) => !coveredV2.has(item.id));
  if (contextItems.length > 0) {
    const firstRaw = evidenceByV2Id.get(contextItems[0].id);
    findings.push({
      id: `finding-${String(findings.length + 1).padStart(4, "0")}`,
      title: `安全规约与关联事件（${contextItems.length} 条）`,
      summary: firstRaw
        ? `${fmt(firstRaw.t_s, 2)} 秒：${humanizeReportText(firstRaw.title)} — ${humanizeReportText(firstRaw.detail)}`
        : "包含实时安全规约监测与驾驶决策变化记录。",
      severity: "info",
      evidence_ids: contextItems.map((c) => c.id),
    });
  }

  const causalChains: CausalChain[] = [];
  const causalExplanations: ReportV2["analysis"]["causal_explanations"] = [];
  const agentSteps = report.agent_diagnosis?.causal_chain ?? [];
  if (agentSteps.length > 0) {
    agentSteps.forEach((step, idx) => {
      const mapped = step.evidence_ids
        .map((id) => v2IdByRawId.get(id))
        .filter((id): id is string => Boolean(id));
      causalChains.push({
        id: `causal-${String(idx + 1).padStart(4, "0")}`,
        observation: `${moduleZh(step.module)}：${humanizeReportText(step.observation)}`,
        mechanism: humanizeReportText(step.stage),
        possible_impact:
          idx === agentSteps.length - 1
            ? humanizeReportText(report.conclusion)
            : "影响继续向下游模块传递",
        confidence: report.agent_diagnosis?.confidence ?? 0.8,
        evidence_ids: mapped.length ? mapped : index[0] ? [index[0].id] : [],
      });
    });
  } else if (report.candidates.length > 0 && index.length > 0) {
    const primaryCandidate = report.candidates[0];
    const linked = primaryCandidate.evidence_ids
      .map((id) => v2IdByRawId.get(id))
      .filter((id): id is string => Boolean(id));
    if (linked.length > 0) {
      const firstEv = evidenceByV2Id.get(linked[0])!;
      causalChains.push({
        id: "causal-0001",
        observation: `${fmt(firstEv.t_s, 2)} 秒 · ${moduleZh(firstEv.module)}：${humanizeReportText(firstEv.title)}`,
        mechanism: "结合实时安全规约监测与多模块专项核验综合判定",
        possible_impact: `建议优先排查${moduleZh(primaryCandidate.module)}及其下游数据传递情况`,
        confidence: 0.78,
        evidence_ids: linked,
      });
    }
  }

  const recommendations: Recommendation[] = report.recommendations.map((rec, idx) => {
    const candidateEvIds =
      report.candidates[idx]?.evidence_ids
        .map((id) => v2IdByRawId.get(id))
        .filter((id): id is string => Boolean(id)) ??
      (index[0] ? [index[0].id] : []);
    return {
      id: `recommendation-${String(idx + 1).padStart(4, "0")}`,
      priority: idx === 0 && report.candidates.length > 0 ? "high" : "medium",
      action: report.candidates[idx]
        ? `优先排查${moduleZh(report.candidates[idx].module)}`
        : "补充日志数据复核",
      rationale: humanizeReportText(rec),
      evidence_ids: candidateEvIds,
    };
  });

  const metrics = report.trajectory_control?.metrics ?? {};
  const predErrMax = Math.max(
    metrics.prediction_error_3s_m?.max ?? 0,
    metrics.prediction_error_m?.max ?? 0,
  );
  const minClearance = metrics.clearance_m?.min ?? null;
  const predCount = report.evidence.filter((e) => e.module === "Prediction").length;
  const planCount = report.evidence.filter((e) => e.module === "Planning").length;
  const ctrlCount = report.evidence.filter((e) => e.module === "Control").length;
  const missingTopics = report.scene.missing_topics ?? [];

  const dataQuality: DataQualityFinding[] = [];
  if (missingTopics.length > 0) {
    dataQuality.push({
      code: "MISSING_TOPICS",
      severity: "warning",
      affected_modules: missingTopics,
      message: `缺少部分日志话题：${missingTopics.join("、")}`,
    });
  }

  const agentDiag = report.agent_diagnosis;
  const generation: GenerationMetadata =
    report.mode === "agent" && agentDiag?.status === "completed"
      ? {
          mode: "model-grounded",
          model: agentDiag.model,
          attempted: true,
          fallback_reason: null,
        }
      : {
          mode: "local-harness",
          model: null,
          attempted: false,
          fallback_reason: "disabled",
        };

  const defaultEv =
    index.find((item) => {
      const raw = evidenceByV2Id.get(item.id);
      return raw?.source === "prediction_error" || raw?.source === "prediction_output_integrity";
    }) ??
    index[0] ??
    null;

  const v2: ReportV2 = {
    meta: {
      schema_version: "2.0",
      scene_name: displayName || report.scene.display_name || report.scene.name,
      data_version: report.schema_version ?? "apollo-report-2.0",
      protected_facts_fingerprint: report.scene.record_sha256 ?? "0".repeat(64),
      generation,
    },
    analysis: {
      executive_summary: humanizeReportText(report.conclusion),
      risk_profile: {
        perception:
          predCount > 0 || predErrMax > 0
            ? clampScore(Math.max(predCount * 28, predErrMax * 2.2))
            : 12,
        motion:
          minClearance !== null
            ? clampScore(Math.max(10, 100 - minClearance * 18))
            : null,
        control: ctrlCount > 0 ? clampScore(45 + ctrlCount * 22) : 10,
        trajectory: planCount > 0 ? clampScore(40 + planCount * 22) : 14,
        data_quality: clampScore(100 - missingTopics.length * 16),
        overall:
          report.candidates.length > 0
            ? clampScore(52 + report.candidates.length * 18 + Math.min(20, report.evidence.length * 4))
            : 18,
        confidence:
          agentDiag?.confidence ?? (report.candidates.length > 0 ? 0.82 : 0.4),
      },
      priority_findings: findings,
      finding_explanations: findingExplanations,
      causal_chains: causalChains,
      causal_explanations: causalExplanations,
      recommendations,
      recommendation_rationales: [],
      analysis_notes: [],
    },
    evidence: {
      default_evidence_id: defaultEv?.id ?? null,
      timeline,
      index,
    },
    support: {
      data_quality: dataQuality,
      regression_tests: [],
      scene_overview: {
        duration_seconds: report.scene.duration_s ?? report.window.end_s,
        frame_count: report.trajectory_control?.sample_count ?? 0,
        peak_risk:
          report.candidates.length > 0 ? "high" : report.evidence.length > 0 ? "medium" : "low",
        high_risk_frames: report.evidence.length,
        medium_risk_frames: 0,
        control_conflict_frames: ctrlCount,
        max_speed_kmh: metrics.actual_speed_mps ? metrics.actual_speed_mps.max * 3.6 : null,
      },
      limitations: report.limitations.map((l) => humanizeReportText(l)),
    },
  };

  return { raw: report, v2, evidenceByV2Id, v2IdByRawId, historical };
}

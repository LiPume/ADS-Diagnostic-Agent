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
    const targetTag = item.target_id != null ? ` · 目标 #${item.target_id}` : "";
    const seqTag = item.seq != null ? ` · #${item.seq}` : "";
    return {
      id: v2Id,
      source: mapSource(item),
      provenance: item.source === "archived_stl" ? "real-derived" : "real",
      start_time: item.t_s,
      end_time: Math.min(report.window.end_s, item.t_s + 0.1),
      detail: `[${item.module}${seqTag}${targetTag}] ${item.title} — ${item.detail}`,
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
    return {
      id: `ep-${String(idx + 1).padStart(4, "0")}`,
      start_time: item.t_s,
      end_time: Math.min(report.window.end_s, item.t_s + 0.1),
      peak_time: item.t_s,
      risk: isHigh ? "high" : "medium",
      summary: `${item.module}${item.target_id != null ? ` · #${item.target_id}` : ""}：${item.title}`,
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
    findings.push({
      id: findingId,
      title: `${cand.module} 异常（${mappedIds.length} 条证据）`,
      summary: primaryEv ? primaryEv.detail : `检出 ${cand.module} 异常信号。`,
      severity: idx === 0 ? "high" : "medium",
      evidence_ids: mappedIds,
    });
    if (report.agent_diagnosis?.rationale && idx === 0) {
      findingExplanations.push({
        finding_id: findingId,
        interpretation: report.agent_diagnosis.rationale,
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
      title: `规约与上下文事件（${contextItems.length} 条）`,
      summary: firstRaw ? `${firstRaw.title}：${firstRaw.detail}` : "包含实时 STL 规约监测与上下文变化。",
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
        observation: `[${step.module}] ${step.observation}`,
        mechanism: step.stage,
        possible_impact: idx === agentSteps.length - 1 ? report.conclusion : "向下游模块传播影响",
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
        observation: `${firstEv.module} @ ${fmt(firstEv.t_s, 2)}s：${firstEv.title}`,
        mechanism: "结合实时 STL 监测与 6 项 HINT 诊断技能门控筛选",
        possible_impact: `优先核查 ${primaryCandidate.module} 及其下游输入头消费关系`,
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
      action: report.candidates[idx] ? `优先排查 ${report.candidates[idx].module}` : "补充数据复核",
      rationale: rec,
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
      message: `缺少话题：${missingTopics.join("、")}`,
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
      executive_summary: report.conclusion,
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
      limitations: report.limitations,
    },
  };

  return { raw: report, v2, evidenceByV2Id, v2IdByRawId, historical };
}

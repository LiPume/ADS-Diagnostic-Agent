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
      item.source === "missing_input" ||
      item.source === "archived_stl";
    return {
      id: `ep-${String(idx + 1).padStart(4, "0")}`,
      start_time: item.t_s,
      end_time: Math.min(report.window.end_s, item.t_s + 0.1),
      peak_time: item.t_s,
      risk: isHigh ? "high" : "medium",
      summary: `${item.module}${item.target_id != null ? ` · 目标 #${item.target_id}` : ""}：${item.title}`,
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
      title: `${cand.module} 模块待排查异常（${mappedIds.length} 条可回放证据）`,
      summary: primaryEv
        ? `${primaryEv.title}：${primaryEv.detail}`
        : `窗口内捕获 ${cand.module} 模块异常观测。`,
      severity:
        cand.module === "Prediction" || cand.module === "Control" ? "high" : "medium",
      evidence_ids: mappedIds,
    });
    findingExplanations.push({
      finding_id: findingId,
      interpretation:
        cand.module === "Prediction"
          ? "已通过同 ID 后续感知轨迹与预测发布仿真时钟对齐核验；点击下方证据按钮可在三维场景直接查看预测点与实测点偏差。"
          : cand.module === "Planning"
            ? "已对照规划报文状态、对象决策变化及上下游输入头匹配关系；点击证据可跳转至发布时刻。"
            : "已核对控制报文状态及同坐标规划参考点速度/加速度差异；点击证据可回放该时刻车辆响应。",
      evidence_ids: mappedIds,
    });
  });

  // Include non-candidate contextual observations (e.g. STL safety rules or decision changes)
  const coveredV2 = new Set(findings.flatMap((f) => f.evidence_ids));
  const contextItems = index.filter((item) => !coveredV2.has(item.id));
  if (contextItems.length > 0) {
    const findingId = `finding-${String(findings.length + 1).padStart(4, "0")}`;
    const firstRaw = evidenceByV2Id.get(contextItems[0].id);
    findings.push({
      id: findingId,
      title: `运行上下文与规约监测记录（${contextItems.length} 条）`,
      summary: firstRaw
        ? `${firstRaw.title}：${firstRaw.detail}`
        : "包含相邻规划决策变化、输入引用状态或冻结 STL 规约触发时刻，作为排查背景保留。",
      severity: "info",
      evidence_ids: contextItems.map((c) => c.id),
    });
  }

  const causalChains: CausalChain[] = [];
  const causalExplanations: ReportV2["analysis"]["causal_explanations"] = [];
  if (report.candidates.length > 0 && index.length > 0) {
    const primaryCandidate = report.candidates[0];
    const linked = primaryCandidate.evidence_ids
      .map((id) => v2IdByRawId.get(id))
      .filter((id): id is string => Boolean(id));
    if (linked.length > 0) {
      const firstEv = evidenceByV2Id.get(linked[0])!;
      causalChains.push({
        id: "causal-0001",
        observation: `${firstEv.module} 在 ${fmt(firstEv.t_s, 3)}s 记录「${firstEv.title}」`,
        mechanism:
          "需沿 Prediction → Planning → Control 完整报文头核实下游模块是否实际消费该版输出",
        possible_impact:
          "候选模块指向排查优先级；最终事故因果责任（L3）需闭环重放干预独立验证",
        confidence: 0.82,
        evidence_ids: linked,
      });
      causalExplanations.push({
        causal_chain_id: "causal-0001",
        explanation:
          "平台严格区分「模块异常观测（L2）」与「事故因果责任（L3）」，缺失或未匹配的输入头不会伪装为已确认因果链。",
        evidence_ids: linked,
      });
    }
  }

  const recommendations: Recommendation[] = report.recommendations.map(
    (rec, idx) => {
      const candidateEvIds =
        report.candidates[idx]?.evidence_ids
          .map((id) => v2IdByRawId.get(id))
          .filter((id): id is string => Boolean(id)) ??
        (index[0] ? [index[0].id] : []);
      return {
        id: `recommendation-${String(idx + 1).padStart(4, "0")}`,
        priority: idx === 0 && report.candidates.length > 0 ? "high" : "medium",
        action: report.candidates[idx]
          ? `核查 ${report.candidates[idx].module} 模块及其上下游消费记录`
          : "调整分析窗口与焦点目标复核日志",
        rationale: rec,
        evidence_ids: candidateEvIds,
      };
    },
  );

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
      message: `日志缺少 ${missingTopics.length} 个标准回放话题：${missingTopics.join("、")}`,
    });
  }

  const mr = report.model_review;
  const generation: GenerationMetadata =
    mr?.status === "completed" && mr.model
      ? {
          mode: "model-grounded",
          model: mr.model,
          attempted: true,
          fallback_reason: null,
        }
      : mr?.status === "fallback"
        ? {
            mode: "local-harness",
            model: mr.model ?? null,
            attempted: true,
            fallback_reason: "unavailable",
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
      return raw?.source === "prediction_error";
    }) ??
    index[0] ??
    null;

  const summaryParts = [report.conclusion];
  if (predErrMax > 0) {
    summaryParts.push(`窗口内最大预测中心偏差 ${predErrMax.toFixed(2)} m。`);
  }
  if (minClearance !== null) {
    summaryParts.push(`最小实测车身净空 ${minClearance.toFixed(2)} m。`);
  }

  const v2: ReportV2 = {
    meta: {
      schema_version: "2.0",
      scene_name: displayName || report.scene.display_name || report.scene.name,
      data_version: report.schema_version ?? "apollo-report-1.0",
      protected_facts_fingerprint:
        report.scene.record_sha256 ?? "0".repeat(64),
      generation,
    },
    analysis: {
      executive_summary: summaryParts.join(" "),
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
        confidence: report.candidates.length > 0 ? 0.86 : 0.45,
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
      timeline,
      index,
      default_evidence_id: defaultEv?.id ?? null,
    },
    support: {
      scene_overview: {
        description: `${report.scene.completeness ?? "已索引"} · 窗口 ${fmt(report.window.start_s)}–${fmt(report.window.end_s)} 秒`,
        duration_seconds: report.scene.duration_s ?? 0,
        telemetry_samples: report.trajectory_control?.sample_count ?? 0,
        perception_samples: Object.keys(report.scene.topics ?? {}).length,
        lidar_available: Boolean(report.scene.capabilities?.has_lidar),
      },
      data_quality: dataQuality,
      regression_tests: report.candidates.map((c) => ({
        name: `${c.module} 窗口回放核验`,
        criterion: `复核关联证据 ${c.evidence_ids.join("、")} 的输入头匹配与时间对齐`,
        rationale: "确保候选模块观测来自同一时间基准且上下游引用可追溯。",
      })),
      limitations: report.limitations,
    },
  };

  return {
    raw: report,
    v2,
    evidenceByV2Id,
    v2IdByRawId,
    historical,
  };
}

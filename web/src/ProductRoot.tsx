import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PointerEvent, WheelEvent } from "react";
import {
  LocateFixed,
  Minus,
  Plus,
  History as HistoryIcon,
  Upload,
  ScanEye,
  Compass,
} from "lucide-react";
import {
  clearMapCanvasBitmap,
  DEFAULT_MAP_VIEWPORT,
  interpolatePerceptionFrame,
  loadOptionalLidarIndex,
  ProjectSite,
  resolveLidarDisplayState,
  resolveLidarRequestCandidate,
  resolveLidarRequestKey,
  resolveLidarSource,
  resolveReplayTime,
  shouldAcceptDiagnosisResponse,
  useMapCanvas,
  type DatasetMeta,
  type DiagnosisRequestOwner,
  type DiagnosisResult,
  type MapViewport,
  type OwnedLidarIndex,
  type PerceptionFrame,
  type TelemetryFrame,
} from "../App";
import { LazyLidarBev, preloadLidarBev } from "../LazyLidarBev";
import type { LidarHistoryCloud } from "../LidarBev";
import {
  findLidarFrameIndexAtOrBefore,
  LidarFrameCache,
  LidarFrameSequencer,
  selectLidarFrameWindow,
  type LidarFrameIndex,
} from "../lidar";
import { RiskEventsList } from "../RiskEventsPanel";
import { deriveRiskEvents, type RiskEvent } from "../risk-events";
import TerrainBackdrop from "../TerrainBackdrop";
import type { ShowcaseTerrainPreset } from "../terrain-presets";
import {
  ViewTransitionStage,
  type ViewTransitionPhase,
} from "../ViewTransitionStage";
import { CockpitExperience } from "../cockpit/CockpitExperience";
import { sceneDisplayName } from "../cockpit/scene-labels";
import type { CockpitScreen, SceneManifestEntry } from "../cockpit/types";
import { DiagnosisProgress } from "../features/diagnosis/DiagnosisProgress";
import type { ReportV2 } from "../features/diagnosis/contracts";
import { useDiagnosisRun } from "../features/diagnosis/useDiagnosisRun";
import { RoadFrameDiagnosis } from "./RoadFrameDiagnosis";
import { UnifiedReportArchive } from "./UnifiedReportArchive";
import {
  PersistentApolloStage,
  DEFAULT_TRAJECTORY_LAYERS,
  type CameraMode,
  type TrajectoryLayers,
} from "./ApolloThreeStage";
import {
  ApolloChartAndCaliperPanel,
  ApolloDiagnosisActionPanel,
  ApolloEventHistoryPanel,
  ApolloModuleEvidencePanel,
  ApolloRawDetailsModal,
  ApolloReportExportButton,
  ApolloReportSummaryStrip,
  type ApolloChartTab,
  type ApolloModuleTab,
} from "./ApolloCockpitPanels";
import { CaseCredits } from "./CaseCredits";
import { ModelSettingsModal, ModelStatusPill } from "./ModelSettingsModal";
import { EvidenceChainGraph, type ModuleNodeId } from "./EvidenceChainGraph";
import { renderScenePreview } from "./Plots";
import {
  UnifiedTimeline,
  apolloEventsToMarkers,
  type EventModuleFilter,
} from "./UnifiedTimeline";
import { adaptApolloReportToV2, type AdaptedApolloReport } from "./reportAdapter";
import {
  API_BASE,
  WS_BASE,
  fmt,
  formatSpeed,
  isAnomaly,
  request,
  scenePath,
  useJob,
  useResource,
  type Analysis,
  type ApolloEnvironment,
  type Event,
  type Evidence,
  type Frame,
  type History,
  type ModelConfigSnapshot,
  type N,
  type PinnedPrediction,
  type Report,
  type Scene,
  type SceneFilter,
  type VisualizationCapabilities,
} from "./data";
import "../cockpit/cockpit.css";
import "./product.css";

type RiskLevel = "low" | "medium" | "high" | "unknown";
type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error";
type LidarStatus = "loading" | "unavailable" | "ready" | "error";

const LEGACY_ROAD_SCENE: SceneManifestEntry = {
  id: "default",
  label: "城市路口侧向超车",
  videoFile: "/sample.mp4",
  telemetryFile: "/telemetry.json",
  perceptionFile: "/perception.json",
  metadataFile: "/dataset-meta.json",
  sourceKind: "nuscenes",
  category: "real_road",
};

const RISK_TEXT: Record<RiskLevel, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
  unknown: "未知",
};

const clampMapZoom = (z: number) => Math.min(2.6, Math.max(0.55, z));
const formatNum = (v: number, digits = 1) =>
  Number.isFinite(v) ? v.toFixed(digits) : "--";
const riskScore = (r: RiskLevel) =>
  r === "high" ? 3 : r === "medium" ? 2 : r === "low" ? 1 : 0;

function deriveRoadRisk(
  frame: TelemetryFrame | null,
  perception: PerceptionFrame | null,
): RiskLevel {
  if (!frame) return "unknown";
  const topObj = perception?.objects.reduce<RiskLevel>(
    (acc, o) => (riskScore(o.risk) > riskScore(acc) ? o.risk : acc),
    "low",
  );
  if (topObj === "high") return "high";
  if (frame.brake > 0.4 && frame.throttle > 0.2) return "high";
  if (frame.speedKmh > 30 && frame.scene.includes("行人")) return "high";
  if (topObj === "medium" || (Math.abs(frame.steering) > 0.45 && frame.speedKmh > 35)) {
    return "medium";
  }
  return "low";
}

function resolveLidarFrameUrl(indexFile: string, frameFile: string): string {
  return new URL(frameFile, new URL(indexFile, window.location.origin)).toString();
}

const cloudDemo = import.meta.env.VITE_DRIVEGUARD_DEMO === "1";

export default function ProductRoot() {
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialSourceParam = initialParams.get("source");
  const initialSceneParam = initialParams.get("scene");
  const openDirectly = Boolean(
    cloudDemo ||
    initialSourceParam === "nuscenes" ||
      initialSourceParam === "apollo" ||
      initialSceneParam ||
      initialParams.get("cockpit") === "1",
  );

  // --- Showcase <-> Cockpit transition ---
  const [viewPhase, setViewPhase] = useState<ViewTransitionPhase>(
    openDirectly ? "cockpit" : "site",
  );
  const [terrainPreset, setTerrainPreset] = useState<ShowcaseTerrainPreset>("hidden");
  const showcaseOpeningPlayedRef = useRef(openDirectly);
  const showcaseRootRef = useRef<HTMLElement | null>(null);
  const showcaseScrollTopRef = useRef(0);
  const returnTargetRef = useRef<"showcase" | "contact">("showcase");
  const [cockpitScreen, setCockpitScreen] = useState<CockpitScreen>("entry");
  const [navigateRequest, setNavigateRequest] = useState<{
    screen: CockpitScreen;
    version: number;
  } | null>(null);

  const requestCockpitScreen = useCallback((screen: CockpitScreen) => {
    setNavigateRequest((prev) => ({ screen, version: (prev?.version ?? 0) + 1 }));
  }, []);

  const handleOpenDemo = useCallback(() => {
    if (viewPhase !== "site") return;
    void preloadLidarBev();
    showcaseScrollTopRef.current = showcaseRootRef.current?.scrollTop ?? 0;
    showcaseOpeningPlayedRef.current = true;
    setCockpitScreen("entry");
    setTerrainPreset("hidden");
    returnTargetRef.current = "showcase";
    setViewPhase("entering");
  }, [viewPhase]);

  const handleReturnSite = useCallback(
    (target: "showcase" | "contact" = "showcase") => {
      if (viewPhase !== "cockpit") return;
      returnTargetRef.current = target;
      setViewPhase("exiting");
    },
    [viewPhase],
  );

  const handleTransitionComplete = useCallback((phase: ViewTransitionPhase) => {
    if (phase === "entering") {
      setViewPhase("cockpit");
      return;
    }
    if (phase === "exiting") {
      setCockpitScreen("entry");
      setTerrainPreset("hidden");
      setViewPhase("site");
      if (returnTargetRef.current === "contact") {
        window.setTimeout(
          () =>
            document
              .getElementById("contact")
              ?.scrollIntoView({ behavior: "smooth", block: "start" }),
          0,
        );
      }
    }
  }, []);

  useEffect(() => {
    if (viewPhase !== "cockpit") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open]")
      ) {
        handleReturnSite();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleReturnSite, viewPhase]);

  // --- Unified Scene Catalog (nuScenes + built-in Apollo examples + user imports) ---
  const [catalogRevision, bumpCatalogRevision] = useState(0);
  const [modelConfigRevision, bumpModelConfigRevision] = useState(0);
  const [modelSnapshotOverride, setModelSnapshotOverride] =
    useState<ModelConfigSnapshot | null>(null);
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab: "model" | "usage" | "system";
  }>({ open: false, tab: "model" });

  const [roadManifestScenes, setRoadManifestScenes] = useState<SceneManifestEntry[]>(cloudDemo ? [] : [LEGACY_ROAD_SCENE]);
  const [dataVersion, setDataVersion] = useState("manifest-v1");
  const apiCatalog = useResource<{ scenes: Scene[] }>("scenes", catalogRevision);
  const modelConfigRes = useResource<ModelConfigSnapshot>(
    "model-config",
    modelConfigRevision,
  );
  const modelSnapshot = modelSnapshotOverride ?? modelConfigRes?.value ?? null;

  useEffect(() => {
    if (modelConfigRes?.value) {
      setModelSnapshotOverride(null);
    }
  }, [modelConfigRes?.value]);

  const [sceneFilter, setSceneFilter] = useState<SceneFilter>("all");
  const [selectedSceneId, setSelectedSceneId] = useState<string>(
    initialSceneParam ||
      (initialSourceParam === "apollo" ? "scene03" : LEGACY_ROAD_SCENE.id),
  );
  const selectedSceneIdRef = useRef(selectedSceneId);
  selectedSceneIdRef.current = selectedSceneId;

  // Fetch static nuScenes manifest (/scenes.json)
  useEffect(() => {
    let active = true;
    fetch("/scenes.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((manifest: { version: number; defaultSceneId?: string; scenes: SceneManifestEntry[] }) => {
        if (!active || !manifest.scenes?.length) return;
        const mapped: SceneManifestEntry[] = manifest.scenes.map((s) => ({
          ...s,
          ...(cloudDemo ? Object.fromEntries(Object.entries(s)
            .filter(([key, value]) => key.endsWith("File") && typeof value === "string")
            .map(([key, value]) => [key, import.meta.env.BASE_URL + String(value).replace(/^\//, "")])) : {}),
          sourceKind: "nuscenes",
          category: "real_road",
        }));
        setRoadManifestScenes(mapped);
        setDataVersion(`manifest-v${manifest.version}`);
        if (!initialSceneParam && initialSourceParam !== "apollo") {
          const def =
            mapped.find((s) => s.id === manifest.defaultSceneId) ?? mapped[0];
          if (def) setSelectedSceneId(def.id);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [initialSceneParam, initialSourceParam]);

  // Merge road manifest entries with Apollo catalog entries into unified SceneManifestEntry[]
  const allUnifiedScenes = useMemo<SceneManifestEntry[]>(() => {
    const apiScenes = apiCatalog?.value?.scenes ?? [];
    const roadById = new Map(
      apiScenes.filter((s) => s.source === "nuscenes").map((s) => [s.id, s]),
    );
    const roadEntries: SceneManifestEntry[] = roadManifestScenes.map((s) => {
      const info = roadById.get(s.id);
      const hasChineseDesc = Boolean(s.description && /[\u4e00-\u9fff]/.test(s.description));
      return {
        ...s,
        sourceKind: "nuscenes",
        category: "real_road",
        durationS: info?.duration_s ?? null,
        reportCount: info?.diagnosis_count ?? 0,
        subtitle: hasChineseDesc
          ? s.description
          : info?.duration_s
            ? `真实道路采集 · ${info.duration_s.toFixed(1)}s`
            : "真实道路前视与点云同步",
      };
    });
    const apolloEntries: SceneManifestEntry[] = apiScenes
      .filter((s) => s.source === "apollo")
      .map((s) => ({
        id: s.id,
        label: s.display_name || s.name,
        apolloLabel: s.display_name || s.name,
        description: s.description,
        durationS: s.duration_s ?? null,
        reportCount: s.diagnosis_count ?? 0,
        subtitle:
          s.description ||
          `${fmt(s.duration_s, 1)}s · ${s.map_label ?? "局部三维重建"}`,
        videoFile: "",
        telemetryFile: "",
        perceptionFile: "",
        sourceKind: "apollo",
        category: s.category ?? (s.id.startsWith("import-") ? "user_import" : "sim_fault"),
      }));
    // Put user-imported logs right at the top when present so users find their own files immediately
    const userImports = apolloEntries.filter((e) => e.category === "user_import");
    const builtInApollo = apolloEntries.filter((e) => e.category !== "user_import");
    return [...userImports, ...builtInApollo, ...roadEntries];
  }, [apiCatalog?.value?.scenes, roadManifestScenes]);

  const filteredScenes = useMemo(() => {
    if (sceneFilter === "all") return allUnifiedScenes;
    const list = allUnifiedScenes.filter((s) => s.category === sceneFilter);
    // Keep currently active scene selectable if user filters away transiently
    return list;
  }, [allUnifiedScenes, sceneFilter]);

  const displayedScenes = useMemo(() => {
    if (cloudDemo) return filteredScenes;
    if (filteredScenes.some((s) => s.id === selectedSceneId)) return filteredScenes;
    const active = allUnifiedScenes.find((s) => s.id === selectedSceneId);
    return active ? [active, ...filteredScenes] : filteredScenes;
  }, [allUnifiedScenes, filteredScenes, selectedSceneId]);

  const selectedEntry = useMemo(
    () =>
      allUnifiedScenes.find((s) => s.id === selectedSceneId) ??
      (cloudDemo ? allUnifiedScenes.find(scene => scene.category !== "user_import") : undefined) ??
      allUnifiedScenes[0] ??
      (cloudDemo ? {...LEGACY_ROAD_SCENE, id: "", label: "等待加载场景目录", videoFile: ""} : LEGACY_ROAD_SCENE),
    [allUnifiedScenes, selectedSceneId],
  );

  const isApollo =
    selectedEntry.sourceKind === "apollo" ||
    selectedEntry.id.startsWith("scene0") ||
    selectedEntry.id.startsWith("scene1") ||
    selectedEntry.id.startsWith("import-");

  const apolloCatalogMeta = useMemo(
    () =>
      apiCatalog?.value?.scenes.find(
        (s) => s.id === selectedEntry.id && s.source === "apollo",
      ),
    [apiCatalog?.value?.scenes, selectedEntry.id],
  );

  // Sync URL query cleanly on scene change (no page reload, unified single app!)
  useEffect(() => {
    if (viewPhase === "site" || !selectedEntry.id) return;
    if (initialSceneParam && selectedSceneId === initialSceneParam && selectedEntry.id !== initialSceneParam) return;
    const u = new URL(window.location.href);
    u.searchParams.set("scene", selectedEntry.id);
    u.searchParams.set("source", isApollo ? "apollo" : "nuscenes");
    window.history.replaceState(null, "", u);
  }, [isApollo, selectedEntry.id, viewPhase]);

  // --- Record Import Job (inside unified SceneEntryScreen!) ---
  const importJob = useJob<{ scene_id: string }>();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const handledImportRef = useRef("");

  useEffect(() => {
    const newId = importJob.job?.report?.scene_id;
    if (
      importJob.job?.stage === "complete" &&
      newId &&
      handledImportRef.current !== importJob.job.jobId
    ) {
      handledImportRef.current = importJob.job.jobId;
      bumpCatalogRevision((v) => v + 1);
      setSceneFilter("all");
      setSelectedSceneId(newId);
    }
  }, [importJob.job]);

  const [scenePreviews, setScenePreviews] = useState<Record<string, string>>({});
  const previewsRef = useRef(scenePreviews);
  previewsRef.current = scenePreviews;
  const [assetRevision, bumpAssetRevision] = useState(0);
  // Each thumbnail retains only a tiny raster, never a scene's complete map and tracks.
  useEffect(() => {
    if (viewPhase === "site" || cockpitScreen !== "entry") return;
    const controller = new AbortController();
    const load = async () => {
      for (const entry of displayedScenes) {
        if (controller.signal.aborted) break;
        if (entry.sourceKind !== "apollo" || entry.id === selectedEntry.id || entry.id in previewsRef.current) continue;
        try {
          const env = await request<ApolloEnvironment>(scenePath(entry.id) + "/environment", { signal: controller.signal });
          if (controller.signal.aborted) break;
          const thumbnail = renderScenePreview(env);
          setScenePreviews((prev) => ({ ...prev, [entry.id]: thumbnail }));
        } catch { /* The scene remains selectable if its preview fails. */ }
      }
    };
    void load();
    return () => controller.abort();
  }, [cockpitScreen, displayedScenes, selectedEntry.id, viewPhase]);

  // =========================================================================
  // A. NUSCENES REAL-ROAD STATE & PLAYBACK
  // =========================================================================
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const roadRafRef = useRef<number | null>(null);
  const publishedRoadTimeRef = useRef(0);
  const mapCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapDragStartRef = useRef<{
    x: number;
    y: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const roadLoadAbortRef = useRef<AbortController | null>(null);
  const lidarAbortRef = useRef<AbortController | null>(null);
  const lidarSequencerRef = useRef(new LidarFrameSequencer());
  const renderedLidarFrameRef = useRef<LidarFrameIndex | null>(null);
  const sceneGenRef = useRef(0);
  const diagReqGenRef = useRef(0);
  const socketGenRef = useRef(0);
  const pendingWsDiagRef = useRef<DiagnosisRequestOwner | null>(null);

  const [telemetry, setTelemetry] = useState<TelemetryFrame[]>([]);
  const [perception, setPerception] = useState<PerceptionFrame[]>([]);
  const [, setDatasetMeta] = useState<DatasetMeta | null>(null);
  const [roadTime, setRoadTime] = useState(0);
  const [roadPlaying, setRoadPlaying] = useState(true);
  const [roadRate, setRoadRate] = useState(1);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [wsDiagnosing, setWsDiagnosing] = useState(false);
  const [wsDiagnosis, setWsDiagnosis] = useState<DiagnosisResult | null>(null);
  const [roadSceneLoading, setRoadSceneLoading] = useState(false);
  const [roadError, setRoadError] = useState<string | null>(null);
  const [roadSceneError, setRoadSceneError] = useState<string | null>(null);
  const [mapViewport, setMapViewport] = useState<MapViewport>(DEFAULT_MAP_VIEWPORT);

  const [ownedLidarIndex, setOwnedLidarIndex] = useState<OwnedLidarIndex | null>(null);
  const [lidarStatus, setLidarStatus] = useState<LidarStatus>("loading");
  const [lidarError, setLidarError] = useState<string | null>(null);
  const [lidarCache] = useState(() => new LidarFrameCache(32));
  const [currentPointCloud, setCurrentPointCloud] = useState<Float32Array | null>(null);
  const [lidarHistory, setLidarHistory] = useState<LidarHistoryCloud[]>([]);
  const [renderedLidarFrame, setRenderedLidarFrame] =
    useState<LidarFrameIndex | null>(null);

  const roadDiagnosisRun = useDiagnosisRun({
    apiUrl: API_BASE,
    sceneKey: isApollo ? LEGACY_ROAD_SCENE.id : selectedEntry.id,
    sceneName: isApollo ? LEGACY_ROAD_SCENE.label : selectedEntry.label,
    dataVersion,
  });
  const [archivedRoadReport, setArchivedRoadReport] = useState<ReportV2 | null>(null);

  // Connect WebSocket for nuScenes current-frame diagnosis
  const connectSocket = useCallback(() => {
    if (socketRef.current && socketRef.current.readyState <= WebSocket.OPEN) {
      return;
    }
    setConnectionStatus("connecting");
    const socket = new WebSocket(WS_BASE);
    const socketGen = ++socketGenRef.current;
    socketRef.current = socket;

    socket.onopen = () => {
      if (socketRef.current !== socket) return;
      setConnectionStatus("connected");
      setRoadError(null);
    };
    socket.onmessage = (ev) => {
      if (
        !shouldAcceptDiagnosisResponse(
          pendingWsDiagRef.current,
          sceneGenRef.current,
          diagReqGenRef.current,
          socketGen,
        )
      )
        return;
      pendingWsDiagRef.current = null;
      try {
        const response = JSON.parse(ev.data);
        setWsDiagnosis(response.error ? null : response as DiagnosisResult);
        setRoadError(response.error ? String(response.error) : null);
      } catch {
        setRoadError("后端返回的数据不是合法 JSON。");
      } finally {
        setWsDiagnosing(false);
      }
    };
    socket.onerror = () => {
      if (socketRef.current !== socket) return;
      pendingWsDiagRef.current = null;
      setConnectionStatus("error");
      setWsDiagnosing(false);
    };
    socket.onclose = () => {
      if (socketRef.current && socketRef.current !== socket) return;
      if (socketRef.current === socket) socketRef.current = null;
      pendingWsDiagRef.current = null;
      setConnectionStatus("disconnected");
      setWsDiagnosing(false);
      if (reconnectTimerRef.current === null) {
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          connectSocket();
        }, 2000);
      }
    };
  }, []);

  useEffect(() => {
    const t = window.setTimeout(connectSocket, 0);
    return () => {
      window.clearTimeout(t);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const s = socketRef.current;
      socketRef.current = null;
      if (s) {
        s.onmessage = null;
        s.onclose = null;
        s.close();
      }
    };
  }, [connectSocket]);

  // Load nuScenes bundle whenever a nuScenes scene is active
  useEffect(() => {
    if (isApollo || !selectedEntry.id) return;
    clearMapCanvasBitmap(mapCanvasRef.current);
    setTelemetry([]);
    setPerception([]);
    setDatasetMeta(null);
    setMapViewport(DEFAULT_MAP_VIEWPORT);
    setArchivedRoadReport(null);

    roadLoadAbortRef.current?.abort();
    const controller = new AbortController();
    roadLoadAbortRef.current = controller;
    const gen = ++sceneGenRef.current;
    const owns = () => !controller.signal.aborted && sceneGenRef.current === gen;

    lidarAbortRef.current?.abort();
    const lidarController = new AbortController();
    lidarAbortRef.current = lidarController;
    lidarSequencerRef.current.reset();
    renderedLidarFrameRef.current = null;
    const lidarSource = resolveLidarSource(selectedEntry);

    setRoadSceneLoading(true);
    setWsDiagnosis(null);
    setRoadError(null);
    setRoadSceneError(null);
    publishedRoadTimeRef.current = 0;
    setRoadTime(0);
    lidarCache.clear();
    setOwnedLidarIndex(null);
    setCurrentPointCloud(null);
    setLidarHistory([]);
    setRenderedLidarFrame(null);
    setLidarStatus(lidarSource ? "loading" : "unavailable");
    setLidarError(null);

    Promise.all([
      fetch(selectedEntry.telemetryFile, { signal: controller.signal }).then((r) => {
        if (!r.ok) throw new Error(`telemetry HTTP ${r.status}`);
        return r.json() as Promise<TelemetryFrame[]>;
      }),
      fetch(selectedEntry.perceptionFile, { signal: controller.signal }).then((r) => {
        if (!r.ok) throw new Error(`perception HTTP ${r.status}`);
        return r.json() as Promise<PerceptionFrame[]>;
      }),
      selectedEntry.metadataFile
        ? fetch(selectedEntry.metadataFile, { signal: controller.signal }).then((r) =>
            r.ok ? (r.json() as Promise<DatasetMeta>) : null,
          )
        : Promise.resolve(null),
    ])
      .then(([nextTel, nextPerc, nextMeta]) => {
        if (!owns()) return;
        setTelemetry(nextTel);
        setPerception(nextPerc);
        setDatasetMeta(nextMeta);
      })
      .catch((err: unknown) => {
        if (owns()) {
          setRoadSceneError(
            `读取场景“${selectedEntry.label}”失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })
      .finally(() => {
        if (owns()) setRoadSceneLoading(false);
      });

    if (lidarSource) {
      loadOptionalLidarIndex(lidarSource, controller.signal).then(
        ({ index, errorMessage }) => {
          if (!owns()) return;
          setOwnedLidarIndex(index ? { sceneId: selectedEntry.id, index } : null);
          if (errorMessage) {
            setLidarStatus("error");
            setLidarError(errorMessage);
          } else {
            setLidarStatus("loading");
          }
        },
      );
    }

    return () => {
      controller.abort();
      lidarController.abort();
    };
  }, [isApollo, lidarCache, selectedEntry]);

  // Sync road video clock
  useEffect(() => {
    if (isApollo) return;
    const tick = () => {
      const video = videoRef.current;
      const t = video?.currentTime ?? 0;
      if (
        Number.isFinite(t) &&
        (Math.abs(t - publishedRoadTimeRef.current) >= 1 / 30 ||
          t < publishedRoadTimeRef.current)
      ) {
        publishedRoadTimeRef.current = t;
        setRoadTime(t);
      }
      if (video) {
        setRoadPlaying(!video.paused);
      }
      roadRafRef.current = window.requestAnimationFrame(tick);
    };
    roadRafRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (roadRafRef.current !== null) window.cancelAnimationFrame(roadRafRef.current);
    };
  }, [isApollo]);

  const currentRoadTelemetry = useMemo(() => {
    if (!telemetry.length) return null;
    return telemetry.reduce((best, f) =>
      Math.abs(f.time - roadTime) < Math.abs(best.time - roadTime) ? f : best,
    );
  }, [roadTime, telemetry]);

  const currentRoadPerception = useMemo(
    () => interpolatePerceptionFrame(perception, roadTime),
    [perception, roadTime],
  );

  // Stream LiDAR point clouds for nuScenes
  const lidarCandidate = useMemo(
    () =>
      isApollo
        ? null
        : resolveLidarRequestCandidate(selectedEntry.id, ownedLidarIndex, roadTime),
    [isApollo, ownedLidarIndex, roadTime, selectedEntry.id],
  );

  useEffect(() => {
    if (isApollo) return;
    const lidarSource = resolveLidarSource(selectedEntry);
    const sig = lidarAbortRef.current?.signal;
    const lidarIndex =
      ownedLidarIndex?.sceneId === selectedEntry.id ? ownedLidarIndex.index : null;
    if (
      !lidarIndex ||
      !lidarSource ||
      !lidarCandidate ||
      !sig ||
      lidarIndex.frames.length === 0
    ) {
      return;
    }
    const currentIndex = findLidarFrameIndexAtOrBefore(lidarIndex, roadTime);
    if (currentIndex < 0) return;
    const seq = lidarSequencerRef.current;
    seq.setTarget(currentIndex);
    const nextIdx = seq.next();
    if (nextIdx === null) return;
    const nextFrame = lidarIndex.frames[nextIdx];
    const historyFrames = selectLidarFrameWindow(lidarIndex, nextIdx, 2, 0).slice(0, -1);

    void lidarCache
      .load(resolveLidarFrameUrl(lidarSource, nextFrame.file), sig)
      .then((cloud) => {
        if (sig.aborted || seq.next() !== nextIdx) return;
        seq.markPresented(nextIdx);
        renderedLidarFrameRef.current = nextFrame;
        setCurrentPointCloud(cloud);
        setRenderedLidarFrame(nextFrame);
        setLidarStatus("ready");
        setLidarError(null);

        void Promise.allSettled(
          historyFrames.map((f) =>
            lidarCache.load(resolveLidarFrameUrl(lidarSource, f.file), sig),
          ),
        ).then((results) => {
          if (sig.aborted || renderedLidarFrameRef.current !== nextFrame) return;
          const curPose = perception.reduce<PerceptionFrame | null>(
            (b, f) =>
              !b || Math.abs(f.time - nextFrame.time) < Math.abs(b.time - nextFrame.time)
                ? f
                : b,
            null,
          )?.ego;
          const hist = results.flatMap((res, i): LidarHistoryCloud[] => {
            if (res.status === "rejected" || !curPose) return [];
            const srcFrame = historyFrames[i];
            const srcPose = perception.reduce<PerceptionFrame | null>(
              (b, f) =>
                !b || Math.abs(f.time - srcFrame.time) < Math.abs(b.time - srcFrame.time)
                  ? f
                  : b,
              null,
            )?.ego;
            if (!srcPose) return [];
            const dx = srcPose.x - curPose.x;
            const dy = srcPose.y - curPose.y;
            const c = Math.cos(curPose.yaw);
            const s = Math.sin(curPose.yaw);
            return [
              {
                points: res.value,
                forward: c * dx + s * dy,
                left: -s * dx + c * dy,
                headingDelta: srcPose.yaw - curPose.yaw,
              },
            ];
          });
          setLidarHistory(hist);
        });
      })
      .catch((err: unknown) => {
        if (sig.aborted) return;
        setLidarStatus("error");
        setLidarError(err instanceof Error ? err.message : String(err));
      });
  }, [
    isApollo,
    lidarCache,
    lidarCandidate,
    ownedLidarIndex,
    perception,
    roadTime,
    selectedEntry,
  ]);

  useMapCanvas(
    perception,
    currentRoadPerception,
    mapCanvasRef,
    mapViewport,
    viewPhase !== "site" && !isApollo && cockpitScreen !== "entry",
    cockpitScreen,
  );

  const roadRiskEvents = useMemo(
    () => deriveRiskEvents(telemetry, perception),
    [perception, telemetry],
  );
  const completedRoadEvents = useMemo(
    () => roadRiskEvents.filter((e) => e.endTime <= roadTime + 0.05),
    [roadRiskEvents, roadTime],
  );

  const seekRoad = useCallback((time: number, ev?: RiskEvent) => {
    const t = resolveReplayTime(ev ?? { seekTime: time });
    const v = videoRef.current;
    if (v) {
      v.currentTime = t;
    }
    publishedRoadTimeRef.current = t;
    setRoadTime(t);
  }, []);

  const handleRoadWsDiagnose = useCallback(() => {
    if (!currentRoadTelemetry) {
      setRoadError("当前没有可发送的车辆状态。");
      return;
    }
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setRoadError("后端 WebSocket 尚未连接。");
      connectSocket();
      return;
    }
    pendingWsDiagRef.current = {
      sceneGeneration: sceneGenRef.current,
      requestGeneration: ++diagReqGenRef.current,
      socketGeneration: socketGenRef.current,
    };
    setWsDiagnosis(null);
    setWsDiagnosing(true);
    setRoadError(null);
    const hi =
      currentRoadPerception?.objects.filter((o) => o.risk === "high").length ?? 0;
    const med =
      currentRoadPerception?.objects.filter((o) => o.risk === "medium").length ?? 0;
    socket.send(
      JSON.stringify({
        type: "diagnose",
        frame: {
          ...currentRoadTelemetry,
          perceptionSummary: {
            objectCount: currentRoadPerception?.objects.length ?? 0,
            highRiskObjects: hi,
            mediumRiskObjects: med,
          },
        },
      }),
    );
  }, [connectSocket, currentRoadPerception, currentRoadTelemetry]);

  // =========================================================================
  // B. APOLLO RECORD 3D RECONSTRUCTION, ANALYSIS & DIAGNOSIS STATE
  // =========================================================================
  const apolloSceneInfo = useResource<Scene>(
    isApollo ? scenePath(selectedEntry.id) : null,
    catalogRevision,
  );
  const apolloEnvRes = useResource<ApolloEnvironment>(
    isApollo ? scenePath(selectedEntry.id) + "/environment" : null,
    assetRevision,
  );
  const apolloEnv = apolloEnvRes?.value;
  useEffect(() => {
    if (!apolloEnv) return;
    const thumbnail = renderScenePreview(apolloEnv);
    setScenePreviews((prev) => ({ ...prev, [apolloEnv.scene_id]: thumbnail }));
  }, [apolloEnv]);
  const apolloScene = apolloSceneInfo?.value ?? apolloCatalogMeta;
  const apolloDuration = apolloScene?.duration_s ?? 0;

  const [apolloTime, setApolloTime] = useState(0);
  const apolloTimeRef = useRef(0);
  const [apolloQueryTime, setApolloQueryTime] = useState(0);
  const [apolloPlaying, setApolloPlaying] = useState(false);
  const [apolloRate, setApolloRate] = useState(1);
  const [windowBounds, setWindowBounds] = useState<[number, number]>([0, 25]);
  const [selectedTargetId, setSelectedTargetId] = useState<N>(null);
  const [pinnedPrediction, setPinnedPrediction] =
    useState<PinnedPrediction | null>(null);
  const [forecastHorizonS, setForecastHorizonS] = useState(3.0);
  const [selectedModeIdx, setSelectedModeIdx] = useState(0);
  const [cameraMode, setCameraMode] = useState<CameraMode>("follow");
  const [layers, setLayers] = useState<TrajectoryLayers>(DEFAULT_TRAJECTORY_LAYERS);
  const [moduleTab, setModuleTab] = useState<ApolloModuleTab>("prediction");
  const [chartTab, setChartTab] = useState<ApolloChartTab>("pred_error");
  const [eventFilter, setEventFilter] = useState<EventModuleFilter>("all");
  const [focusTrigger, setFocusTrigger] = useState(0);
  const [rawModalState, setRawModalState] = useState<{
    open: boolean;
    kind: string;
  }>({ open: false, kind: "planning" });
  const [diagnosisMode, setDiagnosisMode] = useState<"offline" | "agent">("offline");
  const handleDiagnosisModeChange = setDiagnosisMode;

  const apolloDiagJob = useJob<Report>();
  const [adaptedApolloReport, setAdaptedApolloReport] =
    useState<AdaptedApolloReport | null>(null);
  const [reportArchiveRevision, bumpArchiveRevision] = useState(0);
  const [apolloSelectedEvTime, setApolloSelectedEvTime] = useState<number | null>(
    null,
  );

  const apolloHistoryRes = useResource<History>(
    isApollo ? scenePath(selectedEntry.id) + "/reports" : null,
    reportArchiveRevision,
  );

  // Initialize Apollo playback clock & window when switching into an Apollo scene
  const initializedApolloIdRef = useRef("");
  useEffect(() => {
    if (!isApollo || !apolloScene) return;
    if (initializedApolloIdRef.current === apolloScene.id) return;
    initializedApolloIdRef.current = apolloScene.id;
    const dur = apolloScene.duration_s ?? 0;
    const startT = Math.min(
      dur,
      Math.max(0, apolloScene.first_ego_s ?? apolloScene.preview_t_s ?? 0),
    );
    apolloTimeRef.current = startT;
    setApolloTime(startT);
    setApolloQueryTime(startT);
    setApolloPlaying(true); // Start dynamic 3D motion right away like nuScenes!
    setWindowBounds([0, dur]);
    setSelectedTargetId(null);
    setPinnedPrediction(null);
    setForecastHorizonS(3.0);
    setSelectedModeIdx(0);
    setEventFilter("all");
    setAdaptedApolloReport(null);
    setApolloSelectedEvTime(null);
    apolloDiagJob.reset();
  }, [apolloDiagJob, apolloScene, isApollo]);

  // One playhead drives the renderer. Publish text at 12 Hz and fetch snapshots at 7 Hz.
  useEffect(() => {
    if (!isApollo || !apolloPlaying || apolloDuration <= 0 || viewPhase === "site") return;
    let raf = 0;
    let prev = performance.now();
    let lastDisplay = 0;
    let lastQuery = 0;
    const resetWallClock = () => { prev = performance.now(); };
    document.addEventListener("visibilitychange", resetWallClock);
    const step = (now: number) => {
      const elapsed = Math.max(0, now - prev) / 1000;
      prev = now;
      const t = Math.min(apolloDuration, apolloTimeRef.current + elapsed * apolloRate);
      if (t >= apolloDuration && cockpitScreen !== "entry") {
        apolloTimeRef.current = t;
        setApolloTime(t);
        setApolloQueryTime(t);
        setApolloPlaying(false);
        return;
      }
      apolloTimeRef.current = t >= apolloDuration ? apolloScene?.first_ego_s ?? 0 : t;
      if (now - lastDisplay >= 80) {
        setApolloTime(apolloTimeRef.current);
        lastDisplay = now;
      }
      if (now - lastQuery >= 140) {
        setApolloQueryTime(apolloTimeRef.current);
        lastQuery = now;
      }
      raf = window.requestAnimationFrame(step);
    };
    raf = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", resetWallClock);
    };
  }, [apolloDuration, apolloPlaying, apolloRate, apolloScene?.first_ego_s, cockpitScreen, isApollo, viewPhase]);

  // Sequential, deadlock-free live /frame fetcher so playing frames ALWAYS arrive on first pass!
  const [apolloFrameState, setApolloFrameState] = useState<{
    sceneId: string;
    frame?: Frame;
    error?: string | null;
  } | null>(null);
  const activeApolloSceneRef = useRef("");
  activeApolloSceneRef.current = isApollo ? selectedEntry.id : "";
  const frameInFlightRef = useRef<AbortController | null>(null);
  const pendingFrameReqRef = useRef<{ sceneId: string; url: string } | null>(null);

  const pumpFrameFetch = useCallback(() => {
    if (frameInFlightRef.current) return;
    const next = pendingFrameReqRef.current;
    if (!next || next.sceneId !== activeApolloSceneRef.current) {
      pendingFrameReqRef.current = null;
      return;
    }
    pendingFrameReqRef.current = null;
    const controller = new AbortController();
    frameInFlightRef.current = controller;
    request<Frame>(next.url, { signal: controller.signal, cache: "no-store" })
      .then((frame) => {
        if (!controller.signal.aborted && next.sceneId === activeApolloSceneRef.current) {
          setApolloFrameState({ sceneId: next.sceneId, frame, error: null });
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && next.sceneId === activeApolloSceneRef.current) {
          setApolloFrameState((prev) => ({
            sceneId: next.sceneId,
            frame: prev?.sceneId === next.sceneId ? prev.frame : undefined,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      })
      .finally(() => {
        if (frameInFlightRef.current !== controller) return;
        frameInFlightRef.current = null;
        if (pendingFrameReqRef.current) {
          pumpFrameFetch();
        }
      });
  }, []);

  useEffect(() => () => {
    frameInFlightRef.current?.abort();
    frameInFlightRef.current = null;
    pendingFrameReqRef.current = null;
  }, [selectedEntry.id, isApollo, apolloPlaying]);

  useEffect(() => {
    if (!isApollo || apolloDuration <= 0) return;
    const sceneId = selectedEntry.id;
    const clampedT = Math.min(apolloDuration, Math.max(0, apolloQueryTime));
    pendingFrameReqRef.current = {
      sceneId,
      url: `${scenePath(sceneId)}/frame?t_s=${clampedT}`,
    };
    if (apolloPlaying) {
      pumpFrameFetch();
      return;
    }
    // Coalesce continuous pointer input. The exact final timestamp wins on release.
    const timer = window.setTimeout(pumpFrameFetch, 32);
    return () => window.clearTimeout(timer);
  }, [apolloDuration, apolloQueryTime, apolloPlaying, isApollo, pumpFrameFetch, selectedEntry.id]);

  const apolloFrame =
    apolloFrameState?.sceneId === selectedEntry.id && (apolloPlaying ||
      Math.abs((apolloFrameState.frame?.t_s ?? -1) - apolloTime) < 1e-8) ? apolloFrameState.frame : undefined;
  const apolloFrameError =
    apolloFrameState?.sceneId === selectedEntry.id ? apolloFrameState.error ?? null : null;
  const apolloFrameLoading = isApollo && !apolloFrame;

  const analysisQuery = useMemo(() => {
    if (
      !isApollo ||
      apolloScene?.id !== selectedEntry.id ||
      apolloDuration <= 0 ||
      windowBounds[1] <= 0
    ) {
      return null;
    }
    const validTarget =
      selectedTargetId !== null &&
      apolloScene.targets?.includes(selectedTargetId)
        ? selectedTargetId
        : null;
    const startS = Math.max(0, Math.min(apolloDuration, windowBounds[0]));
    const endS = Math.max(startS, Math.min(apolloDuration, windowBounds[1]));
    const params = new URLSearchParams({
      start_s: String(startS),
      end_s: String(endS),
    });
    if (validTarget !== null) {
      params.set("target_id", String(validTarget));
    }
    return `${scenePath(selectedEntry.id)}/analysis?${params.toString()}`;
  }, [apolloDuration, apolloScene, isApollo, selectedEntry.id, selectedTargetId, windowBounds]);

  const apolloAnalysisRes = useResource<Analysis>(analysisQuery);
  const apolloAnalysis = apolloAnalysisRes?.value;

  const seekApollo = useCallback(
    (timeS: number) => {
      const clamped = Math.max(0, Math.min(apolloDuration, timeS));
      apolloTimeRef.current = clamped;
      setApolloPlaying(false);
      setApolloTime(clamped);
      setApolloQueryTime(clamped);
    },
    [apolloDuration],
  );

  // Pin / Unpin current prediction version
  const handleTogglePinPrediction = useCallback(() => {
    if (pinnedPrediction) {
      setPinnedPrediction(null);
      return;
    }
    if (!apolloFrame) return;
    const focusId =
      selectedTargetId ??
      apolloAnalysis?.target_id ??
      apolloFrame.predictions[0]?.id ??
      null;
    const pred =
      focusId == null ? apolloFrame.predictions[0] : apolloFrame.predictions.find((p) => p.id === focusId);
    if (!pred) return;
    setSelectedTargetId(pred.id);
    setPinnedPrediction({
      targetId: pred.id,
      seq: pred.pred_seq ?? apolloFrame.messages.prediction?.seq ?? null,
      issuedTimeS: pred.pred_t_s ?? apolloFrame.t_s,
      originStampS: pred.origin_s,
      isStatic: pred.is_static,
      speedMps: pred.speed_mps,
      modes: pred.modes,
      observedSamples: pred.observed_samples ?? [],
      downstream: apolloFrame.downstream,
    });
  }, [apolloAnalysis?.target_id, apolloFrame, pinnedPrediction, selectedTargetId]);

  // Clear pinned prediction if user selects a different target
  const handleSelectApolloTarget = useCallback(
    (id: N) => {
      setSelectedTargetId(id);
      setSelectedModeIdx(0);
      if (pinnedPrediction && id !== null && pinnedPrediction.targetId !== id) {
        setPinnedPrediction(null);
      }
      if (id !== null) {
        setFocusTrigger((v) => v + 1);
      }
    },
    [pinnedPrediction],
  );

  // Start Apollo Diagnosis Job (offline HINT skills+STL or real LLM Agent)
  const startApolloDiagnosis = useCallback(
    (overrideMode?: "offline" | "agent") => {
      if (!isApollo || apolloDuration <= 0) return;
      const mode = overrideMode ?? diagnosisMode;
      setAdaptedApolloReport(null);
      void apolloDiagJob.start(scenePath(selectedEntry.id) + "/diagnoses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          start_s: windowBounds[0],
          end_s: Math.min(apolloDuration, windowBounds[1]),
          target_id: selectedTargetId,
          mode,
        }),
      });
    },
    [
      apolloDiagJob,
      apolloDuration,
      diagnosisMode,
      isApollo,
      selectedEntry.id,
      selectedTargetId,
      windowBounds,
    ],
  );

  // Adapt completed Apollo Report -> ReportV2 so ReportScreen mounts & scrolls to 04!
  // Also refresh model usage ledger and scene diagnosis counters after completion or failure.
  const seenApolloReportIdRef = useRef("");
  const seenFailedJobIdRef = useRef("");
  useEffect(() => {
    const rep = apolloDiagJob.job?.report;
    if (
      apolloDiagJob.job?.stage === "complete" &&
      rep?.id && rep.scene_id === selectedEntry.id &&
      seenApolloReportIdRef.current !== rep.id
    ) {
      seenApolloReportIdRef.current = rep.id;
      bumpArchiveRevision((v) => v + 1);
      bumpModelConfigRevision((v) => v + 1);
      bumpCatalogRevision((v) => v + 1);
      const adapted = adaptApolloReportToV2(
        rep,
        sceneDisplayName(selectedEntry),
        apolloHistoryRes?.value?.historical ?? [],
      );
      setAdaptedApolloReport(adapted);
    } else if (
      apolloDiagJob.job?.stage === "failed" &&
      apolloDiagJob.job.jobId &&
      seenFailedJobIdRef.current !== apolloDiagJob.job.jobId
    ) {
      seenFailedJobIdRef.current = apolloDiagJob.job.jobId;
      bumpModelConfigRevision((v) => v + 1);
    }
  }, [
    apolloDiagJob.job,
    apolloHistoryRes?.value?.historical,
    selectedEntry,
  ]);

  // Synchronize Historical HINT runs into adapted report once history resolves
  useEffect(() => {
    if (
      adaptedApolloReport &&
      adaptedApolloReport.historical.length === 0 &&
      (apolloHistoryRes?.value?.historical.length ?? 0) > 0
    ) {
      setAdaptedApolloReport((prev) =>
        prev
          ? { ...prev, historical: apolloHistoryRes!.value!.historical }
          : null,
      );
    }
  }, [adaptedApolloReport, apolloHistoryRes]);

  // Jump to an Apollo Evidence item (syncs time, target, window, module tab, 3D layers & camera!)
  const applyApolloEvidence = useCallback(
    (ev: Evidence | Event, win?: Report["window"]) => {
      if (win) {
        setWindowBounds([win.start_s, win.end_s]);
      }
      const nextTarget = ev.target_id ?? win?.target_id ?? selectedTargetId;
      if (nextTarget !== undefined) {
        setSelectedTargetId(nextTarget ?? null);
      }
      setPinnedPrediction(null);
      seekApollo(ev.record_ns ? ev.t_s : ev.t_s + 1e-6);
      setApolloSelectedEvTime(ev.t_s);
      if (ev.module === "Prediction") {
        setModuleTab("prediction");
        setChartTab("pred_error");
        setForecastHorizonS(ev.detail.includes("1 s") ? 1.0 : 3.0);
        setLayers((l) => ({ ...l, targetPredicted: true, targetObserved: true }));
      } else if (ev.module === "Planning") {
        setModuleTab("planning");
        setChartTab("clearance");
        setLayers((l) => ({ ...l, egoPlanned: true, bodyClearance: true }));
      } else if (ev.module === "Control") {
        setModuleTab("control");
        setChartTab("speed");
      }
      setFocusTrigger((v) => v + 1);
    },
    [seekApollo, selectedTargetId],
  );

  // Unified scene switcher across nuScenes & Apollo (never leaves cockpit, never reloads!)
  const handleUnifiedSceneSelect = useCallback(
    (nextId: string) => {
      if (nextId === selectedSceneIdRef.current) return;
      if (roadDiagnosisRun.status === "running") roadDiagnosisRun.cancel();
      if (apolloDiagJob.active) void apolloDiagJob.cancel();
      apolloDiagJob.reset();
      initializedApolloIdRef.current = "";
      selectedSceneIdRef.current = nextId;
      setSelectedTargetId(null);
      setPinnedPrediction(null);
      setAdaptedApolloReport(null);
      setArchivedRoadReport(null);
      setSelectedSceneId(nextId);
    },
    [apolloDiagJob, roadDiagnosisRun],
  );

  // =========================================================================
  // C. CAPABILITIES & SHARED COCKPIT SLOTS
  // =========================================================================
  const capabilities = useMemo<VisualizationCapabilities>(
    () =>
      isApollo
        ? {
            hasVideo: false,
            hasLidar: false,
            has3DReconstruction: true,
            hasHdMap: Boolean(apolloEnv?.map.available ?? apolloScene?.has_map),
            hasAdsModules: Boolean(apolloScene?.capabilities?.has_ads_modules ?? true),
            hasFrameWsDiagnosis: false,
          }
        : {
            hasVideo: true,
            hasLidar: Boolean(resolveLidarSource(selectedEntry)),
            has3DReconstruction: false,
            hasHdMap: false,
            hasAdsModules: false,
            hasFrameWsDiagnosis: true,
          },
    [apolloEnv?.map.available, apolloScene, isApollo, selectedEntry],
  );

  const activeReportV2: ReportV2 | null = isApollo
    ? (adaptedApolloReport?.v2 ?? null)
    : (archivedRoadReport ??
      (roadDiagnosisRun.status === "complete" ? roadDiagnosisRun.report : null));

  // Monitoring sidebar data (shared LiveAnalysisScreen right rail!)
  const monitoring = useMemo(() => {
    if (!isApollo) {
      const roadFrameRisk = deriveRoadRisk(
        currentRoadTelemetry,
        currentRoadPerception,
      );
      const hi =
        currentRoadPerception?.objects.filter((o) => o.risk === "high").length ?? 0;
      const med =
        currentRoadPerception?.objects.filter((o) => o.risk === "medium").length ?? 0;
      return {
        currentObjects: currentRoadPerception?.objects.length ?? 0,
        highRiskObjects: hi,
        mediumRiskObjects: med,
        frameRiskLabel: RISK_TEXT[roadFrameRisk],
        errorMessage: roadSceneError ?? roadError,
        details: [
          {
            label: "车速",
            value: `${formatNum(currentRoadTelemetry?.speedKmh ?? NaN)} km/h`,
          },
          { label: "刹车", value: fmt(currentRoadTelemetry == null ? null : currentRoadTelemetry.brake * 100, 0, "%") },
          {
            label: "油门",
            value: fmt(currentRoadTelemetry == null ? null : currentRoadTelemetry.throttle * 100, 0, "%"),
          },
          {
            label: "转向",
            value: formatNum(currentRoadTelemetry?.steering ?? NaN, 2),
          },
          {
            label: "加速度",
            value: `${formatNum(currentRoadTelemetry?.accel ?? NaN, 2)} m/s²`,
          },
          {
            label: "感知目标",
            value: `${currentRoadPerception?.objects.length ?? 0}`,
          },
          {
            label: "数据模态",
            value: "前视视频 · LiDAR 点云",
          },
        ],
      };
    }

    const ego = apolloFrame?.ego;
    const ch = apolloFrame?.chassis;
    const throttleVal = ch?.throttle ?? null;
    const brakeVal = ch?.brake ?? null;
    const steeringVal = ch?.steering ?? null;
    const events = apolloAnalysis?.events ?? apolloScene?.events ?? [];
    const anomalies = events.filter(isAnomaly);
    const current = anomalies.filter((e) => {
      const msg = apolloFrame?.messages[e.module.toLowerCase()];
      return msg && Math.abs(msg.t_s - e.t_s) <= 1e-8;
    });
    const speedMps = ego?.speed_mps ?? ch?.speed_mps ?? null;

    return {
      currentObjects: apolloFrame?.objects.length ?? 0,
      highRiskObjects: current.length,
      mediumRiskObjects: anomalies.length,
      overviewLabels: ["本帧异常", "窗口异常"] as [string, string],
      frameRiskLabel: !apolloFrame ? "等待采样" : current.length ? "有异常观测" : "暂无异常观测",
      errorMessage:
        apolloSceneInfo?.error ?? apolloFrameError ?? apolloAnalysisRes?.error ?? null,
      details: [
        {
          label: "自车速度",
          value: formatSpeed(speedMps),
        },
        {
          label: "纵向加速度",
          value: ego?.accel_mps2 != null ? `${ego.accel_mps2.toFixed(2)} m/s²` : "—",
        },
        {
          label: "油门 / 制动",
          value: `${throttleVal != null ? throttleVal.toFixed(0) : "—"}% / ${brakeVal != null ? brakeVal.toFixed(0) : "—"}%`,
        },
        {
          label: "转向指令",
          value: steeringVal != null ? `${steeringVal.toFixed(1)} %` : "—",
        },
        {
          label: "焦点目标",
          value:
            selectedTargetId != null
              ? `目标 ${selectedTargetId}`
              : apolloAnalysis?.target_id != null
                ? `目标 ${apolloAnalysis.target_id}`
                : "无",
        },
      ],
    };
  }, [
    apolloAnalysis,
    apolloAnalysisRes?.error,
    apolloEnv,
    apolloFrame,
    apolloFrameError,
    apolloScene,
    apolloSceneInfo?.error,
    currentRoadPerception,
    currentRoadTelemetry,
    isApollo,
    roadError,
    roadSceneError,
    selectedTargetId,
  ]);

  // Persistent Evidence Layer top & bottom slots (shared across 02 Live & 03 Diagnosis!)
  const renderedLidarKey = renderedLidarFrame
    ? resolveLidarRequestKey(selectedEntry.id, renderedLidarFrame)
    : null;
  const lidarDisplayState = resolveLidarDisplayState(
    lidarStatus,
    lidarCandidate?.key ?? null,
    renderedLidarKey,
    currentPointCloud !== null,
  );

  const lidarSlot = isApollo ? (
    cockpitScreen === "diagnosis" ? (
      <div className="cockpit-lidar-slot apollo-evidence-card" data-cockpit-wheel-trap="">
        <div className="panel-title apollo-panel-title">
          <span>模块数据传递链路</span>
          <button
            type="button"
            className="apollo-raw-trigger"
            onClick={() => setRawModalState({ open: true, kind: "consumed_planning" })}
          >
            查看原始报文
          </button>
        </div>
        <div className="apollo-module-body" data-lenis-prevent-wheel="">
          <EvidenceChainGraph
            frame={apolloFrame}
            pinnedPrediction={pinnedPrediction}
            selectedModule={
              (moduleTab === "planning"
                ? "Planning"
                : moduleTab === "control"
                  ? "Control"
                  : "Prediction") as ModuleNodeId
            }
            onSelectModule={(m) =>
              setModuleTab(
                m === "Prediction"
                  ? "prediction"
                  : m === "Planning"
                    ? "planning"
                    : "control",
              )
            }
            onSeek={seekApollo}
            onOpenRawModal={(k) =>
              setRawModalState({ open: true, kind: k ?? "planning" })
            }
            evidenceItems={apolloAnalysis?.events}
          />
        </div>
      </div>
    ) : (
      <ApolloModuleEvidencePanel
        scene={apolloScene}
        frame={apolloFrame}
        frameLoading={apolloFrameLoading}
        analysis={apolloAnalysis}
        selectedTargetId={selectedTargetId}
        onSelectTarget={handleSelectApolloTarget}
        moduleTab={moduleTab}
        onModuleTabChange={setModuleTab}
        pinnedPrediction={pinnedPrediction}
        onTogglePinPrediction={handleTogglePinPrediction}
        forecastHorizonS={forecastHorizonS}
        onChangeForecastHorizon={setForecastHorizonS}
        selectedModeIdx={selectedModeIdx}
        onSelectModeIdx={setSelectedModeIdx}
        onSeek={seekApollo}
        onOpenRawModal={(k) =>
          setRawModalState({ open: true, kind: k ?? "planning" })
        }
        onSceneAssetsUpdated={() => {
          bumpAssetRevision((v) => v + 1);
          bumpCatalogRevision((v) => v + 1);
        }}
      />
    )
  ) : (
    <div className="cockpit-lidar-slot">
      <div className="panel-title">
        <span>激光雷达点云</span>
      </div>
      <LazyLidarBev
        sceneId={selectedEntry.id}
        pointCloud={currentPointCloud}
        frame={currentRoadPerception}
        history={lidarHistory}
        status={lidarDisplayState.tone}
        errorMessage={lidarError}
      />
    </div>
  );

  const handleMapPointerDown = useCallback(
    (ev: PointerEvent<HTMLCanvasElement>) => {
      const c = mapCanvasRef.current;
      if (!c) return;
      c.setPointerCapture(ev.pointerId);
      mapDragStartRef.current = {
        x: ev.clientX,
        y: ev.clientY,
        offsetX: mapViewport.offsetX,
        offsetY: mapViewport.offsetY,
      };
    },
    [mapViewport.offsetX, mapViewport.offsetY],
  );
  const handleMapPointerMove = useCallback(
    (ev: PointerEvent<HTMLCanvasElement>) => {
      const start = mapDragStartRef.current;
      if (!start) return;
      setMapViewport((vp) => ({
        ...vp,
        offsetX: Math.max(-360, Math.min(360, start.offsetX + ev.clientX - start.x)),
        offsetY: Math.max(-360, Math.min(360, start.offsetY + ev.clientY - start.y)),
      }));
    },
    [],
  );
  const handleMapPointerEnd = useCallback(
    (ev: PointerEvent<HTMLCanvasElement>) => {
      mapDragStartRef.current = null;
      if (mapCanvasRef.current?.hasPointerCapture(ev.pointerId)) {
        mapCanvasRef.current.releasePointerCapture(ev.pointerId);
      }
    },
    [],
  );
  const handleMapWheel = useCallback((ev: WheelEvent<HTMLCanvasElement>) => {
    ev.preventDefault();
    setMapViewport((vp) => ({
      ...vp,
      zoom: clampMapZoom(vp.zoom * (ev.deltaY < 0 ? 1.12 : 1 / 1.12)),
    }));
  }, []);

  const mapSlot = isApollo ? (
    <ApolloChartAndCaliperPanel
      analysis={apolloAnalysis}
      frame={apolloFrame}
      currentTime={apolloTime}
      selectedTargetId={selectedTargetId}
      chartTab={chartTab}
      onChartTabChange={setChartTab}
      onSeek={seekApollo}
      onApplyWindow={(s, e) => setWindowBounds([s, e])}
    />
  ) : (
    <div className="cockpit-map-slot">
      <div className="panel-title">
        <span>地图与轨迹</span>
      </div>
      <div className="canvas-stage map-stage">
        <canvas
          ref={mapCanvasRef}
          className="interactive-map-canvas"
          onPointerDown={handleMapPointerDown}
          onPointerMove={handleMapPointerMove}
          onPointerUp={handleMapPointerEnd}
          onPointerCancel={handleMapPointerEnd}
          onWheel={handleMapWheel}
          aria-label="可缩放和平移的局部地图"
        />
        <div className="map-controls" aria-label="地图控制">
          <button
            type="button"
            onClick={() =>
              setMapViewport((vp) => ({ ...vp, zoom: clampMapZoom(vp.zoom * 1.2) }))
            }
            title="放大地图"
            aria-label="放大地图"
          >
            <Plus size={8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() =>
              setMapViewport((vp) => ({ ...vp, zoom: clampMapZoom(vp.zoom / 1.2) }))
            }
            title="缩小地图"
            aria-label="缩小地图"
          >
            <Minus size={8} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setMapViewport(DEFAULT_MAP_VIEWPORT)}
            title="回到自车当前位置"
            aria-label="回到自车当前位置"
          >
            <LocateFixed size={8} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );

  const historySlot = isApollo ? (
    <ApolloEventHistoryPanel
      events={apolloAnalysis?.events ?? apolloScene?.events ?? []}
      currentTime={apolloTime}
      moduleFilter={eventFilter}
      onModuleFilterChange={setEventFilter}
      onSelectEvent={(ev) => applyApolloEvidence(ev)}
    />
  ) : (
    <div className="diagnosis-history-panel">
      <RoadFrameDiagnosis
        frameTime={currentRoadTelemetry?.time}
        connected={connectionStatus === "connected"}
        pending={wsDiagnosing}
        result={wsDiagnosis}
        error={roadError}
        onRequest={handleRoadWsDiagnose}
      />
      <div className="result-title">
        <HistoryIcon size={18} aria-hidden="true" />
        <span>历史风险事件</span>
        <strong>{completedRoadEvents.length} 条</strong>
      </div>
      <RiskEventsList
        events={completedRoadEvents}
        currentTime={roadTime}
        onSeek={seekRoad}
      />
    </div>
  );

  const diagnosisSlot = isApollo ? (
    <ApolloDiagnosisActionPanel
      windowBounds={windowBounds}
      selectedTargetId={selectedTargetId}
      diagnosisMode={diagnosisMode}
      onDiagnosisModeChange={handleDiagnosisModeChange}
      modelSnapshot={modelSnapshot}
      onOpenModelSettings={cloudDemo ? undefined : (tab = "model") => setSettingsModal({ open: true, tab })}
      jobState={apolloDiagJob}
      onStart={() => startApolloDiagnosis()}
      onStartOffline={() => startApolloDiagnosis("offline")}
      onCancel={() => void apolloDiagJob.cancel()}
      hasCompletedReport={Boolean(adaptedApolloReport)}
      onOpenReport={() => requestCockpitScreen("report")}
    />
  ) : (
    <aside className="diagnosis-panel diagnosis-panel--compact">
      <DiagnosisProgress
        state={roadDiagnosisRun}
        onStart={() => {
          setArchivedRoadReport(null);
          roadDiagnosisRun.start();
        }}
        onRetry={() => {
          setArchivedRoadReport(null);
          roadDiagnosisRun.start();
        }}
        onCancel={roadDiagnosisRun.cancel}
      />
    </aside>
  );

  // Unified Timeline Footer mounted inside LiveAnalysisScreen & GlobalDiagnosisScreen main stage!
  const roadDuration = useMemo(() => {
    const vidDur = videoRef.current?.duration;
    if (typeof vidDur === "number" && Number.isFinite(vidDur) && vidDur > 0) return vidDur;
    if (telemetry.length > 1) return telemetry[telemetry.length - 1].time;
    return 20;
  }, [roadTime, telemetry]);

  const roadFrameIndex = telemetry.findIndex((row) => row.time >= roadTime - 1e-6);
  const roadPrev = (roadFrameIndex < 0 ? telemetry.at(-1) : telemetry[roadFrameIndex - 1])?.time ?? null;
  const roadNext = telemetry.find((row) => row.time > roadTime + 1e-6)?.time ?? null;

  const timelineNode = isApollo ? (
    <UnifiedTimeline
      currentTime={apolloTime}
      duration={apolloDuration}
      playing={apolloPlaying}
      rate={apolloRate}
      markers={apolloEventsToMarkers(apolloAnalysis?.events ?? apolloScene?.events ?? [])}
      moduleFilter={eventFilter}
      onModuleFilterChange={setEventFilter}
      windowBounds={windowBounds}
      onWindowChange={setWindowBounds}
      adjacentFrames={apolloFrame?.adjacent_frames ?? { prev_s: null, next_s: null }}
      supportWindow
      onTogglePlay={() => {
        if (apolloTime >= apolloDuration - 0.05) {
          apolloTimeRef.current = apolloScene?.first_ego_s ?? 0;
          setApolloTime(apolloTimeRef.current);
        }
        setApolloTime(apolloTimeRef.current);
        setApolloQueryTime(apolloTimeRef.current);
        setApolloPlaying((v) => !v);
      }}
      onSeek={seekApollo}
      onRateChange={setApolloRate}
      onSelectEvent={(m) => {
        const match = (apolloAnalysis?.events ?? apolloScene?.events ?? []).find(
          (e) => Math.abs(e.t_s - m.timeS) < 1e-4 && e.title === m.title,
        );
        if (match) applyApolloEvidence(match);
        else seekApollo(m.timeS);
      }}
    />
  ) : (
    <UnifiedTimeline
      currentTime={roadTime}
      adjacentFrames={{ prev_s: roadPrev, next_s: roadNext }}
      duration={roadDuration}
      playing={roadPlaying}
      rate={roadRate}
      markers={roadRiskEvents.map((e) => ({
        id: e.id,
        timeS: e.seekTime,
        module: "Risk",
        title: e.title,
      }))}
      moduleFilter="all"
      onTogglePlay={() => {
        const v = videoRef.current;
        if (!v) return;
        if (v.paused) void v.play().catch(() => undefined);
        else v.pause();
      }}
      onSeek={(t) => { videoRef.current?.pause(); seekRoad(t); }}
      onRateChange={(r) => {
        setRoadRate(r);
        if (videoRef.current) videoRef.current.playbackRate = r;
      }}
    />
  );

  // SceneEntryScreen unified filter + upload toolbar
  const counts = useMemo(() => {
    const road = allUnifiedScenes.filter((s) => s.category === "real_road").length;
    const sim = allUnifiedScenes.filter((s) => s.category === "sim_fault").length;
    const imp = allUnifiedScenes.filter((s) => s.category === "user_import").length;
    return { all: allUnifiedScenes.length, road, sim, imp };
  }, [allUnifiedScenes]);

  const entryRailToolbar = (
    <div className="scene-library-toolbar">
      <div className="scene-library-cta-row">
        <button
          type="button"
          className="scene-import-btn scene-import-btn--primary"
          disabled={importJob.active || (cloudDemo && !modelSnapshot?.uploads_enabled)}
          onClick={() => {
            if (!cloudDemo || window.confirm("共享演示环境，其他访客可查看导入结果。仅上传有权展示的非敏感 Record，单文件最多 8 MiB。")) {
              fileInputRef.current?.click();
            }
          }}
          data-testid="import-my-log-btn"
        >
          <Upload size={15} aria-hidden="true" />
          {importJob.active
            ? `解析中 (${importJob.job?.percent ?? 0}%)`
            : cloudDemo && !modelSnapshot?.uploads_enabled ? "共享演示环境暂未开放上传" : "导入我的日志"}
        </button>
        <button
          type="button"
          className="scene-sample-btn"
          onClick={() => {
            const sample =
              allUnifiedScenes.find((s) => s.id === "scene03") ??
              allUnifiedScenes.find((s) => s.category === "sim_fault") ??
              allUnifiedScenes[0];
            if (sample) {
              setSceneFilter("sim_fault");
              handleUnifiedSceneSelect(sample.id);
              requestCockpitScreen("live");
            }
          }}
        >
          <Compass size={15} aria-hidden="true" />
          体验示例案例
        </button>
      </div>
      <input
        ref={fileInputRef}
        hidden
        type="file"
        aria-label="导入 Apollo Record 文件"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            void importJob.start(
              "imports?filename=" + encodeURIComponent(file.name),
              {
                method: "POST",
                headers: { "Content-Type": "application/octet-stream" },
                body: file,
              },
            );
          }
          e.target.value = "";
        }}
      />
      {(importJob.error || importJob.job?.error) && (
        <span className="scene-import-err" role="alert">
          {importJob.error || importJob.job?.error}
        </span>
      )}
      <div className="scene-library-filters" role="group" aria-label="场景来源筛选">
        {(
          [
            ["all", `全部 (${counts.all})`],
            ["user_import", `用户导入 (${counts.imp})`],
            ["sim_fault", `仿真示例 (${counts.sim})`],
            ["real_road", `真实道路 (${counts.road})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={sceneFilter === key ? "is-active" : ""}
            aria-pressed={sceneFilter === key}
            onClick={() => {
              setSceneFilter(key);
              if (cloudDemo && key !== "all" && selectedEntry.category !== key) {
                const first = allUnifiedScenes.find(scene => scene.category === key);
                if (first) setSelectedSceneId(first.id);
              }
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {cloudDemo && <CaseCredits />}
    </div>
  );

  // CockpitNav stage switcher pills (`01 场景管理 · 02 分析工作台 · 03 智能体诊断 · 04 诊断报告`)
  const navCenter = (
    <div className="cockpit-stage-pills" role="navigation" aria-label="工作台页面切换">
      {(
        [
          ["entry", "01 场景管理", true],
          ["live", "02 分析工作台", true],
          ["diagnosis", "03 智能体诊断", true],
          ["report", "04 诊断报告", Boolean(activeReportV2)],
        ] as const
      ).map(([id, text, enabled]) => (
        <button
          key={id}
          type="button"
          disabled={!enabled}
          className={cockpitScreen === id ? "is-active" : ""}
          aria-current={cockpitScreen === id ? "step" : undefined}
          onClick={() => requestCockpitScreen(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );

  const navExtraActions = (
    <>
      {cloudDemo ? <span>{modelSnapshot?.status_label ?? "读取模型状态中"}</span> : <ModelStatusPill
        snapshot={modelSnapshot}
        onClick={() => setSettingsModal({ open: true, tab: "model" })}
      />}
      <UnifiedReportArchive
        sceneId={selectedEntry.id}
        sceneSource={isApollo ? "apollo" : "nuscenes"}
        sceneDisplayName={sceneDisplayName(selectedEntry)}
        revision={reportArchiveRevision}
        onOpenRoadReport={(rep) => setArchivedRoadReport(rep)}
        onOpenApolloReport={(rep, hist) =>
          setAdaptedApolloReport(
            adaptApolloReportToV2(rep, sceneDisplayName(selectedEntry), hist),
          )
        }
      />
    </>
  );

  const visibleCameraObjects = useMemo(() => {
    if (isApollo) return [];
    return (
      currentRoadPerception?.objects
        .filter((o) => o.cameraBox)
        .filter((o) => {
          const b = o.cameraBox!;
          const ratio = (b.width * b.height) / (b.imageWidth * b.imageHeight);
          return o.risk !== "low" || ratio > 0.00045;
        })
        .sort(
          (a, b) =>
            riskScore(b.risk) - riskScore(a.risk) ||
            (a.cameraBox?.depth ?? 999) - (b.cameraBox?.depth ?? 999),
        )
        .slice(0, 14) ?? []
    );
  }, [currentRoadPerception, isApollo]);

  const siteView =
    viewPhase === "cockpit" ? null : (
      <ProjectSite
        onOpenDemo={handleOpenDemo}
        onTerrainPresetChange={setTerrainPreset}
        playOpening={!showcaseOpeningPlayedRef.current}
        onOpeningComplete={() => {
          showcaseOpeningPlayedRef.current = true;
        }}
        active={viewPhase === "site" || viewPhase === "exiting"}
        onShowcaseRootChange={(root) => {
          showcaseRootRef.current = root;
        }}
        restoreScrollTop={viewPhase === "exiting" ? showcaseScrollTopRef.current : null}
        ctaLabel="进入工作台"
      />
    );

  const cockpitView =
    viewPhase === "site" ? null : (
      <>
        <CockpitExperience
          scenes={cockpitScreen === "entry" ? displayedScenes : allUnifiedScenes}
          selectedSceneKey={selectedEntry.id}
          sceneVideoSrc={selectedEntry.videoFile || "/sample.mp4"}
          sceneLoading={
            isApollo ? (!apolloEnv || !apolloFrame) && !apolloEnvRes?.error && !apolloFrameError : roadSceneLoading
          }
          objects={visibleCameraObjects}
          monitoring={monitoring}
          lidarSlot={lidarSlot}
          mapSlot={mapSlot}
          historySlot={historySlot}
          diagnosisSlot={diagnosisSlot}
          report={activeReportV2}
          motionReady={viewPhase !== "entering"}
          selectedEvidenceTime={
            isApollo
              ? apolloSelectedEvTime
              : (roadDiagnosisRun.report?.evidence.index.find(
                  (ev) => ev.id === roadDiagnosisRun.selectedEvidenceId,
                )?.start_time ?? null)
          }
          videoRef={videoRef}
          onSceneSelect={handleUnifiedSceneSelect}
          onSeekReportEvidence={(time) => {
            if (isApollo) {
              const matched = adaptedApolloReport
                ? [...adaptedApolloReport.evidenceByV2Id.values()].find(
                    (e) => Math.abs(e.t_s - time) < 1e-3,
                  )
                : undefined;
              if (matched && adaptedApolloReport) {
                applyApolloEvidence(matched, adaptedApolloReport.raw.window);
              } else {
                seekApollo(time);
              }
            } else {
              seekRoad(time);
            }
          }}
          onSelectReportEvidenceId={(v2Id) => {
            if (!isApollo || !adaptedApolloReport) return;
            const rawEv = adaptedApolloReport.evidenceByV2Id.get(v2Id);
            if (rawEv) {
              applyApolloEvidence(rawEv, adaptedApolloReport.raw.window);
            }
          }}
          onReturnToDiagnosis={(time) => {
            if (time !== null) {
              if (isApollo) seekApollo(time);
              else seekRoad(time);
            }
          }}
          onRerunDiagnosis={() => {
            if (isApollo) {
              setAdaptedApolloReport(null);
              startApolloDiagnosis();
            } else {
              setArchivedRoadReport(null);
              roadDiagnosisRun.rerun();
            }
          }}
          onScreenChange={setCockpitScreen}
          onReturnSite={() => handleReturnSite("showcase")}
          onContact={() => handleReturnSite("contact")}
          navCenter={navCenter}
          navExtraActions={navExtraActions}
          entryHeading={{
            index: "01 / 场景管理",
            line1: "导入自动驾驶日志，",
            line2: "一键开启故障诊断",
          }}
          liveHeading={{
            index: "02 / 分析工作台",
            line1: "三维场景与模块数据，",
            line2: "逐帧同步查看",
          }}
          diagnosisHeading={{
            index: "03 / 智能体诊断",
            line1: "规约监测与工具推理，",
            line2: "定位跨模块根因",
          }}
          entryCaptionSubtitle={selectedEntry.subtitle}
          entryRailToolbar={entryRailToolbar}
          renderSceneBadge={(scene) => (
            <span className="scene-rail__item-sub">
              <span className="scene-rail__item-tags">
                <em
                  className={`scene-cat-tag scene-cat-tag--${scene.category ?? "real_road"}`}
                >
                  {scene.category === "sim_fault"
                    ? "仿真示例"
                    : scene.category === "user_import"
                      ? "用户导入"
                      : "真实道路"}
                </em>
                {scene.durationS != null && (
                  <small className="scene-rail__item-meta">
                    {scene.durationS.toFixed(1)}s
                  </small>
                )}
                <small
                  className={`scene-rail__item-status ${(scene.reportCount ?? 0) > 0 ? "is-done" : ""}`}
                >
                  {(scene.reportCount ?? 0) > 0
                    ? `已诊${scene.reportCount}次`
                    : "未诊断"}
                </small>
              </span>
              {scene.sourceKind === "apollo" && scenePreviews[scene.id] ? (
                <img className="scene-preview-thumb" src={scenePreviews[scene.id]} alt="" />
              ) : null}
            </span>
          )}
          liveStageLabel={
            capabilities.has3DReconstruction
              ? {
                  title: "三维场景重建",
                  badge: !apolloEnv
                    ? "正在加载道路数据…"
                    : capabilities.hasHdMap
                      ? "高精地图已载入"
                      : "局部三维视图",
                }
              : { title: "前视视频回放", badge: roadSceneLoading ? "正在加载视频数据…" : "同步追踪" }
          }
          liveStageFooter={timelineNode}
          diagnosisStageLabel={
            capabilities.has3DReconstruction
              ? {
                  title: "故障证据三维核验",
                  badge:
                    selectedTargetId != null
                      ? `目标 #${selectedTargetId} · ${windowBounds[0].toFixed(1)}–${windowBounds[1].toFixed(1)}s`
                      : `窗口 ${windowBounds[0].toFixed(1)}–${windowBounds[1].toFixed(1)}s`,
                }
              : { title: "风险证据回放", badge: "检测框开启" }
          }
          diagnosisStageFooter={timelineNode}
          reportExtraTopActions={
            isApollo && adaptedApolloReport ? (
              <>
                <button
                  type="button"
                  onClick={() => requestCockpitScreen("live")}
                  title="带着当前证据时间与目标返回分析工作台"
                >
                  <ScanEye size={14} aria-hidden="true" />
                  返回分析工作台
                </button>
                <ApolloReportExportButton reportId={adaptedApolloReport.raw.id} />
              </>
            ) : undefined
          }
          reportBeforeAnalysisSlot={
            isApollo && adaptedApolloReport ? (
              <ApolloReportSummaryStrip
                report={adaptedApolloReport.raw}
                firstPoseS={apolloScene?.record_sha256 && apolloScene.record_sha256 === adaptedApolloReport.raw.scene.record_sha256
                  ? apolloScene.first_ego_s : undefined}
                historical={adaptedApolloReport.historical}
                onSeek={seekApollo}
                onOpenLive={() => requestCockpitScreen("live")}
              />
            ) : undefined
          }
          navigateRequest={navigateRequest}
          customStagePlayer={
            capabilities.has3DReconstruction
              ? ({ activeScreen, slots }) => (
                  <PersistentApolloStage
                    sceneId={selectedEntry.id}
                    activeScreen={activeScreen}
                    slots={slots}
                    env={apolloEnv}
                    frame={apolloFrame}
                    currentTime={apolloTime}
                    playing={apolloPlaying}
                    playheadRef={apolloTimeRef}
                    selectedTargetId={selectedTargetId ?? apolloAnalysis?.target_id ?? apolloScene?.targets?.[0] ?? null}
                    onSelectTarget={handleSelectApolloTarget}
                    pinnedPrediction={pinnedPrediction}
                    onTogglePinPrediction={handleTogglePinPrediction}
                    forecastHorizonS={forecastHorizonS}
                    onChangeForecastHorizon={setForecastHorizonS}
                    selectedModeIdx={selectedModeIdx}
                    onSelectModeIdx={setSelectedModeIdx}
                    cameraMode={cameraMode}
                    onCameraModeChange={setCameraMode}
                    layers={layers}
                    onToggleLayer={(key) =>
                      setLayers((prev) => ({ ...prev, [key]: !prev[key] }))
                    }
                    focusTrigger={focusTrigger}
                  />
                )
              : undefined
          }
        />

        {isApollo && (
          <ApolloRawDetailsModal
            open={rawModalState.open}
            initialKind={rawModalState.kind}
            scene={apolloScene}
            frame={apolloFrame}
            onClose={() => setRawModalState((s) => ({ ...s, open: false }))}
            onSeek={seekApollo}
          />
        )}

        {!cloudDemo && <ModelSettingsModal
          open={settingsModal.open}
          initialTab={settingsModal.tab}
          snapshot={modelSnapshot}
          onClose={() => setSettingsModal((s) => ({ ...s, open: false }))}
          onSnapshotUpdated={(next) => {
            setModelSnapshotOverride(next);
            bumpModelConfigRevision((v) => v + 1);
          }}
        />}
      </>
    );

  const backdropRisk: RiskLevel = isApollo
    ? (apolloAnalysis?.events.length ?? 0) > 0
      ? "medium"
      : "low"
    : (wsDiagnosis?.riskLevel ??
      deriveRoadRisk(currentRoadTelemetry, currentRoadPerception));

  return (
    <>
      <TerrainBackdrop
        view={viewPhase !== "site" ? "dashboard" : "showcase"}
        preset={terrainPreset}
        risk={backdropRisk}
      />
      <ViewTransitionStage
        phase={viewPhase}
        site={siteView}
        cockpit={cockpitView}
        onTransitionComplete={handleTransitionComplete}
      />
    </>
  );
}

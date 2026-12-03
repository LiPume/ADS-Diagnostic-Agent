import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RefObject } from "react";
import * as THREE from "three";
import {
  Compass,
  Crosshair,
  Eye,
  Layers,
  Loader2,
  Navigation,
  Pin,
  PinOff,
  RotateCcw,
} from "lucide-react";
import type { CockpitScreen } from "../cockpit/types";
import {
  evaluateForecastAtHorizon,
  fmt,
  interpolateMotionAt,
  type ApolloEnvironment,
  type Frame,
  type N,
  type PinnedPrediction,
  type Point,
} from "./data";

export type CameraMode = "follow" | "oblique" | "bev" | "free";

export type TrajectoryLayers = {
  egoHistory: boolean;
  egoPlanned: boolean;
  targetPredicted: boolean;
  targetObserved: boolean;
  bodyClearance: boolean;
};

export const DEFAULT_TRAJECTORY_LAYERS: TrajectoryLayers = {
  egoHistory: true,
  egoPlanned: true,
  targetPredicted: true,
  targetObserved: true,
  bodyClearance: true,
};

/**
 * Right-handed mapping from Apollo ENU (x East, y North, z Up; heading=0 along +x, +pi/2 along +y)
 * to Three.js (X, Y_up, Z): X = x, Y = z, Z = -y.
 * Check: (+X) x (-Z) = (0, +1, 0) = +Y_up, and rotation.y = +heading maps (+1,0,0) -> (cos h, 0, -sin h).
 */
export function apolloToThree(x: number, y: number, z = 0): THREE.Vector3 {
  return new THREE.Vector3(x, z, y === 0 ? 0 : -y);
}

type ProjectedLabel = {
  key: string;
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  boxW: number;
  boxH: number;
  side: "left" | "right";
  kind: "obstacle" | "error" | "clearance" | "tick";
  obstacleId?: number;
  selected?: boolean;
  primary: string;
  secondary?: string;
  tone?: "amber" | "emerald" | "cyan" | "coral" | "lime";
};

function decisionLabelZh(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const k = raw.trim().toUpperCase();
  const map: Record<string, string> = {
    STOP: "停车避让",
    STOP_REASON_OBSTACLE: "遇障停车",
    STOP_REASON_SIGNAL: "红灯停车",
    STOP_REASON_STOP_SIGN: "停牌停车",
    STOP_REASON_DESTINATION: "到达停车",
    LEFT_NUDGE: "向左绕障",
    RIGHT_NUDGE: "向右绕障",
    NUDGE: "横向绕障",
    OVERTAKE: "超车通过",
    YIELD: "减速让行",
    FOLLOW: "跟车行驶",
    IGNORE: "忽略",
    SIDE_PASS: "侧向通过",
  };
  return map[k] ?? raw;
}

type ObstacleVisual = {
  id: number;
  root: THREE.Group;
  shadow: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  body: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  cabin: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  roof: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  headlights: THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;
  taillights: THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;
  wheels: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshStandardMaterial>[];
  haloFrame: THREE.LineLoop<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  speedShaft: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  speedHead: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
};

function buildDashedRibbonGeometry(
  pts: { x: number; y: number }[],
  width: number,
  yHeight: number,
  dashLen = 2.8,
  gapLen = 3.0,
): THREE.BufferGeometry | null {
  if (pts.length < 2) return null;
  const positions: number[] = [];
  const indices: number[] = [];
  const half = width * 0.5;
  const cycle = dashLen + gapLen;
  let dist = 0;

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen < 1e-4) continue;
    const dx = (b.x - a.x) / segLen;
    const dy = (b.y - a.y) / segLen;
    const nx = -dy;
    const ny = dx;

    let pos = 0;
    let guard = 0;
    while (pos < segLen - 1e-5 && guard < 2000) {
      guard += 1;
      const mod = ((dist + pos) % cycle + cycle) % cycle;
      if (mod < dashLen - 1e-5) {
        const take = Math.min(segLen - pos, dashLen - mod);
        if (take > 0.08) {
          const sx = a.x + dx * pos;
          const sy = a.y + dy * pos;
          const ex = a.x + dx * (pos + take);
          const ey = a.y + dy * (pos + take);
          const p0 = apolloToThree(sx + nx * half, sy + ny * half, yHeight);
          const p1 = apolloToThree(sx - nx * half, sy - ny * half, yHeight);
          const p2 = apolloToThree(ex + nx * half, ey + ny * half, yHeight);
          const p3 = apolloToThree(ex - nx * half, ey - ny * half, yHeight);
          const base = positions.length / 3;
          positions.push(
            p0.x, p0.y, p0.z,
            p1.x, p1.y, p1.z,
            p2.x, p2.y, p2.z,
            p3.x, p3.y, p3.z,
          );
          indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
        }
        pos += Math.max(1e-3, take);
      } else {
        pos += Math.max(1e-3, Math.min(segLen - pos, cycle - mod));
      }
    }
    dist += segLen;
  }
  if (!positions.length) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function disposeObject3D(root: THREE.Object3D) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((node) => {
    if (
      node instanceof THREE.Mesh ||
      node instanceof THREE.Line ||
      node instanceof THREE.LineSegments ||
      node instanceof THREE.Points
    ) {
      if (node.geometry) geometries.add(node.geometry);
      const list = Array.isArray(node.material) ? node.material : [node.material];
      list.forEach((m) => materials.add(m));
    }
  });
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => m.dispose());
}

function clearGroup(group: THREE.Group) {
  disposeObject3D(group);
  group.clear();
}

function buildRibbonGeometry(
  pts: { x: number; y: number }[],
  width: number,
  yHeight: number,
  fadeTail = false,
): THREE.BufferGeometry | null {
  if (pts.length < 2) return null;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const half = width * 0.5;

  for (let i = 0; i < pts.length; i += 1) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    let dx = next.x - prev.x;
    let dy = next.y - prev.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-5) {
      dx = 1;
      dy = 0;
    } else {
      dx /= len;
      dy /= len;
    }
    const nx = -dy;
    const ny = dx;
    const left = apolloToThree(pts[i].x + nx * half, pts[i].y + ny * half, yHeight);
    const right = apolloToThree(pts[i].x - nx * half, pts[i].y - ny * half, yHeight);
    positions.push(left.x, left.y, left.z, right.x, right.y, right.z);

    const t = i / (pts.length - 1);
    const intensity = fadeTail ? 0.25 + 0.75 * t : 1.0;
    colors.push(intensity, intensity, intensity, intensity, intensity, intensity);

    if (i < pts.length - 1) {
      const base = i * 2;
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function addDirectionChevrons(
  group: THREE.Group,
  pts: { x: number; y: number }[],
  color: number,
  yHeight: number,
  spacingM = 6.5,
  scale = 0.65,
) {
  if (pts.length < 2) return;
  let accum = spacingM * 0.45;
  const shape = new THREE.BufferGeometry();
  const verts = new Float32Array([
    0.75 * scale, 0, 0,
    -0.55 * scale, 0, -0.52 * scale,
    -0.22 * scale, 0, 0,
    0.75 * scale, 0, 0,
    -0.22 * scale, 0, 0,
    -0.55 * scale, 0, 0.52 * scale,
  ]);
  shape.setAttribute("position", new THREE.BufferAttribute(verts, 3));
  const mat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen < 1e-3) continue;
    const heading = Math.atan2(b.y - a.y, b.x - a.x);
    while (accum <= segLen) {
      const u = accum / segLen;
      const px = a.x + (b.x - a.x) * u;
      const py = a.y + (b.y - a.y) * u;
      const mesh = new THREE.Mesh(shape.clone(), mat.clone());
      mesh.position.copy(apolloToThree(px, py, yHeight));
      mesh.rotation.y = heading;
      group.add(mesh);
      accum += spacingM;
    }
    accum -= segLen;
  }
  shape.dispose();
  mat.dispose();
}

function buildEgoVehicle(): {
  root: THREE.Group;
  brakeMat: THREE.MeshBasicMaterial;
} {
  const root = new THREE.Group();
  // Apollo pose is at rear axle; shift car center forward by wheelbase/2 = 1.3486m
  const shiftX = 2.697298 / 2;
  const bodyGroup = new THREE.Group();
  bodyGroup.position.set(shiftX, 0, 0);

  // Soft ground contact shadow (Tesla / Waymo SR style)
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(5.15, 2.38),
    new THREE.MeshBasicMaterial({
      color: 0x040b10,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.025;
  bodyGroup.add(shadow);

  // Lower sculpted EV sedan body (4.70m x 2.02m, pearlescent white)
  const chassisMat = new THREE.MeshStandardMaterial({
    color: 0xf4f8fc,
    roughness: 0.24,
    metalness: 0.16,
  });
  const chassis = new THREE.Mesh(new THREE.BoxGeometry(4.72, 0.52, 2.02), chassisMat);
  chassis.position.y = 0.48;
  bodyGroup.add(chassis);

  // Subtle hood/trunk shoulder contour
  const upperDeck = new THREE.Mesh(
    new THREE.BoxGeometry(4.42, 0.2, 1.92),
    new THREE.MeshStandardMaterial({ color: 0xeaf2f8, roughness: 0.22, metalness: 0.2 }),
  );
  upperDeck.position.set(-0.04, 0.82, 0);
  bodyGroup.add(upperDeck);

  // Dark smoked-glass greenhouse cabin
  const cabin = new THREE.Mesh(
    new THREE.BoxGeometry(2.38, 0.52, 1.66),
    new THREE.MeshStandardMaterial({
      color: 0x162b3a,
      roughness: 0.12,
      metalness: 0.55,
    }),
  );
  cabin.position.set(-0.22, 1.15, 0);
  bodyGroup.add(cabin);

  // Sleek pearlescent roof panel (gives unmistakable EV silhouette from BEV & 3D!)
  const roofCap = new THREE.Mesh(
    new THREE.BoxGeometry(1.64, 0.06, 1.54),
    new THREE.MeshStandardMaterial({ color: 0xeef5fa, roughness: 0.25, metalness: 0.18 }),
  );
  roofCap.position.set(-0.28, 1.43, 0);
  bodyGroup.add(roofCap);

  // Subtle autonomous-driving roof sensor puck + halo ring
  const puck = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.22, 0.12, 18),
    new THREE.MeshStandardMaterial({ color: 0x26b7e8, roughness: 0.22, metalness: 0.35 }),
  );
  puck.position.set(-0.05, 1.51, 0);
  bodyGroup.add(puck);

  // Subtle cyan ground framing outline underneath ego so its exact footprint reads cleanly
  const egoFootprintPts = [
    new THREE.Vector3(-2.42, 0.045, -1.06),
    new THREE.Vector3(2.42, 0.045, -1.06),
    new THREE.Vector3(2.42, 0.045, 1.06),
    new THREE.Vector3(-2.42, 0.045, 1.06),
  ];
  bodyGroup.add(
    new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(egoFootprintPts),
      new THREE.LineBasicMaterial({ color: 0x56ccf2, transparent: true, opacity: 0.62 }),
    ),
  );

  // 4 tires with alloy hubs
  const wheelGeom = new THREE.CylinderGeometry(0.34, 0.34, 0.24, 18);
  wheelGeom.rotateX(Math.PI / 2);
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x111a20, roughness: 0.78 });
  const rimGeom = new THREE.CylinderGeometry(0.18, 0.18, 0.255, 14);
  rimGeom.rotateX(Math.PI / 2);
  const rimMat = new THREE.MeshStandardMaterial({ color: 0x9cb4c4, roughness: 0.35, metalness: 0.6 });
  for (const wx of [-1.36, 1.36]) {
    for (const wz of [-0.96, 0.96]) {
      const wheel = new THREE.Mesh(wheelGeom, wheelMat);
      wheel.position.set(wx, 0.34, wz);
      const rim = new THREE.Mesh(rimGeom, rimMat);
      rim.position.set(wx, 0.34, wz);
      bodyGroup.add(wheel, rim);
    }
  }

  // LED headlights + soft tapered headlight glow on asphalt
  const headMat = new THREE.MeshBasicMaterial({ color: 0xf4fcff });
  for (const hz of [-0.7, 0.7]) {
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.38), headMat);
    lamp.position.set(2.36, 0.56, hz);
    bodyGroup.add(lamp);
  }
  const beamVerts = new Float32Array([
    2.36, 0.032, -0.82,
    2.36, 0.032, 0.82,
    9.2, 0.032, 2.05,
    2.36, 0.032, -0.82,
    9.2, 0.032, 2.05,
    9.2, 0.032, -2.05,
  ]);
  const beamGeom = new THREE.BufferGeometry();
  beamGeom.setAttribute("position", new THREE.BufferAttribute(beamVerts, 3));
  bodyGroup.add(
    new THREE.Mesh(
      beamGeom,
      new THREE.MeshBasicMaterial({
        color: 0x7adcf8,
        transparent: true,
        opacity: 0.08,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    ),
  );

  // Full-width LED taillight bar
  const brakeMat = new THREE.MeshBasicMaterial({ color: 0xa62639 });
  const tailBar = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.13, 1.72), brakeMat);
  tailBar.position.set(-2.36, 0.58, 0);
  bodyGroup.add(tailBar);

  root.add(bodyGroup);
  return { root, brakeMat };
}

function createObstacleVisual(id: number): ObstacleVisual {
  const root = new THREE.Group();
  root.userData.obstacleId = id;

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.12, 1.18),
    new THREE.MeshBasicMaterial({
      color: 0x040b10,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.025;

  const body = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({
      color: 0x5b96b8,
      roughness: 0.3,
      metalness: 0.2,
    }),
  );
  body.userData.obstacleId = id;

  const cabin = new THREE.Mesh(
    new THREE.BoxGeometry(0.52, 0.38, 0.82),
    new THREE.MeshStandardMaterial({
      color: 0x162b38,
      roughness: 0.15,
      metalness: 0.5,
    }),
  );
  cabin.userData.obstacleId = id;

  const roof = new THREE.Mesh(
    new THREE.BoxGeometry(0.36, 0.05, 0.74),
    new THREE.MeshStandardMaterial({
      color: 0x9dc2d6,
      roughness: 0.32,
      metalness: 0.18,
    }),
  );
  roof.userData.obstacleId = id;

  const headlights = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 0.12, 0.72),
    new THREE.MeshBasicMaterial({ color: 0xf4fcff }),
  );
  const taillights = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 0.12, 0.76),
    new THREE.MeshBasicMaterial({ color: 0xe64553 }),
  );

  const wheelGeom = new THREE.CylinderGeometry(0.31, 0.31, 0.22, 14);
  wheelGeom.rotateX(Math.PI / 2);
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x10191f, roughness: 0.8 });
  const wheels: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshStandardMaterial>[] = [];
  for (let i = 0; i < 4; i += 1) {
    const w = new THREE.Mesh(wheelGeom, wheelMat);
    wheels.push(w);
  }

  // Sleek ground-level rectangular highlight frame (NEVER obscures car body/wheels!)
  const haloPts = [
    new THREE.Vector3(-0.56, 0.048, -0.58),
    new THREE.Vector3(0.56, 0.048, -0.58),
    new THREE.Vector3(0.56, 0.048, 0.58),
    new THREE.Vector3(-0.56, 0.048, 0.58),
  ];
  const haloFrame = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(haloPts),
    new THREE.LineBasicMaterial({ color: 0xf7c948, transparent: true, opacity: 0.92 }),
  );
  haloFrame.visible = false;

  // Flat ground velocity arrow (clean & subtle on asphalt, never clutters car roof)
  const speedShaft = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 0.16),
    new THREE.MeshBasicMaterial({
      color: 0x5eead4,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  speedShaft.rotation.x = -Math.PI / 2;

  const arrowVerts = new Float32Array([
    0.55, 0, 0,
    -0.25, 0, -0.34,
    -0.25, 0, 0.34,
  ]);
  const arrowGeom = new THREE.BufferGeometry();
  arrowGeom.setAttribute("position", new THREE.BufferAttribute(arrowVerts, 3));
  const speedHead = new THREE.Mesh(
    arrowGeom,
    new THREE.MeshBasicMaterial({
      color: 0x5eead4,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );

  root.add(shadow, body, cabin, roof, headlights, taillights, ...wheels, haloFrame, speedShaft, speedHead);
  return { id, root, shadow, body, cabin, roof, headlights, taillights, wheels, haloFrame, speedShaft, speedHead };
}

function buildMapIntoGroup(group: THREE.Group, env: ApolloEnvironment | undefined) {
  clearGroup(group);
  if (!env) return;

  if (!env.map.available) {
    // Truthful fallback: local 3D metric scale rings around scene bounds center
    const cx = (env.bounds.min_x + env.bounds.max_x) * 0.5;
    const cy = (env.bounds.min_y + env.bounds.max_y) * 0.5;
    const center = apolloToThree(cx, cy, 0);
    [15, 30, 50, 75].forEach((r) => {
      const pts = Array.from({ length: 72 }, (_, idx) => {
        const a = (idx / 72) * Math.PI * 2;
        return new THREE.Vector3(
          center.x + Math.cos(a) * r,
          0.025,
          center.z + Math.sin(a) * r,
        );
      });
      group.add(
        new THREE.LineLoop(
          new THREE.BufferGeometry().setFromPoints(pts),
          new THREE.LineBasicMaterial({
            color: 0x4b8792,
            transparent: true,
            opacity: 0.34,
            depthWrite: false,
          }),
        ),
      );
    });
    return;
  }

  // 1. Junction asphalt decks
  for (const junc of env.map.junctions) {
    if (junc.points.length < 3) continue;
    const shape = new THREE.Shape(
      junc.points.map(([x, y]) => new THREE.Vector2(x, y)),
    );
    const geom = new THREE.ShapeGeometry(shape);
    const pos = geom.attributes.position;
    for (let i = 0; i < pos.count; i += 1) {
      const px = pos.getX(i);
      const py = pos.getY(i);
      pos.setXYZ(i, px, 0.012, -py);
    }
    geom.computeVertexNormals();
    group.add(
      new THREE.Mesh(
        geom,
        new THREE.MeshStandardMaterial({
          color: 0x22323d,
          roughness: 0.84,
          metalness: 0.06,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      ),
    );
  }

  // 2. Lane asphalt ribbons & crisp ground-hugging MESH markings (never 1px hairline!)
  for (const lane of env.map.lanes) {
    for (const seg of lane.center) {
      const pts = seg.map(([x, y]) => ({ x, y }));
      const roadGeom = buildRibbonGeometry(pts, 3.74, 0.015, false);
      if (roadGeom) {
        group.add(
          new THREE.Mesh(
            roadGeom,
            new THREE.MeshStandardMaterial({
              color: 0x23333e,
              roughness: 0.82,
              metalness: 0.05,
              side: THREE.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
      // Subtle lane-center guidance dash
      const centerDash = buildDashedRibbonGeometry(pts, 0.06, 0.022, 1.4, 3.8);
      if (centerDash) {
        group.add(
          new THREE.Mesh(
            centerDash,
            new THREE.MeshBasicMaterial({
              color: 0x4f7685,
              transparent: true,
              opacity: 0.24,
              side: THREE.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
    }

    const addBoundary = (polylines: [number, number][][], kind: string) => {
      if (kind === "VIRTUAL") return;
      for (const poly of polylines) {
        if (poly.length < 2) continue;
        const pts = poly.map(([x, y]) => ({ x, y }));
        if (kind === "CURB") {
          const curbRibbon = buildRibbonGeometry(pts, 0.42, 0.068, false);
          if (curbRibbon) {
            group.add(
              new THREE.Mesh(
                curbRibbon,
                new THREE.MeshStandardMaterial({
                  color: 0x466270,
                  roughness: 0.62,
                  metalness: 0.08,
                  side: THREE.DoubleSide,
                }),
              ),
            );
          }
          const curbEdge = buildRibbonGeometry(pts, 0.11, 0.075, false);
          if (curbEdge) {
            group.add(
              new THREE.Mesh(
                curbEdge,
                new THREE.MeshBasicMaterial({
                  color: 0xc0dce3,
                  transparent: true,
                  opacity: 0.78,
                  side: THREE.DoubleSide,
                  depthWrite: false,
                }),
              ),
            );
          }
        } else if (kind.includes("YELLOW")) {
          const yellowRibbon = buildRibbonGeometry(pts, 0.16, 0.032, false);
          if (yellowRibbon) {
            group.add(
              new THREE.Mesh(
                yellowRibbon,
                new THREE.MeshBasicMaterial({
                  color: 0xf5c44f,
                  transparent: true,
                  opacity: 0.9,
                  side: THREE.DoubleSide,
                  depthWrite: false,
                }),
              ),
            );
          }
        } else if (kind === "SOLID_WHITE") {
          const whiteRibbon = buildRibbonGeometry(pts, 0.15, 0.032, false);
          if (whiteRibbon) {
            group.add(
              new THREE.Mesh(
                whiteRibbon,
                new THREE.MeshBasicMaterial({
                  color: 0xe4f3f7,
                  transparent: true,
                  opacity: 0.86,
                  side: THREE.DoubleSide,
                  depthWrite: false,
                }),
              ),
            );
          }
        } else {
          // Crisp dashed white lane divider ribbon (Waymo/Tesla style)
          const dashRibbon = buildDashedRibbonGeometry(pts, 0.15, 0.032, 3.0, 3.2);
          if (dashRibbon) {
            group.add(
              new THREE.Mesh(
                dashRibbon,
                new THREE.MeshBasicMaterial({
                  color: 0xd9eef4,
                  transparent: true,
                  opacity: 0.85,
                  side: THREE.DoubleSide,
                  depthWrite: false,
                }),
              ),
            );
          }
        }
      }
    };

    addBoundary(lane.left, lane.left_type);
    addBoundary(lane.right, lane.right_type);
  }

  // 3. Crosswalks
  for (const cw of env.map.crosswalks) {
    if (cw.points.length < 3) continue;
    const pts = [...cw.points, cw.points[0]].map(([x, y]) => ({ x, y }));
    const cwRibbon = buildRibbonGeometry(pts, 0.24, 0.038, false);
    if (cwRibbon) {
      group.add(
        new THREE.Mesh(
          cwRibbon,
          new THREE.MeshBasicMaterial({
            color: 0xe4f6f2,
            transparent: true,
            opacity: 0.78,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        ),
      );
    }
  }

  // 4. Stop lines & traffic control markers
  const features = [
    ...env.map.signals,
    ...env.map.stop_signs,
    ...env.map.yields,
  ];
  for (const feat of features) {
    const color =
      feat.kind === "signal"
        ? 0xff7b72
        : feat.kind === "stop_sign"
          ? 0xf2645a
          : 0xf4c152;
    for (const sl of feat.stop_lines) {
      const stopPts = sl.map(([x, y]) => ({ x, y }));
      const bar = buildRibbonGeometry(stopPts, 0.42, 0.04, false);
      if (bar) {
        group.add(
          new THREE.Mesh(
            bar,
            new THREE.MeshBasicMaterial({
              color,
              transparent: true,
              opacity: 0.88,
              side: THREE.DoubleSide,
            }),
          ),
        );
      }
      if (sl.length > 0) {
        const anchor = apolloToThree(sl[0][0], sl[0][1], 0);
        const pole = new THREE.Mesh(
          new THREE.CylinderGeometry(0.06, 0.08, 3.2, 8),
          new THREE.MeshStandardMaterial({ color: 0x7d9da0 }),
        );
        pole.position.set(anchor.x, 1.6, anchor.z);
        const lamp = new THREE.Mesh(
          new THREE.SphereGeometry(0.24, 12, 12),
          new THREE.MeshBasicMaterial({ color }),
        );
        lamp.position.set(anchor.x, 3.3, anchor.z);
        group.add(pole, lamp);
      }
    }
  }
}

export type PersistentApolloStageProps = {
  sceneId: string;
  activeScreen: CockpitScreen;
  slots: Record<CockpitScreen, RefObject<HTMLElement | null>>;
  env?: ApolloEnvironment;
  frame?: Frame;
  currentTime: number;
  selectedTargetId: N;
  onSelectTarget: (id: N) => void;
  pinnedPrediction: PinnedPrediction | null;
  onTogglePinPrediction: () => void;
  forecastHorizonS: number;
  onChangeForecastHorizon: (h: number) => void;
  selectedModeIdx: number;
  onSelectModeIdx: (idx: number) => void;
  cameraMode: CameraMode;
  onCameraModeChange: (mode: CameraMode) => void;
  layers: TrajectoryLayers;
  onToggleLayer: (key: keyof TrajectoryLayers) => void;
  focusTrigger?: number;
};

export function PersistentApolloStage({
  sceneId,
  activeScreen,
  slots,
  env,
  frame,
  currentTime,
  selectedTargetId,
  onSelectTarget,
  pinnedPrediction,
  onTogglePinPrediction,
  forecastHorizonS,
  onChangeForecastHorizon,
  selectedModeIdx,
  onSelectModeIdx,
  cameraMode,
  onCameraModeChange,
  layers,
  onToggleLayer,
  focusTrigger = 0,
}: PersistentApolloStageProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const parkingRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [webglError, setWebglError] = useState(false);
  const [layerMenuOpen, setLayerMenuOpen] = useState(false);
  const [labels, setLabels] = useState<ProjectedLabel[]>([]);
  const [renderedSceneId, setRenderedSceneId] = useState<string>("");

  // Reparent the single persistent DOM host into the active screen's videoSlotRef!
  useLayoutEffect(() => {
    const host = hostRef.current;
    const targetSlot = slots[activeScreen]?.current ?? parkingRef.current;
    if (!host || !targetSlot || host.parentElement === targetSlot) return;
    targetSlot.appendChild(host);
  });

  useEffect(
    () => () => {
      const host = hostRef.current;
      const parking = parkingRef.current;
      if (host && parking && host.parentElement !== parking) {
        parking.appendChild(host);
      }
    },
    [],
  );

  // Orbit / Pan / Zoom camera rig state (preserved smoothly across frames!)
  const rigRef = useRef({
    yawOffset: 0,
    pitch: 0.46,
    distance: 26,
    panX: 0,
    panZ: 0,
    target: new THREE.Vector3(0, 0.8, 0),
    camPos: new THREE.Vector3(-22, 12, 0),
    initializedScene: "",
  });
  const dragRef = useRef<{
    mode: "orbit" | "pan";
    startX: number;
    startY: number;
    yaw0: number;
    pitch0: number;
    panX0: number;
    panZ0: number;
    moved: boolean;
  } | null>(null);

  const runtimeRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    grid: THREE.GridHelper;
    mapGroup: THREE.Group;
    actorsGroup: THREE.Group;
    egoMesh: THREE.Group;
    egoBrakeMat: THREE.MeshBasicMaterial;
    obstaclesMap: Map<number, ObstacleVisual>;
    overlayGroup: THREE.Group;
    raycaster: THREE.Raycaster;
    size: { width: number; height: number };
  } | null>(null);

  // Active prediction source for the focused target (pinned version takes priority!)
  const activePrediction = useMemo(() => {
    if (
      pinnedPrediction &&
      (selectedTargetId === null || pinnedPrediction.targetId === selectedTargetId)
    ) {
      return pinnedPrediction;
    }
    if (!frame?.predictions.length) return null;
    if (selectedTargetId !== null) {
      return frame.predictions.find((p) => p.id === selectedTargetId) ?? null;
    }
    return frame.predictions[0] ?? null;
  }, [frame?.predictions, pinnedPrediction, selectedTargetId]);

  const activeTargetId =
    selectedTargetId ??
    (pinnedPrediction ? pinnedPrediction.targetId : null) ??
    (activePrediction
      ? "targetId" in activePrediction
        ? activePrediction.targetId
        : activePrediction.id
      : null);

  const forecastEval = useMemo(
    () => evaluateForecastAtHorizon(activePrediction, forecastHorizonS, selectedModeIdx),
    [activePrediction, forecastHorizonS, selectedModeIdx],
  );

  // Initialize single Three.js WebGL context once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || runtimeRef.current) return;
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        powerPreference: "high-performance",
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x0c1922);
      scene.fog = new THREE.FogExp2(0x0c1922, 0.00145);

      const camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.4, 650);

      // 3-point studio lighting (Waymo / Tesla SR clarity)
      const hemi = new THREE.HemisphereLight(0xf0f8ff, 0x1a303b, 1.55);
      const keyLight = new THREE.DirectionalLight(0xfff7eb, 1.35);
      keyLight.position.set(-40, 80, 35);
      const rimLight = new THREE.DirectionalLight(0x7cd4f5, 0.55);
      rimLight.position.set(45, 35, -35);
      scene.add(hemi, keyLight, rimLight);

      const grid = new THREE.GridHelper(320, 32, 0x2c5764, 0x152f38);
      const gmats = Array.isArray(grid.material) ? grid.material : [grid.material];
      gmats.forEach((m) => {
        m.transparent = true;
        m.opacity = 0.24;
        m.depthWrite = false;
      });
      scene.add(grid);

      const mapGroup = new THREE.Group();
      const actorsGroup = new THREE.Group();
      const overlayGroup = new THREE.Group();
      const { root: egoMesh, brakeMat: egoBrakeMat } = buildEgoVehicle();
      actorsGroup.add(egoMesh);

      scene.add(mapGroup, overlayGroup, actorsGroup);

      runtimeRef.current = {
        renderer,
        scene,
        camera,
        grid,
        mapGroup,
        actorsGroup,
        egoMesh,
        egoBrakeMat,
        obstaclesMap: new Map(),
        overlayGroup,
        raycaster: new THREE.Raycaster(),
        size: { width: 640, height: 360 },
      };
      setWebglError(false);
    } catch {
      setWebglError(true);
    }

    return () => {
      const rt = runtimeRef.current;
      if (!rt) return;
      disposeObject3D(rt.scene);
      rt.renderer.dispose();
      runtimeRef.current = null;
    };
  }, []);

  // Resize observer on host container (updates cleanly whenever reparented across 01/02/03/04!)
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const syncSize = () => {
      const rt = runtimeRef.current;
      if (!rt) return;
      const rect = host.getBoundingClientRect();
      const width = Math.max(Math.round(rect.width), 280);
      const height = Math.max(Math.round(rect.height), 180);
      rt.size = { width, height };
      rt.camera.aspect = width / height;
      rt.camera.updateProjectionMatrix();
      rt.renderer.setSize(width, height, false);
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(host);
    return () => ro.disconnect();
  }, [activeScreen]);

  // Rebuild static HD Map geometry only when scene / environment changes
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt) return;
    buildMapIntoGroup(rt.mapGroup, env);
    // Clear pooled obstacles from previous scene
    rt.obstaclesMap.forEach((vis) => {
      rt.actorsGroup.remove(vis.root);
      disposeObject3D(vis.root);
    });
    rt.obstaclesMap.clear();
    rigRef.current.initializedScene = "";
    rigRef.current.panX = 0;
    rigRef.current.panZ = 0;
    if (!env || env.scene_id !== sceneId) {
      setRenderedSceneId("");
      return;
    }
    let cancelled = false;
    const raf1 = requestAnimationFrame(() => {
      if (!cancelled) setRenderedSceneId(sceneId);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
    };
  }, [env, sceneId]);

  // Auto-frame helper ("聚焦目标" / anomaly focus)
  const focusKeyElements = useCallback(() => {
    const pose = interpolateMotionAt(env, currentTime);
    const ego = pose?.ego ?? frame?.ego;
    if (!ego || ego.x == null || ego.y == null) return;
    const pts: [number, number][] = [[ego.x, ego.y]];
    if (activeTargetId !== null) {
      const obs =
        pose?.obstacles.find((o) => o.id === activeTargetId) ??
        frame?.objects.find((o) => o.id === activeTargetId);
      if (obs && obs.x != null && obs.y != null) pts.push([obs.x, obs.y]);
    }
    if (forecastEval.computable && forecastEval.forecastXY && forecastEval.observedXY) {
      pts.push(forecastEval.forecastXY, forecastEval.observedXY);
    }
    if (pts.length <= 1) {
      rigRef.current.panX = 0;
      rigRef.current.panZ = 0;
      rigRef.current.distance = 26;
      return;
    }
    const minX = Math.min(...pts.map((p) => p[0]));
    const maxX = Math.max(...pts.map((p) => p[0]));
    const minY = Math.min(...pts.map((p) => p[1]));
    const maxY = Math.max(...pts.map((p) => p[1]));
    const span = Math.max(18, Math.hypot(maxX - minX, maxY - minY));
    const mid = apolloToThree((minX + maxX) * 0.5, (minY + maxY) * 0.5, 0.6);
    const egoThree = apolloToThree(ego.x, ego.y, 0.6);
    const heading = ego.heading ?? 0;
    const fwdX = Math.cos(heading);
    const fwdZ = -Math.sin(heading);
    const nextMode = cameraMode === "follow" ? "oblique" : cameraMode;
    const fwdLead = nextMode === "bev" ? 14 : 10;
    rigRef.current.panX = mid.x - (egoThree.x + fwdX * fwdLead);
    rigRef.current.panZ = mid.z - (egoThree.z + fwdZ * fwdLead);
    rigRef.current.distance = Math.min(105, Math.max(24, span * 1.32));
    if (cameraMode === "follow") {
      onCameraModeChange("oblique");
    }
  }, [
    activeTargetId,
    cameraMode,
    currentTime,
    env,
    forecastEval,
    frame?.ego,
    frame?.objects,
    onCameraModeChange,
  ]);

  const handledFocusRef = useRef<{ trigger: number; frameSynced: boolean }>({
    trigger: 0,
    frameSynced: true,
  });

  useEffect(() => {
    if (focusTrigger <= 0) return;
    const frameAligned = Boolean(frame && Math.abs(frame.t_s - currentTime) < 0.08);
    if (handledFocusRef.current.trigger !== focusTrigger) {
      handledFocusRef.current = { trigger: focusTrigger, frameSynced: frameAligned };
      focusKeyElements();
      return;
    }
    if (!handledFocusRef.current.frameSynced && frameAligned) {
      handledFocusRef.current.frameSynced = true;
      focusKeyElements();
    }
  }, [currentTime, focusKeyElements, focusTrigger, frame]);

  const resetCamera = useCallback(() => {
    rigRef.current.yawOffset = 0;
    rigRef.current.pitch = 0.46;
    rigRef.current.distance = 26;
    rigRef.current.panX = 0;
    rigRef.current.panZ = 0;
    onCameraModeChange("follow");
  }, [onCameraModeChange]);

  // Rebuild trajectory / error / clearance overlays whenever frame, layers, horizon, or pin changes
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt) return;
    clearGroup(rt.overlayGroup);

    const pose = interpolateMotionAt(env, currentTime);

    // 1. Ego History Trail (quiet muted slate trail behind ego)
    if (layers.egoHistory) {
      const trailPts =
        pose?.trail && pose.trail.length >= 2
          ? pose.trail
          : (frame?.trail ?? []).filter(
              (p): p is { x: number; y: number } =>
                typeof p.x === "number" && typeof p.y === "number",
            );
      const ribbon = buildRibbonGeometry(trailPts, 0.4, 0.036, true);
      if (ribbon) {
        rt.overlayGroup.add(
          new THREE.Mesh(
            ribbon,
            new THREE.MeshBasicMaterial({
              color: 0x6ea8ff,
              vertexColors: true,
              transparent: true,
              opacity: 0.3,
              side: THREE.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
    }

    // 2. Ego Future Planned Corridor (Tesla FSD / Waymo glowing blue lane carpet + chevrons)
    if (layers.egoPlanned && frame?.planning?.points.length) {
      const planPts = frame.planning.points.filter(
        (p): p is Point & { x: number; y: number } =>
          typeof p.x === "number" && typeof p.y === "number",
      );
      const corridor = buildRibbonGeometry(planPts, 1.66, 0.048, false);
      if (corridor) {
        rt.overlayGroup.add(
          new THREE.Mesh(
            corridor,
            new THREE.MeshBasicMaterial({
              color: 0x38bdf8,
              transparent: true,
              opacity: 0.24,
              side: THREE.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
      const centerRibbon = buildRibbonGeometry(planPts, 0.22, 0.056, false);
      if (centerRibbon) {
        rt.overlayGroup.add(
          new THREE.Mesh(
            centerRibbon,
            new THREE.MeshBasicMaterial({
              color: 0x7ee8ff,
              transparent: true,
              opacity: 0.88,
              side: THREE.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
      addDirectionChevrons(rt.overlayGroup, planPts, 0xc7f5ff, 0.068, 7.0, 0.62);
    }

    // 3. Target Predicted Trajectories (warm amber ribbon + milestone markers)
    if (layers.targetPredicted && activePrediction?.modes.length) {
      activePrediction.modes.forEach((mode, idx) => {
        const mPts = mode.points.filter(
          (p): p is Point & { x: number; y: number } =>
            typeof p.x === "number" && typeof p.y === "number",
        );
        if (mPts.length < 2) return;
        const isSelectedMode = idx === Math.min(selectedModeIdx, activePrediction.modes.length - 1);
        const prob = typeof mode.probability === "number" ? mode.probability : 0.5;
        const width = isSelectedMode ? 0.52 : Math.max(0.18, 0.34 * prob);
        const opacity = isSelectedMode ? 0.56 : Math.max(0.22, 0.42 * prob);
        const color = isSelectedMode ? 0xf59e0b : 0xd99b52;
        const ribbon = buildRibbonGeometry(mPts, width, 0.072 + idx * 0.004, false);
        if (ribbon) {
          rt.overlayGroup.add(
            new THREE.Mesh(
              ribbon,
              new THREE.MeshBasicMaterial({
                color,
                transparent: true,
                opacity,
                side: THREE.DoubleSide,
                depthWrite: false,
              }),
            ),
          );
        }
        if (isSelectedMode) {
          addDirectionChevrons(rt.overlayGroup, mPts, 0xfde68a, 0.085, 5.5, 0.55);
          [1, 2, 3].forEach((sec) => {
            const tick = mPts.find((p) => typeof p.dt === "number" && Math.abs(p.dt - sec) < 0.08);
            if (tick) {
              const dot = new THREE.Mesh(
                new THREE.SphereGeometry(0.18, 10, 10),
                new THREE.MeshBasicMaterial({ color: 0xfcd34d }),
              );
              dot.position.copy(apolloToThree(tick.x, tick.y, 0.13));
              rt.overlayGroup.add(dot);
            }
          });
        }
      });
    }

    // 4. Target Post-hoc Actual Observed Trajectory (crisp emerald dashed ribbon mesh!)
    if (layers.targetObserved && activePrediction) {
      const obsPts =
        "observedSamples" in activePrediction
          ? activePrediction.observedSamples
          : (activePrediction.observed_samples ?? activePrediction.observed_track ?? []);
      const validObs = obsPts.filter(
        (p): p is { x: number; y: number; dt?: N } =>
          typeof p.x === "number" && typeof p.y === "number",
      );
      if (validObs.length >= 2) {
        const dashedMesh = buildDashedRibbonGeometry(validObs, 0.24, 0.084, 1.5, 1.1);
        if (dashedMesh) {
          rt.overlayGroup.add(
            new THREE.Mesh(
              dashedMesh,
              new THREE.MeshBasicMaterial({
                color: 0x34d399,
                transparent: true,
                opacity: 0.92,
                side: THREE.DoubleSide,
                depthWrite: false,
              }),
            ),
          );
        }
      }
    }

    // 5. Forecast vs Observation Error Tether & Ghost Poses at +horizonS
    if (
      (layers.targetPredicted || layers.targetObserved) &&
      forecastEval.computable &&
      forecastEval.forecastXY &&
      forecastEval.observedXY
    ) {
      const [fx, fy] = forecastEval.forecastXY;
      const [ox, oy] = forecastEval.observedXY;
      const pPred = apolloToThree(fx, fy, 0.55);
      const pObs = apolloToThree(ox, oy, 0.55);

      // Ghost predicted box (amber wireframe)
      const ghostBoxGeom = new THREE.BoxGeometry(3.8, 1.35, 1.82);
      const predGhost = new THREE.LineSegments(
        new THREE.EdgesGeometry(ghostBoxGeom),
        new THREE.LineBasicMaterial({ color: 0xffb347 }),
      );
      predGhost.position.set(pPred.x, 0.72, pPred.z);
      rt.overlayGroup.add(predGhost);

      // Ghost observed box (emerald wireframe)
      const obsGhost = new THREE.LineSegments(
        new THREE.EdgesGeometry(ghostBoxGeom),
        new THREE.LineBasicMaterial({ color: 0x4ee6b8 }),
      );
      obsGhost.position.set(pObs.x, 0.72, pObs.z);
      rt.overlayGroup.add(obsGhost);
      ghostBoxGeom.dispose();

      // Error connecting vector ribbon + spheres
      const errRibbon = buildRibbonGeometry(
        [
          { x: fx, y: fy },
          { x: ox, y: oy },
        ],
        0.26,
        0.55,
        false,
      );
      if (errRibbon) {
        rt.overlayGroup.add(
          new THREE.Mesh(
            errRibbon,
            new THREE.MeshBasicMaterial({
              color: 0xff6b6b,
              transparent: true,
              opacity: 0.95,
              side: THREE.DoubleSide,
              depthWrite: false,
            }),
          ),
        );
      }
      for (const [pt, col] of [
        [pPred, 0xffb347],
        [pObs, 0x4ee6b8],
      ] as const) {
        const node = new THREE.Mesh(
          new THREE.SphereGeometry(0.32, 12, 12),
          new THREE.MeshBasicMaterial({ color: col }),
        );
        node.position.copy(pt);
        rt.overlayGroup.add(node);
      }
    }

    // 6. Vehicle Spacing Footprint & Ground-Level Bumper Distance Bridge (red if <1.5m!)
    const cg = frame?.clearance_geometry;
    if (layers.bodyClearance && cg?.computable) {
      const drawOutline = (corners: [number, number][] | null | undefined, color: number, y: number, opacity = 0.72) => {
        if (!corners || corners.length < 3) return;
        const pts = [...corners, corners[0]].map(([x, cy]) => apolloToThree(x, cy, y));
        rt.overlayGroup.add(
          new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(pts),
            new THREE.LineBasicMaterial({ color, transparent: true, opacity }),
          ),
        );
      };
      drawOutline(cg.ego_corners, 0x7dd3fc, 0.075, 0.65);

      const targetGeom =
        activeTargetId !== null ? cg.targets[String(activeTargetId)] : Object.values(cg.targets)[0];
      if (targetGeom?.computable) {
        const actualDist = targetGeom.actual_m ?? 99;
        const bridgeColor =
          actualDist <= 1.5 ? 0xff4d5e : actualDist <= 4.0 ? 0xf59e0b : 0x34d399;
        drawOutline(targetGeom.target_corners, actualDist <= 1.5 ? 0xff6b7a : 0xfcd34d, 0.075, 0.78);
        if (targetGeom.actual_line) {
          const [[ax, ay], [bx, by]] = targetGeom.actual_line;
          const calRibbon = buildRibbonGeometry(
            [
              { x: ax, y: ay },
              { x: bx, y: by },
            ],
            0.22,
            0.12,
            false,
          );
          if (calRibbon) {
            rt.overlayGroup.add(
              new THREE.Mesh(
                calRibbon,
                new THREE.MeshBasicMaterial({
                  color: bridgeColor,
                  side: THREE.DoubleSide,
                }),
              ),
            );
          }
          for (const [ex, ey] of [
            [ax, ay],
            [bx, by],
          ] as const) {
            const cap = new THREE.Mesh(
              new THREE.SphereGeometry(0.18, 10, 10),
              new THREE.MeshBasicMaterial({ color: bridgeColor }),
            );
            cap.position.copy(apolloToThree(ex, ey, 0.16));
            rt.overlayGroup.add(cap);
          }
        }
      }
    }
  }, [
    activePrediction,
    activeTargetId,
    currentTime,
    env,
    forecastEval,
    frame,
    layers,
    selectedModeIdx,
  ]);

  // Continuous smooth animation / render loop updating dynamic vehicle poses, camera & HUD labels
  useEffect(() => {
    let raf = 0;
    let lastLabelSync = 0;

    const renderFrame = (nowMs: number) => {
      const rt = runtimeRef.current;
      if (rt) {
        const pose = interpolateMotionAt(env, currentTime);
        const ego = pose?.ego ??
          (frame?.ego && frame.ego.x != null && frame.ego.y != null && frame.ego.heading != null
            ? {
                t_s: currentTime,
                x: frame.ego.x,
                y: frame.ego.y,
                heading: frame.ego.heading,
                speed_mps: frame.ego.speed_mps,
                accel_mps2: frame.ego.accel_mps2,
                throttle: frame.chassis?.throttle ?? null,
                brake: frame.chassis?.brake ?? null,
                steering: frame.chassis?.steering ?? null,
              }
            : null);

        if (ego) {
          rt.egoMesh.visible = true;
          const egoPos = apolloToThree(ego.x, ego.y, 0);
          rt.egoMesh.position.copy(egoPos);
          rt.egoMesh.rotation.y = ego.heading;
          rt.egoBrakeMat.color.setHex(
            (ego.brake ?? 0) > 1.0 ? 0xff2e4c : 0x7a1e2c,
          );

          // Snap metric grid in 10m steps around ego so grid never runs out
          rt.grid.position.set(
            Math.round(egoPos.x / 10) * 10,
            0.002,
            Math.round(egoPos.z / 10) * 10,
          );

          // Camera positioning by preset
          const rig = rigRef.current;
          const fwdX = Math.cos(ego.heading);
          const fwdZ = -Math.sin(ego.heading);
          let desiredTarget: THREE.Vector3;
          let desiredCam: THREE.Vector3;

          if (cameraMode === "follow") {
            desiredTarget = new THREE.Vector3(
              egoPos.x + fwdX * 13 + rig.panX,
              0.9,
              egoPos.z + fwdZ * 13 + rig.panZ,
            );
            const yaw = ego.heading + rig.yawOffset;
            const dist = rig.distance;
            desiredCam = new THREE.Vector3(
              egoPos.x - Math.cos(yaw) * dist * 0.85 + rig.panX,
              Math.max(4.5, dist * Math.sin(rig.pitch)),
              egoPos.z + Math.sin(yaw) * dist * 0.85 + rig.panZ,
            );
          } else if (cameraMode === "bev") {
            desiredTarget = new THREE.Vector3(
              egoPos.x + fwdX * 14 + rig.panX,
              0,
              egoPos.z + fwdZ * 14 + rig.panZ,
            );
            const height = Math.max(26, rig.distance * 1.9);
            desiredCam = new THREE.Vector3(
              desiredTarget.x - fwdX * 0.01,
              height,
              desiredTarget.z - fwdZ * 0.01,
            );
          } else {
            // oblique or free orbit
            desiredTarget = new THREE.Vector3(
              egoPos.x + fwdX * 10 + rig.panX,
              0.8,
              egoPos.z + fwdZ * 10 + rig.panZ,
            );
            const baseYaw = cameraMode === "oblique" ? ego.heading - 0.58 + rig.yawOffset : rig.yawOffset;
            const pitch = Math.max(0.18, Math.min(1.42, rig.pitch));
            const horiz = rig.distance * Math.cos(pitch);
            desiredCam = new THREE.Vector3(
              desiredTarget.x - Math.cos(baseYaw) * horiz,
              Math.max(3.0, rig.distance * Math.sin(pitch)),
              desiredTarget.z + Math.sin(baseYaw) * horiz,
            );
          }

          if (rig.initializedScene !== sceneId) {
            rig.target.copy(desiredTarget);
            rig.camPos.copy(desiredCam);
            rig.initializedScene = sceneId;
          } else {
            rig.target.lerp(desiredTarget, 0.24);
            rig.camPos.lerp(desiredCam, 0.24);
          }
          rt.camera.position.copy(rig.camPos);
          if (cameraMode === "bev") {
            rt.camera.up.set(fwdX, 0, fwdZ);
          } else {
            rt.camera.up.set(0, 1, 0);
          }
          rt.camera.lookAt(rig.target);
        } else {
          rt.egoMesh.visible = false;
        }

        // Sync dynamic 3D obstacles (pooled, never recreated per frame!)
        const obsList =
          pose?.obstacles && pose.obstacles.length > 0
            ? pose.obstacles
            : (frame?.objects ?? [])
                .filter(
                  (o): o is typeof o & { x: number; y: number } =>
                    typeof o.x === "number" && typeof o.y === "number",
                )
                .map((o) => ({
                  id: o.id,
                  type: o.type ?? "VEHICLE",
                  x: o.x,
                  y: o.y,
                  heading: o.heading ?? 0,
                  speed_mps: o.speed_mps,
                  length: o.length && o.length > 0.1 ? o.length : 4.5,
                  width: o.width && o.width > 0.1 ? o.width : 1.95,
                }));

        const seenIds = new Set<number>();
        for (const obs of obsList) {
          seenIds.add(obs.id);
          let vis = rt.obstaclesMap.get(obs.id);
          if (!vis) {
            vis = createObstacleVisual(obs.id);
            rt.obstaclesMap.set(obs.id, vis);
            rt.actorsGroup.add(vis.root);
          }
          vis.root.visible = true;
          const pos = apolloToThree(obs.x, obs.y, 0);
          vis.root.position.copy(pos);
          vis.root.rotation.y = obs.heading;

          const isPed = obs.type === "PEDESTRIAN";
          const h = isPed ? 1.72 : obs.length > 6.5 ? 2.45 : 1.48;
          vis.shadow.scale.set(obs.length, obs.width, 1);

          vis.body.scale.set(obs.length, h * 0.44, obs.width);
          vis.body.position.y = h * 0.22 + 0.18;

          vis.cabin.visible = !isPed;
          vis.cabin.scale.set(obs.length, h, obs.width);
          vis.cabin.position.set(-obs.length * 0.06, h * 0.64, 0);

          vis.roof.visible = !isPed;
          vis.roof.scale.set(obs.length, h, obs.width);
          vis.roof.position.set(-obs.length * 0.07, h * 0.85, 0);

          vis.headlights.visible = !isPed;
          vis.headlights.scale.set(1, 1, obs.width);
          vis.headlights.position.set(obs.length * 0.5, h * 0.34, 0);

          vis.taillights.visible = !isPed;
          vis.taillights.scale.set(1, 1, obs.width);
          vis.taillights.position.set(-obs.length * 0.5, h * 0.36, 0);

          const wxOff = obs.length * 0.3;
          const wzOff = obs.width * 0.46;
          const wheelOffsets: [number, number][] = [
            [-wxOff, -wzOff],
            [-wxOff, wzOff],
            [wxOff, -wzOff],
            [wxOff, wzOff],
          ];
          vis.wheels.forEach((w, wi) => {
            w.visible = !isPed;
            w.position.set(wheelOffsets[wi][0], 0.31, wheelOffsets[wi][1]);
          });

          const isSelected = activeTargetId === obs.id;
          const moving = (obs.speed_mps ?? 0) >= 0.5;
          vis.body.material.color.setHex(
            isSelected ? 0xf2b94b : moving ? 0x5b95b8 : 0x8299a6,
          );
          vis.roof.material.color.setHex(
            isSelected ? 0xf7d07a : moving ? 0x8bb8d2 : 0xa7bbc6,
          );
          vis.haloFrame.visible = isSelected;
          vis.haloFrame.scale.set(obs.length, 1, obs.width);

          const speed = obs.speed_mps ?? 0;
          if (speed >= 0.8) {
            const vecLen = Math.min(7.5, Math.max(1.2, speed * 0.48));
            vis.speedShaft.visible = true;
            vis.speedHead.visible = true;
            vis.speedShaft.scale.set(vecLen, 1, 1);
            vis.speedShaft.position.set(obs.length * 0.5 + vecLen * 0.5 + 0.15, 0.09, 0);
            vis.speedHead.position.set(obs.length * 0.5 + vecLen + 0.3, 0.09, 0);
          } else {
            vis.speedShaft.visible = false;
            vis.speedHead.visible = false;
          }
        }

        rt.obstaclesMap.forEach((vis, id) => {
          if (!seenIds.has(id)) vis.root.visible = false;
        });

        rt.renderer.render(rt.scene, rt.camera);

        // Project 3D anchor labels at ~20Hz with strict vehicle keep-out + non-overlapping side callouts!
        if (nowMs - lastLabelSync > 50) {
          lastLabelSync = nowMs;
          const { width, height } = rt.size;
          const padTop = activeScreen === "report" ? 38 : 74;
          const padBottom = activeScreen === "report" ? 16 : 96;

          const projectRaw = (world: THREE.Vector3) => {
            const p = world.clone().project(rt.camera);
            if (p.z < -1 || p.z > 1) return null;
            return {
              sx: (p.x * 0.5 + 0.5) * width,
              sy: (-p.y * 0.5 + 0.5) * height,
            };
          };

          const projectPoint = (world: THREE.Vector3) => {
            const pt = projectRaw(world);
            if (!pt) return null;
            if (pt.sx < 14 || pt.sx > width - 14 || pt.sy < 24 || pt.sy > height - 18) return null;
            return pt;
          };

          // Build strict 2D screen keep-out rectangles around Ego & all visible vehicles so labels NEVER cover cars!
          type ScreenBox = { x1: number; y1: number; x2: number; y2: number };
          const keepOutRects: ScreenBox[] = [];
          const addVehicleKeepOut = (
            cx: number,
            cy: number,
            heading: number,
            len: number,
            wid: number,
            hTop: number,
            padPx: number,
          ) => {
            const cos = Math.cos(heading);
            const sin = Math.sin(heading);
            const hl = len * 0.5;
            const hw = wid * 0.5;
            let minX = Infinity;
            let maxX = -Infinity;
            let minY = Infinity;
            let maxY = -Infinity;
            for (const lx of [-hl, hl]) {
              for (const ly of [-hw, hw]) {
                const wx = cx + lx * cos - ly * sin;
                const wy = cy + lx * sin + ly * cos;
                for (const wz of [0, hTop]) {
                  const pt = projectRaw(apolloToThree(wx, wy, wz));
                  if (!pt) continue;
                  minX = Math.min(minX, pt.sx);
                  maxX = Math.max(maxX, pt.sx);
                  minY = Math.min(minY, pt.sy);
                  maxY = Math.max(maxY, pt.sy);
                }
              }
            }
            if (Number.isFinite(minX) && maxX > 0 && minX < width && maxY > 0 && minY < height) {
              keepOutRects.push({
                x1: minX - padPx,
                y1: minY - padPx,
                x2: maxX + padPx,
                y2: maxY + padPx,
              });
            }
          };

          const egoRef = ego;
          if (egoRef) {
            const egoMidX = egoRef.x + Math.cos(egoRef.heading) * 1.35;
            const egoMidY = egoRef.y + Math.sin(egoRef.heading) * 1.35;
            addVehicleKeepOut(egoMidX, egoMidY, egoRef.heading, 4.9, 2.2, 1.55, 18);
          }

          const sortedObs = obsList
            .slice()
            .sort((a, b) => {
              if (a.id === activeTargetId) return -1;
              if (b.id === activeTargetId) return 1;
              const da = egoRef ? Math.hypot(a.x - egoRef.x, a.y - egoRef.y) : 0;
              const db = egoRef ? Math.hypot(b.x - egoRef.x, b.y - egoRef.y) : 0;
              return da - db;
            })
            .slice(0, activeScreen === "report" ? 2 : 5);

          for (const obs of sortedObs) {
            addVehicleKeepOut(obs.x, obs.y, obs.heading, obs.length, obs.width, 1.6, 16);
          }

          const candidates: ProjectedLabel[] = [];

          for (const obs of sortedObs) {
            const anchor = projectPoint(apolloToThree(obs.x, obs.y, 1.15));
            if (!anchor) continue;
            const dec = frame?.planning?.decisions.find(
              (d) => String(d.id) === String(obs.id) || d.object_name === String(obs.id),
            );
            const speedText =
              obs.speed_mps != null && obs.speed_mps >= 0.15
                ? `${obs.speed_mps.toFixed(1)} m/s`
                : "静止";
            const primary = `#${obs.id} · ${speedText}`;
            const secondary = decisionLabelZh(dec?.type || dec?.action);
            const boxW = Math.min(200, Math.max(108, primary.length * 8 + (secondary ? secondary.length * 11 + 16 : 0) + 20));
            const boxH = 30;
            const preferRight = anchor.sx + 78 + boxW < width - 14;
            const side: "left" | "right" = preferRight ? "right" : "left";
            const initX = side === "right" ? anchor.sx + 78 : anchor.sx - 78 - boxW;
            const initY = anchor.sy - boxH * 0.5;
            candidates.push({
              key: `obs-${obs.id}`,
              anchorX: anchor.sx,
              anchorY: anchor.sy,
              x: initX,
              y: initY,
              boxW,
              boxH,
              side,
              kind: "obstacle",
              obstacleId: obs.id,
              selected: obs.id === activeTargetId,
              primary,
              secondary,
              tone: obs.id === activeTargetId ? "amber" : "cyan",
            });
          }

          if (
            (layers.targetPredicted || layers.targetObserved) &&
            forecastEval.computable &&
            forecastEval.forecastXY &&
            forecastEval.observedXY &&
            forecastEval.errorM != null
          ) {
            const mx = (forecastEval.forecastXY[0] + forecastEval.observedXY[0]) * 0.5;
            const my = (forecastEval.forecastXY[1] + forecastEval.observedXY[1]) * 0.5;
            const mid = projectPoint(apolloToThree(mx, my, 0.9));
            if (mid) {
              const primary = `+${forecastHorizonS.toFixed(1)}s 预测偏差 ${forecastEval.errorM.toFixed(2)} m`;
              const boxW = 158;
              const boxH = 38;
              const preferLeft = mid.sx - 76 - boxW > 14;
              const side: "left" | "right" = preferLeft ? "left" : "right";
              candidates.push({
                key: "forecast-error",
                anchorX: mid.sx,
                anchorY: mid.sy,
                x: side === "left" ? mid.sx - 76 - boxW : mid.sx + 76,
                y: mid.sy - boxH * 0.5,
                boxW,
                boxH,
                side,
                kind: "error",
                primary,
                secondary: "橙线预测 vs 绿线实际",
                tone: "coral",
              });
            }
          }

          const cg = frame?.clearance_geometry;
          const targetCg =
            cg?.computable && activeTargetId !== null
              ? cg.targets[String(activeTargetId)]
              : undefined;
          if (
            activeScreen !== "report" &&
            layers.bodyClearance &&
            targetCg?.computable &&
            targetCg.actual_line &&
            targetCg.actual_m != null
          ) {
            const [[ax, ay], [bx, by]] = targetCg.actual_line;
            const mid = projectPoint(apolloToThree((ax + bx) * 0.5, (ay + by) * 0.5, 0.45));
            if (mid) {
              const closeDanger = targetCg.actual_m <= 1.0;
              const primary = closeDanger
                ? `两车实测车距 ${targetCg.actual_m.toFixed(2)} m · 极近`
                : `两车实测车距 ${targetCg.actual_m.toFixed(2)} m`;
              const secondary =
                targetCg.planned_m != null
                  ? `规划预期车距 ${targetCg.planned_m.toFixed(2)} m`
                  : undefined;
              const boxW = closeDanger ? 172 : 148;
              const boxH = secondary ? 44 : 30;
              const preferLeft = mid.sx - 84 - boxW > 14;
              const side: "left" | "right" = preferLeft ? "left" : "right";
              candidates.push({
                key: "clearance-caliper",
                anchorX: mid.sx,
                anchorY: mid.sy,
                x: side === "left" ? mid.sx - 84 - boxW : mid.sx + 84,
                y: mid.sy - boxH * 0.5,
                boxW,
                boxH,
                side,
                kind: "clearance",
                primary,
                secondary,
                tone: closeDanger ? "coral" : "emerald",
              });
            }
          }

          // Iterative 2D collision avoidance: push labels strictly outside ALL vehicle keep-out boxes AND away from each other!
          const clampLabel = (lbl: ProjectedLabel) => {
            lbl.x = Math.max(12, Math.min(width - lbl.boxW - 12, lbl.x));
            lbl.y = Math.max(padTop, Math.min(height - padBottom - lbl.boxH, lbl.y));
          };
          candidates.forEach(clampLabel);

          for (let iter = 0; iter < 14; iter += 1) {
            let moved = false;
            // 1. Repel from every vehicle keep-out box (horizontally first to stay cleanly beside the road!)
            for (const lbl of candidates) {
              for (const box of keepOutRects) {
                const ox = Math.min(lbl.x + lbl.boxW, box.x2) - Math.max(lbl.x, box.x1);
                const oy = Math.min(lbl.y + lbl.boxH, box.y2) - Math.max(lbl.y, box.y1);
                if (ox > 0 && oy > 0) {
                  moved = true;
                  const boxMidX = (box.x1 + box.x2) * 0.5;
                  const lblMidX = lbl.x + lbl.boxW * 0.5;
                  const pushRight = lblMidX >= boxMidX;
                  const nextXRight = box.x2 + 12;
                  const nextXLeft = box.x1 - lbl.boxW - 12;
                  if (pushRight && nextXRight + lbl.boxW <= width - 12) {
                    lbl.x = nextXRight;
                    lbl.side = "right";
                  } else if (!pushRight && nextXLeft >= 12) {
                    lbl.x = nextXLeft;
                    lbl.side = "left";
                  } else if (nextXRight + lbl.boxW <= width - 12) {
                    lbl.x = nextXRight;
                    lbl.side = "right";
                  } else if (nextXLeft >= 12) {
                    lbl.x = nextXLeft;
                    lbl.side = "left";
                  } else {
                    lbl.y += lbl.y < box.y1 ? -(oy + 8) : oy + 8;
                  }
                  clampLabel(lbl);
                }
              }
            }
            // 2. Repel overlapping labels from each other vertically with 10px breathing gap
            for (let i = 0; i < candidates.length; i += 1) {
              for (let j = i + 1; j < candidates.length; j += 1) {
                const a = candidates[i];
                const b = candidates[j];
                const ox = Math.min(a.x + a.boxW + 8, b.x + b.boxW + 8) - Math.max(a.x, b.x);
                const oy = Math.min(a.y + a.boxH + 8, b.y + b.boxH + 8) - Math.max(a.y, b.y);
                if (ox > 0 && oy > 0) {
                  moved = true;
                  const shift = oy * 0.55 + 2;
                  if (a.y <= b.y) {
                    a.y -= shift;
                    b.y += shift;
                  } else {
                    a.y += shift;
                    b.y -= shift;
                  }
                  clampLabel(a);
                  clampLabel(b);
                }
              }
            }
            if (!moved) break;
          }

          // Re-derive final attachment side relative to anchor for crisp leader line geometry
          for (const lbl of candidates) {
            const cx = lbl.x + lbl.boxW * 0.5;
            lbl.side = cx >= lbl.anchorX ? "right" : "left";
          }

          setLabels(candidates);
        }
      }
      raf = window.requestAnimationFrame(renderFrame);
    };

    raf = window.requestAnimationFrame(renderFrame);
    return () => window.cancelAnimationFrame(raf);
  }, [
    activePrediction,
    activeScreen,
    activeTargetId,
    cameraMode,
    currentTime,
    env,
    forecastEval,
    forecastHorizonS,
    frame,
    layers,
    sceneId,
  ]);

  // Pointer interaction: Orbit, Pan, Wheel Zoom, and Raycast Click-to-Select Target
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const isPan = e.button === 2 || e.shiftKey;
    dragRef.current = {
      mode: isPan ? "pan" : "orbit",
      startX: e.clientX,
      startY: e.clientY,
      yaw0: rigRef.current.yawOffset,
      pitch0: rigRef.current.pitch,
      panX0: rigRef.current.panX,
      panZ0: rigRef.current.panZ,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;

    if (drag.mode === "orbit") {
      rigRef.current.yawOffset = drag.yaw0 - dx * 0.0065;
      rigRef.current.pitch = Math.max(0.16, Math.min(1.44, drag.pitch0 + dy * 0.0055));
      if (cameraMode === "bev") onCameraModeChange("free");
    } else {
      const scale = rigRef.current.distance * 0.0022;
      rigRef.current.panX = drag.panX0 - dx * scale;
      rigRef.current.panZ = drag.panZ0 - dy * scale;
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!drag || drag.moved) return;

    // Click without drag -> Raycast against 3D obstacle meshes
    const rt = runtimeRef.current;
    if (!rt) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    rt.raycaster.setFromCamera(ndc, rt.camera);
    const meshes: THREE.Object3D[] = [];
    rt.obstaclesMap.forEach((vis) => {
      if (vis.root.visible) meshes.push(vis.body, vis.cabin, vis.roof);
    });
    const hits = rt.raycaster.intersectObjects(meshes, false);
    if (hits.length > 0) {
      const oid = hits[0].object.userData.obstacleId as number | undefined;
      if (typeof oid === "number") {
        onSelectTarget(oid);
      }
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.stopPropagation();
    const factor = e.deltaY > 0 ? 1.1 : 1 / 1.1;
    rigRef.current.distance = Math.max(10, Math.min(150, rigRef.current.distance * factor));
  };

  const compact = activeScreen === "entry" || activeScreen === "report";
  const predSeq =
    pinnedPrediction?.seq ??
    (activePrediction && "pred_seq" in activePrediction ? activePrediction.pred_seq : null);
  const modeCount = activePrediction?.modes.length ?? 0;
  const visibleObstacleIds = useMemo(() => {
    const ids = new Set<number>();
    frame?.objects.forEach((o) => ids.add(o.id));
    if (!ids.size && env?.motion.obstacles) {
      Object.keys(env.motion.obstacles).forEach((k) => {
        const n = Number(k);
        if (Number.isFinite(n)) ids.add(n);
      });
    }
    return Array.from(ids).sort((a, b) => a - b);
  }, [env?.motion.obstacles, frame?.objects]);

  return (
    <div ref={parkingRef} style={{ display: "none" }} aria-hidden="true">
      <div
        ref={hostRef}
        className={`apollo-3d-stage apollo-3d-stage--${activeScreen}`}
        data-testid="apollo-three-stage"
        data-scene-id={sceneId}
        data-camera-mode={cameraMode}
        data-lenis-prevent-wheel
      >
        <canvas
          ref={canvasRef}
          className="apollo-3d-canvas"
          data-testid="apollo-webgl-canvas"
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onWheel={handleWheel}
          aria-label="Apollo Record 动态三维重建视图"
        />

        {webglError && (
          <div className="apollo-3d-fallback" role="status">
            当前浏览器环境未启用 WebGL，请查看右侧二维车距图与时序曲线。
          </div>
        )}

        {!webglError && (!env || env.scene_id !== sceneId || !frame || renderedSceneId !== sceneId) && (
          <div className="apollo-3d-loading" role="status" aria-live="polite">
            <Loader2 size={26} className="spin" aria-hidden="true" />
            <strong>正在加载三维场景与道路数据…</strong>
            <span>正在读取高精地图、自车轨迹与周边障碍物运动，请稍候</span>
          </div>
        )}

        {/* SVG Hairline Leader Lines connecting 3D anchors to side-offset callouts (zero vehicle occlusion!) */}
        <svg className="apollo-3d-leaders" aria-hidden="true">
          {labels.map((lbl) => {
            const stroke =
              lbl.tone === "coral"
                ? "#ff6b7a"
                : lbl.tone === "amber" || lbl.tone === "lime"
                  ? "#f7c948"
                  : lbl.tone === "emerald"
                    ? "#34d399"
                    : "#67e8f9";
            const edgeX = lbl.side === "right" ? lbl.x : lbl.x + lbl.boxW;
            const midY = lbl.y + lbl.boxH * 0.5;
            const elbowX = lbl.side === "right" ? edgeX - 14 : edgeX + 14;
            return (
              <g key={`lead-${lbl.key}`}>
                <polyline
                  points={`${lbl.anchorX.toFixed(1)},${lbl.anchorY.toFixed(1)} ${elbowX.toFixed(1)},${midY.toFixed(1)} ${edgeX.toFixed(1)},${midY.toFixed(1)}`}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={1.35}
                  strokeOpacity={0.85}
                />
                <circle
                  cx={lbl.anchorX}
                  cy={lbl.anchorY}
                  r={3.4}
                  fill={stroke}
                  stroke="#08131a"
                  strokeWidth={1.2}
                />
              </g>
            );
          })}
        </svg>

        {/* Projected 3D Non-Overlapping Side-Offset Callouts */}
        <div className="apollo-3d-labels">
          {labels.map((lbl) =>
            lbl.kind === "obstacle" ? (
              <button
                key={lbl.key}
                type="button"
                className={`apollo-3d-tag apollo-3d-tag--side apollo-3d-tag--${lbl.tone ?? "cyan"} ${lbl.selected ? "is-selected" : ""}`}
                style={{ left: `${lbl.x}px`, top: `${lbl.y}px` }}
                onClick={() => lbl.obstacleId != null && onSelectTarget(lbl.obstacleId)}
              >
                <strong>{lbl.primary}</strong>
                {lbl.secondary && <em>{lbl.secondary}</em>}
              </button>
            ) : (
              <div
                key={lbl.key}
                className={`apollo-3d-callout apollo-3d-callout--side apollo-3d-callout--${lbl.tone ?? "coral"}`}
                style={{ left: `${lbl.x}px`, top: `${lbl.y}px` }}
              >
                <strong>{lbl.primary}</strong>
                {lbl.secondary && <small>{lbl.secondary}</small>}
              </div>
            ),
          )}
        </div>

        {/* Top-left Environment, Legend & Camera Toolbar */}
        <div className="apollo-3d-hud-top">
          <div className="apollo-3d-hud-left-stack">
            <span className="apollo-3d-badge">
              <Compass size={12} aria-hidden="true" />
              {!env
                ? "正在加载道路与高精地图数据…"
                : env.map.available
                  ? `高精地图 · ${env.map.label} (${env.map.lanes.length} 车道)`
                  : "无高精地图 · 局部 10 米网格视图"}
            </span>
            {!compact && (
              <div className="apollo-3d-legend" aria-label="三维轨迹图例">
                <span><i style={{ background: "#38bdf8" }} />自车规划</span>
                <span><i style={{ background: "#f59e0b" }} />目标预测</span>
                <span><i style={{ background: "#34d399" }} />实际轨迹</span>
                <span><i style={{ background: "#ff5a5f" }} />偏差 / 近距警示</span>
              </div>
            )}
          </div>

          {!compact && (
            <div className="apollo-3d-cam-bar" role="group" aria-label="三维摄像机视角">
              {(
                [
                  ["follow", "跟随"],
                  ["oblique", "斜视 3D"],
                  ["bev", "正上 BEV"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={cameraMode === id ? "is-active" : ""}
                  aria-pressed={cameraMode === id}
                  onClick={() => onCameraModeChange(id)}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                onClick={focusKeyElements}
                title="自动取景并聚焦自车、选中目标与预测偏差"
              >
                <Crosshair size={12} aria-hidden="true" />
                聚焦目标
              </button>
              <button type="button" onClick={resetCamera} title="重置摄像机视角">
                <RotateCcw size={12} aria-hidden="true" />
                重置
              </button>
              <div className="apollo-3d-layer-pop">
                <button
                  type="button"
                  aria-expanded={layerMenuOpen}
                  onClick={() => setLayerMenuOpen((v) => !v)}
                >
                  <Layers size={12} aria-hidden="true" />
                  轨迹图层
                </button>
                {layerMenuOpen && (
                  <div className="apollo-3d-layer-menu" role="group" aria-label="轨迹图层开关">
                    {(
                      [
                        ["egoHistory", "自车历史轨迹", "#6ea8ff"],
                        ["egoPlanned", "自车未来规划", "#38bdf8"],
                        ["targetPredicted", "目标预测轨迹", "#f59e0b"],
                        ["targetObserved", "事后实际轨迹", "#34d399"],
                        ["bodyClearance", "两车车距标尺", "#ff5a5f"],
                      ] as const
                    ).map(([key, text, color]) => (
                      <label key={key}>
                        <input
                          type="checkbox"
                          checked={layers[key]}
                          onChange={() => onToggleLayer(key)}
                        />
                        <i style={{ background: color }} />
                        <span>{text}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Bottom-left Explanatory Forecast & Clearance Strip (on live & diagnosis screens) */}
        {!compact && (visibleObstacleIds.length > 0 || activeTargetId !== null) && (
          <div className="apollo-3d-hud-bottom">
            {visibleObstacleIds.length > 0 && (
              <div
                className="apollo-3d-actor-strip"
                role="group"
                aria-label="三维场景目标点选"
                data-testid="apollo-3d-actor-strip"
              >
                <span>三维目标：</span>
                {visibleObstacleIds.map((oid) => (
                  <button
                    key={oid}
                    type="button"
                    className={activeTargetId === oid ? "is-active" : ""}
                    aria-pressed={activeTargetId === oid}
                    onClick={() => onSelectTarget(oid)}
                  >
                    #{oid}
                  </button>
                ))}
              </div>
            )}
            {activeTargetId !== null && (
              <div className="apollo-3d-hud-card" data-testid="apollo-3d-pin-hud">
                <div className="apollo-3d-hud-row">
                <span className="apollo-3d-target-pill">
                  <Navigation size={11} aria-hidden="true" />
                  目标 #{activeTargetId}
                </span>
                <button
                  type="button"
                  className={`apollo-3d-pin-btn ${pinnedPrediction ? "is-pinned" : ""}`}
                  onClick={onTogglePinPrediction}
                  disabled={!activePrediction}
                >
                  {pinnedPrediction ? (
                    <>
                      <PinOff size={11} aria-hidden="true" />
                      已固定预测 #{pinnedPrediction.seq ?? "—"} ({fmt(pinnedPrediction.issuedTimeS, 2)}s)
                    </>
                  ) : (
                    <>
                      <Pin size={11} aria-hidden="true" />
                      固定预测版本 #{predSeq ?? "—"}
                    </>
                  )}
                </button>
                <label className="apollo-3d-horizon">
                  <span>提前量 +{forecastHorizonS.toFixed(1)}s</span>
                  <input
                    type="range"
                    min="0.5"
                    max="5.0"
                    step="0.5"
                    aria-label="预测对比提前量"
                    value={forecastHorizonS}
                    onChange={(e) => onChangeForecastHorizon(Number(e.target.value))}
                  />
                </label>
                {modeCount > 1 && (
                  <select
                    aria-label="预测候选轨迹选择"
                    className="apollo-3d-mode-select"
                    value={Math.min(selectedModeIdx, modeCount - 1)}
                    onChange={(e) => onSelectModeIdx(Number(e.target.value))}
                  >
                    {activePrediction?.modes.map((m, i) => (
                      <option key={i} value={i}>
                        候选 {i + 1} ({fmt((m.probability ?? 0) * 100, 0)}%)
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="apollo-3d-hud-metrics">
                {forecastEval.computable && forecastEval.errorM != null ? (
                  <>
                    <span>
                      <strong>+{forecastHorizonS.toFixed(1)}s 预测误差：{forecastEval.errorM.toFixed(2)} m</strong>
                    </span>
                    <span>
                      观测时刻：{fmt(forecastEval.observationTimeS, 2)} s
                      <em className="apollo-3d-posthoc-tag">
                        <Eye size={10} aria-hidden="true" />
                        事后观测对照
                      </em>
                    </span>
                  </>
                ) : (
                  <span className="apollo-3d-na">
                    预测对比不可计算：{forecastEval.reason ?? "暂无覆盖"}
                  </span>
                )}
                {frame?.clearance_geometry && (
                  <span>
                    {frame.clearance_geometry.targets[String(activeTargetId)]?.computable
                      ? `两车实测车距：${fmt(frame.clearance_geometry.targets[String(activeTargetId)]?.actual_m, 2)} m`
                      : `车距暂不可算：${frame.clearance_geometry.targets[String(activeTargetId)]?.reason ?? frame.clearance_geometry.reason ?? "缺车体尺寸"}`}
                  </span>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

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
import { StageOverlays, validXY } from "./stageOverlays";
import "./apollo-stage.css";
import {
  Compass,
  Crosshair,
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
  if (pts.length < 2 || pts.some(p => !validXY(p))) return null;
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
  if (pts.length < 2 || pts.some(p => !validXY(p))) return null;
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

  // GPU attributes use float32. Keep static geometry in a scene-local
  // coordinate system while the camera and log retain the Apollo coordinates.
  const firstPose = env.motion.ego.find(validXY);
  const ox = firstPose?.x ?? env.bounds.min_x, oy = firstPose?.y ?? env.bounds.min_y;
  if (!validXY({x: ox, y: oy})) return;
  group.position.set(ox, 0, -oy);
  const local = ([x,y]: [number, number]) => ({x: x-ox, y: y-oy});
  if (!env.map.available) {
    for (const radius of [15, 30, 50, 75]) {
      const pts = Array.from({ length: 72 }, (_, i) => {
        const angle = i * Math.PI / 36;
        return new THREE.Vector3(Math.cos(angle)*radius, .025, Math.sin(angle)*radius);
      });
      group.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({color: 0x4b8792, transparent:true, opacity:.34, depthWrite:false})));
    }
    return;
  }

  // 1. Junction asphalt decks
  for (const junc of env.map.junctions) {
    if (junc.points.length < 3 || !junc.points.every(([x,y]) => validXY({x,y}))) continue;
    const shape = new THREE.Shape(
      junc.points.map(([x, y]) => new THREE.Vector2(x - ox, y - oy)),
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
      const pts = seg.map(local);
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
        const pts = poly.map(local);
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
    const pts = [...cw.points, cw.points[0]].map(local);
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
      const stopPts = sl.map(local);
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
        const anchor = apolloToThree(sl[0][0] - ox, sl[0][1] - oy, 0);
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
  playing: boolean;
  playheadRef: RefObject<number>;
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
  playing,
  playheadRef,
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
  const tagRef = useRef<HTMLSpanElement | null>(null);
  const dirty = useRef(true);
  const [renderedSceneId, setRenderedSceneId] = useState<string>("");

  // Reparent the single persistent DOM host into the active screen's videoSlotRef!
  useLayoutEffect(() => {
    const host = hostRef.current;
    const targetSlot = slots[activeScreen]?.current ?? parkingRef.current;
    if (!host || !targetSlot || host.parentElement === targetSlot) return;
    targetSlot.appendChild(host);
  });

  useLayoutEffect(() => {
    const host = hostRef.current;
    const parking = parkingRef.current;
    return () => {
      if (host && parking && host.parentElement !== parking) parking.appendChild(host);
    };
  }, []);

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
    overlays: StageOverlays;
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
    const lost = (event: Event) => { event.preventDefault(); setWebglError(true); };
    const restored = () => { dirty.current = true; setWebglError(false); };
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        powerPreference: "high-performance",
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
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
      const overlays = new StageOverlays();
      const { root: egoMesh, brakeMat: egoBrakeMat } = buildEgoVehicle();
      actorsGroup.add(egoMesh);

      scene.add(mapGroup, overlays.group, actorsGroup);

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
        overlays,
        raycaster: new THREE.Raycaster(),
        size: { width: 0, height: 0 },
      };
      setWebglError(false);
    } catch {
      setWebglError(true);
    }

    return () => {
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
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
      const width = Math.max(Math.round(rect.width), 1);
      const height = Math.max(Math.round(rect.height), 1);
      if (rt.size.width === width && rt.size.height === height) return;
      rt.size = { width, height };
      rt.camera.aspect = width / height;
      rt.camera.updateProjectionMatrix();
      rt.renderer.setSize(width, height, false);
      dirty.current = true;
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
    buildMapIntoGroup(rt.mapGroup, env?.scene_id === sceneId ? env : undefined);
    rt.overlays.reset();
    dirty.current = true;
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
    if (!ego || !validXY(ego)) return;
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
    dirty.current = true;
    const selected = pts[1];
    const distance = selected ? Math.hypot(selected[0]-ego.x, selected[1]-ego.y) : 0;
    if (selected && validXY({x:selected[0],y:selected[1]}) && distance > 140 && distance < 2000) {
      const h = ego.heading ?? 0;
      const lead = cameraMode === "bev" ? 14 : 10;
      rigRef.current.panX = selected[0] - ego.x - Math.cos(h)*lead;
      rigRef.current.panZ = ego.y - selected[1] + Math.sin(h)*lead;
      rigRef.current.distance = 26;
      if (cameraMode === "follow") onCameraModeChange("oblique");
      return;
    }
    const nearby = pts.filter(([x, y]) => validXY({ x, y }) && Math.hypot(x - ego.x, y - ego.y) <= 140);
    if (nearby.length <= 1) {
      rigRef.current.panX = 0;
      rigRef.current.panZ = 0;
      rigRef.current.distance = 26;
      return;
    }
    const minX = Math.min(...nearby.map((p) => p[0]));
    const maxX = Math.max(...nearby.map((p) => p[0]));
    const minY = Math.min(...nearby.map((p) => p[1]));
    const maxY = Math.max(...nearby.map((p) => p[1]));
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
    dirty.current = true;
    rigRef.current.yawOffset = 0;
    rigRef.current.pitch = 0.46;
    rigRef.current.distance = 26;
    rigRef.current.panX = 0;
    rigRef.current.panZ = 0;
    onCameraModeChange("follow");
  }, [onCameraModeChange]);

  // The paths belong to a published frame; the advancing clock only moves actors.
  useEffect(() => {
    const rt = runtimeRef.current;
    if (!rt) return;
    const o = rt.overlays;
    o.begin();
    dirty.current = true;
    if (!frame || env?.scene_id !== sceneId) return;
    const history = (frame.trail ?? []).filter(validXY);
    if (layers.egoHistory) o.path("history", history, .4, .036, 0x6ea8ff, .38);
    const planned = frame.planning?.points.filter(validXY) ?? [];
    if (layers.egoPlanned) {
      o.path("plan", planned, 1.66, .048, 0x38bdf8, .24);
      o.path("center", planned, .22, .056, 0x7ee8ff, .88);
      o.path("plan-arrows", planned, .3, .068, 0xc7f5ff, .92, "chevrons");
    }
    if (layers.targetPredicted) {
      activePrediction?.modes.forEach((mode, i) => {
        const points = mode.points.filter(validXY);
        const selected = i === Math.min(selectedModeIdx, activePrediction.modes.length - 1);
        const p = mode.probability ?? .5;
        o.path(`forecast-${i}`, points, selected ? .52 : Math.max(.18, .34*p), .072 + i*.004,
               selected ? 0xf59e0b : 0xd99b52, selected ? .56 : Math.max(.22, .42*p));
        if (!selected) return;
        o.path("forecast-arrows", points, .28, .1, 0xfde68a, .92, "chevrons");
        for (const sec of [1, 2, 3]) {
          const tick = mode.points.find(p => p.dt != null && Math.abs(p.dt-sec) < .08 && validXY(p));
          if (tick && validXY(tick)) o.mark(`tick-${sec}`, tick.x, tick.y, .13, 0xfcd34d, .18);
        }
      });
    }
    if (activePrediction && layers.targetObserved) {
      const track = "observedSamples" in activePrediction ? activePrediction.observedSamples :
        activePrediction.observed_samples ?? activePrediction.observed_track ?? [];
      o.path("observed", track.filter(validXY), .24, .084, 0x34d399, .92, "dashes");
    }
    if ((layers.targetPredicted || layers.targetObserved) && forecastEval.computable &&
        forecastEval.forecastXY && forecastEval.observedXY) {
      const [fx, fy] = forecastEval.forecastXY, [ox, oy] = forecastEval.observedXY;
      o.mark("pred-ghost", fx, fy, .72, 0xffb347, 0, true);
      o.mark("obs-ghost", ox, oy, .72, 0x4ee6b8, 0, true);
      o.mark("pred-point", fx, fy, .55, 0xffb347, .32);
      o.mark("obs-point", ox, oy, .55, 0x4ee6b8, .32);
      o.path("error", [{x:fx, y:fy}, {x:ox, y:oy}], .26, .55, 0xff6b6b, .95);
    }
    const cg = frame.clearance_geometry;
    if (!layers.bodyClearance || !cg?.computable || activeTargetId == null) return;
    const geometry = cg.targets[String(activeTargetId)];
    const outline = (key: string, poly: [number, number][] | null | undefined, color: number) => {
      if (!poly?.length) return;
      o.path(key, [...poly, poly[0]].map(([x,y]) => ({x,y})), .06, .075, color, .8);
    };
    outline("ego-outline", cg.ego_corners, 0x7dd3fc);
    outline("target-outline", geometry?.target_corners, 0xfcd34d);
    if (geometry?.actual_line && geometry.actual_m != null) {
      const color = geometry.actual_m <= 1.5 ? 0xff4d5e : geometry.actual_m <= 4 ? 0xf59e0b : 0x34d399;
      o.path("caliper", geometry.actual_line.map(([x,y]) => ({x,y})), .22, .12, color);
      geometry.actual_line.forEach(([x,y], i) => o.mark(`end-${i}`, x, y, .16, color, .18));
    }
  }, [activePrediction, activeTargetId, env?.scene_id, forecastEval, frame, layers, sceneId, selectedModeIdx]);

  const viewRef = useRef({ frame, env, sceneId, activeTargetId, cameraMode, playing, currentTime });
  useLayoutEffect(() => {
    viewRef.current = { frame, env, sceneId, activeTargetId, cameraMode, playing, currentTime };
    dirty.current = true;
  }, [frame, env, sceneId, activeTargetId, cameraMode, playing, currentTime]);

  // One render loop reads the parent playback clock; paused frames use raw log poses.
  useEffect(() => {
    let raf = 0;
    let lastMs = 0;
    const screenPoint = new THREE.Vector3();
    const renderFrame = (nowMs: number) => {
      const rt = runtimeRef.current;
      if (rt && (dirty.current || viewRef.current.playing) && !rt.renderer.getContext().isContextLost()) {
        dirty.current = false;
        const {frame, env, sceneId, activeTargetId, cameraMode, playing, currentTime} = viewRef.current;
        const clock = playing ? playheadRef.current : currentTime;
        const pose = playing && env?.scene_id === sceneId ? interpolateMotionAt(env, clock) : null;
        const syncedFrame = frame && (playing ? Math.abs(clock - frame.t_s) <= .55 : Math.abs(clock - frame.t_s) < 1e-5)
          ? frame : undefined;
        const raw = syncedFrame?.ego;
        const ego = pose?.ego ?? (raw && validXY(raw) && raw.heading != null ? {
          x:raw.x, y:raw.y, heading:raw.heading, brake:syncedFrame?.chassis?.brake ?? null,
        } : null);
        const dt = Math.min(.1, Math.max(0, (nowMs-lastMs)/1000));
        lastMs = nowMs;
        if (ego && validXY(ego) && Number.isFinite(ego.heading)) {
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

          if (!playing || rig.initializedScene !== sceneId) {
            rig.target.copy(desiredTarget);
            rig.camPos.copy(desiredCam);
            rig.initializedScene = sceneId;
          } else {
            const alpha = 1 - Math.exp(-18 * dt);
            rig.target.lerp(desiredTarget, alpha);
            rig.camPos.lerp(desiredCam, alpha);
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
          pose?.obstacles ?? (syncedFrame?.objects ?? [])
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
          if (!validXY(obs) || !Number.isFinite(obs.heading) || (ego && Math.hypot(obs.x-ego.x, obs.y-ego.y) > 650)) continue;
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
          const length = Number.isFinite(obs.length) && obs.length > 0 && obs.length < 80 ? obs.length : 4.5;
          const width = Number.isFinite(obs.width) && obs.width > 0 && obs.width < 16 ? obs.width : 1.95;
          const h = isPed ? 1.72 : length > 6.5 ? 2.45 : 1.48;
          vis.shadow.scale.set(length, width, 1);

          vis.body.scale.set(length, h * 0.44, width);
          vis.body.position.y = h * 0.22 + 0.18;

          vis.cabin.visible = !isPed;
          vis.cabin.scale.set(length, h, width);
          vis.cabin.position.set(-length * 0.06, h * 0.64, 0);

          vis.roof.visible = !isPed;
          vis.roof.scale.set(length, h, width);
          vis.roof.position.set(-length * 0.07, h * 0.85, 0);

          vis.headlights.visible = !isPed;
          vis.headlights.scale.set(1, 1, width);
          vis.headlights.position.set(length * 0.5, h * 0.34, 0);

          vis.taillights.visible = !isPed;
          vis.taillights.scale.set(1, 1, width);
          vis.taillights.position.set(-length * 0.5, h * 0.36, 0);

          const wxOff = length * 0.3;
          const wzOff = width * 0.46;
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
          vis.haloFrame.scale.set(length, 1, width);

          const speed = obs.speed_mps ?? 0;
          if (speed >= 0.8) {
            const vecLen = Math.min(7.5, Math.max(1.2, speed * 0.48));
            vis.speedShaft.visible = true;
            vis.speedHead.visible = true;
            vis.speedShaft.scale.set(vecLen, 1, 1);
            vis.speedShaft.position.set(length * 0.5 + vecLen * 0.5 + 0.15, 0.09, 0);
            vis.speedHead.position.set(length * 0.5 + vecLen + 0.3, 0.09, 0);
          } else {
            vis.speedShaft.visible = false;
            vis.speedHead.visible = false;
          }
        }

        rt.obstaclesMap.forEach((vis, id) => {
          if (!seenIds.has(id)) {
            vis.root.visible = false;
            if (rt.obstaclesMap.size > Math.max(64, seenIds.size)) {
              rt.actorsGroup.remove(vis.root);
              disposeObject3D(vis.root);
              rt.obstaclesMap.delete(id);
            }
          }
        });

        if (!rt.egoMesh.visible && rigRef.current.initializedScene !== sceneId) {
          const recorded = obsList.find(o => o.id === activeTargetId && validXY(o)) ?? obsList.find(validXY);
          const mapAnchor = env?.scene_id === sceneId ? env.motion.ego.find(validXY) : undefined;
          const anchor = recorded ?? mapAnchor;
          if (anchor) {
            const pos = apolloToThree(anchor.x, anchor.y, .6);
            rt.camera.position.set(pos.x-19, 12, pos.z+10);
            rt.camera.up.set(0, 1, 0);
            rt.camera.lookAt(pos);
            rigRef.current.target.copy(pos);
            rigRef.current.camPos.copy(rt.camera.position);
            rigRef.current.initializedScene = sceneId;
          }
        }
        rt.renderer.render(rt.scene, rt.camera);

        const tag = tagRef.current;
        if (tag) {
          const actor = activeTargetId == null ? null : rt.obstaclesMap.get(activeTargetId);
          tag.hidden = true;
          if (actor?.root.visible) {
            screenPoint.copy(actor.root.position);
            screenPoint.y += actor.roof.position.y + .8;
            screenPoint.project(rt.camera);
            if (Math.abs(screenPoint.x) < .96 && Math.abs(screenPoint.y) < .96 && Math.abs(screenPoint.z) <= 1) {
              const x = (1 + screenPoint.x) * .5 * rt.size.width;
              const y = (1 - screenPoint.y) * .5 * rt.size.height;
              tag.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -100%)`;
              tag.hidden = false;
            }
          }
        }
      }
      raf = requestAnimationFrame(renderFrame);
    };
    raf = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(raf);
  }, [playheadRef]);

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
    dirty.current = true;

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
    dirty.current = true;
    const factor = e.deltaY > 0 ? 1.1 : 1 / 1.1;
    rigRef.current.distance = Math.max(10, Math.min(150, rigRef.current.distance * factor));
  };

  const compact = activeScreen === "entry" || activeScreen === "report";
  const predSeq =
    pinnedPrediction?.seq ??
    (activePrediction && "pred_seq" in activePrediction ? activePrediction.pred_seq : null);
  const modeCount = activePrediction?.modes.length ?? 0;
  const visibleObstacleIds = useMemo(() => {
    const ids = new Set<number>(Object.keys(env?.motion.obstacles ?? {}).map(Number));
    frame?.objects.forEach(o => ids.add(o.id));
    return [...ids].filter(Number.isFinite).sort((a, b) => a-b);
  }, [env?.motion.obstacles, frame?.objects]);
  const target = frame?.objects.find(o => o.id === activeTargetId);
  const decision = activeTargetId == null ? undefined : frame?.planning?.decisions.find(
    d => String(d.id) === String(activeTargetId) || d.object_name === String(activeTargetId));
  const clearance = activeTargetId == null ? undefined : frame?.clearance_geometry?.targets[String(activeTargetId)];
  const metres = (v: N | undefined) => v == null ? "—" : `${v.toFixed(2)} m`;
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

        {!webglError && (!env || env.scene_id !== sceneId || renderedSceneId !== sceneId) && (
          <div className="apollo-3d-loading" role="status" aria-live="polite">
            <Loader2 size={26} className="spin" aria-hidden="true" />
            <strong>正在加载三维场景与道路数据…</strong>
            <span>正在读取高精地图、自车轨迹与周边障碍物运动，请稍候</span>
          </div>
        )}

        <span ref={tagRef} hidden className="apollo-focus-id" aria-hidden="true">
          #{activeTargetId}
        </span>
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
        {!compact && (
          <div className="apollo-3d-hud-bottom">
            <div
                className="apollo-3d-actor-strip"
                role="group"
                aria-label="三维场景目标点选"
                data-testid="apollo-3d-actor-strip"
              >
                <span>三维目标</span>
                {!visibleObstacleIds.length && <span>暂无记录</span>}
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
              <div className="apollo-3d-hud-card" data-testid="apollo-3d-pin-hud">
                <div className="apollo-3d-hud-row">
                <span className="apollo-3d-target-pill">
                  <Navigation size={11} aria-hidden="true" />
                  {frame ? `目标 ${activeTargetId == null ? "—" : "#"+activeTargetId}` : "读取该帧…"}
                </span>
                <button
                  type="button"
                  className={`apollo-3d-pin-btn ${pinnedPrediction ? "is-pinned" : ""}`}
                  title={pinnedPrediction ? `固定于 ${fmt(pinnedPrediction.issuedTimeS, 2)} s，点击取消固定` : "固定当前预测版本"}
                  onClick={onTogglePinPrediction}
                  disabled={!activePrediction}
                >
                  {pinnedPrediction ? (
                    <>
                      <PinOff size={11} aria-hidden="true" />
                      已固定预测 #{pinnedPrediction.seq ?? "—"}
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
                  <select
                    disabled={modeCount < 2}
                    aria-label="预测候选轨迹选择"
                    className="apollo-3d-mode-select"
                    value={Math.max(0, Math.min(selectedModeIdx, modeCount - 1))}
                    onChange={(e) => onSelectModeIdx(Number(e.target.value))}
                  >
                    {!modeCount && <option value={0}>无候选</option>}
                    {activePrediction?.modes.map((m, i) => (
                      <option key={i} value={i}>
                        候选 {i + 1} ({fmt((m.probability ?? 0) * 100, 0)}%)
                      </option>
                    ))}
                  </select>
              </div>
              <div className="apollo-3d-hud-metrics">
                <span>目标速度 <b>{target?.speed_mps == null ? "—" : `${(target.speed_mps*3.6).toFixed(1)} km/h`}</b></span>
                <span title={decision?.type ?? undefined}>规划决策 <b>{decisionLabelZh(decision?.type || decision?.action) ?? "—"}</b></span>
                <span title={clearance?.reason ?? frame?.clearance_geometry?.reason ?? undefined}>实测车距 <b>{metres(clearance?.actual_m)}</b></span>
                <span>规划车距 <b>{metres(clearance?.planned_m)}</b></span>
                <span title={forecastEval.reason ?? "预测位置与未来同目标实测位置的中心距离"}>预测误差 <b>{metres(forecastEval.errorM)}</b></span>
                <span>事后观测 <b>{forecastEval.observationTimeS == null ? "—" : `${fmt(forecastEval.observationTimeS, 2)} s`}</b></span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

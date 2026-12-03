import * as THREE from "three";

type XY = { x: number; y: number };
type Shape = "ribbon" | "dashes" | "chevrons";

export const validXY = (p: {x: number | null; y: number | null}): p is XY =>
  p.x != null && p.y != null && Number.isFinite(p.x) && Number.isFinite(p.y) &&
  Math.abs(p.x) <= 2e7 && Math.abs(p.y) <= 2e7;

/** One draw call per trajectory/style. Local vertices preserve centimetres at UTM coordinates. */
export class StageOverlays {
  readonly group = new THREE.Group();
  private paths = new Map<string, THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>>();
  private markers = new Map<string, THREE.Object3D>();

  reset() {
    for (const item of this.group.children) {
      const visual = item as THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
      visual.geometry.dispose();
      visual.material.dispose();
    }
    this.group.clear();
    this.paths.clear();
    this.markers.clear();
  }

  begin() {
    for (const item of this.group.children) item.visible = false;
  }

  path(key: string, points: XY[], width: number, height: number, color: number, opacity = 1, shape: Shape = "ribbon") {
    if (points.length < 2 || !validXY(points[0])) return;
    const first = points[0];
    const vertices: number[] = [];
    let distance = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      if (!validXY(a) || !validXY(b)) continue;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      // Disconnected trajectory samples must not create kilometre-long arrows or strips.
      if (length < 0.001 || length > 500) continue;
      const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
      const vertex = (along: number, across: number) => vertices.push(
        a.x - first.x + dx * along - dy * across, 0, -(a.y - first.y + dy * along + dx * across));
      const strip = (lo: number, hi: number) => {
        const half = width * 0.5;
        vertex(lo, half); vertex(lo, -half); vertex(hi, half);
        vertex(hi, half); vertex(lo, -half); vertex(hi, -half);
      };
      if (shape === "ribbon") strip(0, length);
      else if (shape === "dashes") {
        for (let p = -(distance % 2.6); p < length; p += 2.6) {
          if (p + 1.5 > 0) strip(Math.max(p, 0), Math.min(p + 1.5, length));
        }
      } else {
        for (let p = 5.5 - (distance % 5.5); p <= length; p += 5.5) {
          vertex(p, 0); vertex(p - .72, width); vertex(p - .39, 0);
          vertex(p, 0); vertex(p - .39, 0); vertex(p - .72, -width);
        }
      }
      distance += length;
    }
    if (!vertices.length) return;
    let mesh = this.paths.get(key);
    if (!mesh) {
      mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({
        side: THREE.DoubleSide, transparent: true, depthWrite: false,
      }));
      this.paths.set(key, mesh);
      this.group.add(mesh);
    }
    let pos = mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!pos || pos.array.length < vertices.length) {
      // WebGL buffer attributes cannot grow in place; dispose only on capacity growth.
      mesh.geometry.dispose();
      pos = new THREE.BufferAttribute(new Float32Array(3 * 2 ** Math.ceil(Math.log2(vertices.length / 3))), 3);
      pos.setUsage(THREE.DynamicDrawUsage);
      mesh.geometry.setAttribute("position", pos);
    }
    pos.array.set(vertices);
    pos.clearUpdateRanges();
    pos.addUpdateRange(0, vertices.length);
    pos.needsUpdate = true;
    mesh.geometry.setDrawRange(0, vertices.length / 3);
    mesh.frustumCulled = false;
    mesh.material.color.setHex(color);
    mesh.material.opacity = opacity;
    mesh.position.set(first.x, height, -first.y);
    mesh.visible = true;
  }

  mark(key: string, x: number, y: number, z: number, color: number, radius: number, box = false) {
    if (!validXY({x, y})) return;
    let obj = this.markers.get(key);
    if (!obj) {
      if (box) {
        const geom = new THREE.BoxGeometry(3.8, 1.35, 1.82);
        obj = new THREE.LineSegments(new THREE.EdgesGeometry(geom), new THREE.LineBasicMaterial({color}));
        geom.dispose();
      } else {
        obj = new THREE.Mesh(new THREE.SphereGeometry(radius, 10, 8), new THREE.MeshBasicMaterial({color}));
      }
      this.group.add(obj);
      this.markers.set(key, obj);
    }
    const mat = (obj as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>).material;
    mat.color.setHex(color);
    obj.position.set(x, z, -y);
    obj.visible = true;
  }
}

import type { BufferGeometry, Material, Mesh } from "three";
import { MarchingCubes } from "three/examples/jsm/objects/MarchingCubes.js";

export const LOGO_MORPH_SECONDS = 0.46;

// All three marks are extrusions. Blend their signed outlines before extruding
// so the holes can open and close without pairing unrelated mesh vertices.
const size = 64;
const half = size / 2;
const radius = half - 4;
const area = size * size;
const outlines = new WeakMap<BufferGeometry, Float32Array>();

export function prepareOutline(geometry: BufferGeometry) {
  const cached = outlines.get(geometry);
  if (cached) return cached;
  const position = geometry.getAttribute("position");
  const index = geometry.index;
  const count = index?.count ?? position.count;
  const field = new Float32Array(area).fill(Infinity);
  const inside = new Uint8Array(area);
  const vertex = (i: number) => index ? index.getX(i) : i;
  // Intersect the center plane, then measure each sample's distance to
  // the nearest segment. An odd number of crossings means it's inside.
  for (let i = 0; i < count; i += 3) {
    let ax = NaN;
    let ay = NaN;
    for (let j = 0; j < 3; j++) {
      const a = vertex(i + j);
      const b = vertex(i + (j + 1) % 3);
      const z = position.getZ(a);
      const end = position.getZ(b);
      if ((z > 0) === (end > 0)) continue;
      const t = z / (z - end);
      const bx = half + radius * (position.getX(a) * (1 - t) + position.getX(b) * t);
      const by = half + radius * (position.getY(a) * (1 - t) + position.getY(b) * t);
      if (Number.isNaN(ax)) {
        ax = bx;
        ay = by;
        continue;
      }
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSq = dx * dx + dy * dy;
      if (!lengthSq) break;
      for (let y = 0; y < size; y++) {
        const crossing = (ay > y) !== (by > y) ? ax + (y - ay) * dx / dy : -1;
        for (let x = 0; x < size; x++) {
          const k = y * size + x;
          if (x < crossing) inside[k] = inside[k]! ^ 1;
          const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSq));
          const d = (x - ax - u * dx) ** 2 + (y - ay - u * dy) ** 2;
          if (d < field[k]!) field[k] = d;
        }
      }
      break;
    }
  }
  for (let i = 0; i < area; i++) field[i] = Math.sqrt(field[i]!) * (inside[i] ? 1 : -1);
  outlines.set(geometry, field);
  return field;
}

export function createLogoMorph(mesh: Mesh<BufferGeometry, Material>) {
  let surface: MarchingCubes | undefined;
  let target = mesh.geometry;
  let start = 0;
  let from: Float32Array | undefined;
  let depth = 0;
  let initialDepth = 0;
  const current = new Float32Array(area);
  const blended = new Float32Array(area);
  const thickness = (g: BufferGeometry) => g.boundingBox!.max.z * radius;

  function change(next: BufferGeometry, animate: boolean) {
    if (next === target) return;
    if (!animate || !target.getAttribute("position")) {
      from = undefined;
      mesh.geometry = target = next;
      mesh.scale.setScalar(1);
      return;
    }
    initialDepth = from ? depth : thickness(target);
    from = from ? current.slice() : prepareOutline(target);
    target = next;
    prepareOutline(next);
    surface ??= new MarchingCubes(size, mesh.material, false, false, 30000);
    surface.isolation = 0;
    start = performance.now() / 1000;
  }

  function update(now: number, reduced: boolean) {
    if (!from || !surface) return;
    const t = Math.max(0, (now - start) / LOGO_MORPH_SECONDS);
    if (reduced || t >= 1) {
      mesh.geometry = target;
      mesh.scale.setScalar(1);
      from = undefined;
      return;
    }
    const mix = t * t * (3 - 2 * t);
    const to = prepareOutline(target);
    depth = initialDepth + (thickness(target) - initialDepth) * mix;
    const swell = 1.65 * Math.sin(Math.PI * mix);
    for (let i = 0; i < area; i++) {
      blended[i] = from[i]! * (1 - mix) + to[i]! * mix + swell;
    }
    // Soften the ridges where unrelated contours meet only during the blend.
    current.set(blended);
    for (let i = size + 1; i < area - size - 1; i++) {
      const neighbors = blended[i - 1]! + blended[i + 1]! + blended[i - size]! + blended[i + size]!;
      current[i] = blended[i]! + (neighbors - 4 * blended[i]!) * mix * (1 - mix);
    }
    // Smooth intersection with the two faces rounds the edges in 3D.
    for (let z = 0; z < size; z++) {
      const face = depth - Math.abs(z - half);
      for (let i = 0; i < area; i++) {
        const side = current[i]!;
        const bevel = Math.max(0, 3 - Math.abs(side - face));
        surface.field[z * area + i] = Math.min(side, face) - bevel * bevel / 12;
      }
    }
    surface.normal_cache.fill(0);
    surface.update();
    mesh.geometry = surface.geometry;
    mesh.scale.setScalar(half / radius);
  }

  return { change, update, dispose: () => surface?.geometry.dispose() };
}

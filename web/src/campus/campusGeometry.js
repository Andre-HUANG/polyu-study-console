// Footprint geometry shared by the campus scene and its landmark models:
// rings are [x, z] metres (x east, z south), outer rings counter-clockwise on the map.
import * as THREE from "three";

export const DEG = Math.PI / 180;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export function pointsOf(flat) {
  const points = [];
  for (let i = 0; i < flat.length; i += 2) points.push([flat[i], flat[i + 1]]);
  return points;
}

export function inside([x, z], ring) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x1, z1] = ring[i], [x2, z2] = ring[j];
    if ((z1 > z) !== (z2 > z) && x < ((x2 - x1) * (z - z1)) / (z2 - z1) + x1) hit = !hit;
  }
  return hit;
}

export function ringArea(ring) {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return Math.abs(sum) / 2;
}

/** Collects flat-shaded triangles with optional per-vertex colour and material groups. */
export class Mesher {
  constructor(colors = false) {
    this.position = []; this.normal = []; this.uv = []; this.color = colors ? [] : null; this.groups = [];
  }
  get count() { return this.position.length / 3; }
  begin(materialIndex) {
    this.close();
    this.groups.push({ start: this.count, count: 0, materialIndex });
  }
  close() {
    const group = this.groups.at(-1);
    if (group) group.count = this.count - group.start;
  }
  /** Two triangles for a quad given counter-clockwise as seen from its front. */
  quad(a, b, c, d, color) {
    this.triangle(a, b, c, color);
    this.triangle(a, c, d, color);
  }
  triangle(a, b, c, color) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz) || 1;
    nx /= length; ny /= length; nz /= length;
    for (const p of [a, b, c]) {
      this.position.push(p[0], p[1], p[2]);
      this.normal.push(nx, ny, nz);
      this.uv.push(p[3] || 0, p[4] || 0);
      if (this.color) this.color.push(color.r, color.g, color.b);
    }
  }
  geometry() {
    this.close();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.position, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(this.normal, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.color) geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.color, 3));
    for (const group of this.groups) if (group.count) geometry.addGroup(group.start, group.count, group.materialIndex);
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    return geometry;
  }
}

/** Roof height across a footprint: flat, or a skillion falling towards roof:direction. */
export function roofHeight(volume, outer, top, scale) {
  if (!volume.skillion) return () => top;
  const [direction, drop] = volume.skillion;
  const dx = Math.sin(direction * DEG), dn = Math.cos(direction * DEG);
  const along = ([x, z]) => x * dx - z * dn;
  let min = Infinity, max = -Infinity;
  for (const point of outer) { const v = along(point); min = Math.min(min, v); max = Math.max(max, v); }
  const fall = Math.min(drop * scale, (top - (volume.b || 0)) * 0.9);  // OSM can tag a drop taller than the part
  return (point) => top - fall * clamp((along(point) - min) / (max - min || 1), 0, 1);
}

export function addWalls(mesher, volume, tile, scale = 1, color) {
  const rings = volume.r.map(pointsOf);
  const base = volume.b, top = base + (volume.h - base) * scale;
  const heightAt = roofHeight(volume, rings[0], top, scale);
  for (const ring of rings) {
    let along = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i], q = ring[(i + 1) % ring.length];
      const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (length < 0.05) continue;
      const u0 = along / tile.tileW, u1 = (along + length) / tile.tileW, tp = heightAt(p), tq = heightAt(q);
      const a = [p[0], base, p[1], u0, base / tile.tileH], b = [q[0], base, q[1], u1, base / tile.tileH];
      const c = [q[0], tq, q[1], u1, tq / tile.tileH], d = [p[0], tp, p[1], u0, tp / tile.tileH];
      mesher.triangle(a, b, c, color);
      mesher.triangle(a, c, d, color);
      along += length;
    }
  }
}

export function addCap(mesher, rings, heightAt, color, tile = 24) {
  const contour = rings[0].map(([x, z]) => new THREE.Vector2(x, -z));
  const holes = rings.slice(1).map((ring) => ring.map(([x, z]) => new THREE.Vector2(x, -z)));
  let faces;
  try { faces = THREE.ShapeUtils.triangulateShape(contour, holes); } catch { return; }
  const all = rings.flat();
  for (const [i, j, k] of faces) {
    let a = all[i], b = all[j], c = all[k];
    if (!a || !b || !c) continue;
    if ((b[0] - a[0]) * (a[1] - c[1]) - (a[1] - b[1]) * (c[0] - a[0]) < 0) [b, c] = [c, b];
    const vertex = (p) => [p[0], heightAt(p), p[1], p[0] / tile, -p[1] / tile];
    mesher.triangle(vertex(a), vertex(b), vertex(c), color);
  }
}

export function addRoof(mesher, volume, scale = 1, color) {
  const rings = volume.r.map(pointsOf);
  const top = volume.b + (volume.h - volume.b) * scale;
  addCap(mesher, rings, roofHeight(volume, rings[0], top, scale), color);
}

export function addRibbon(mesher, points, width, y, color, skirt) {
  if (points.length < 2) return;
  const left = [], right = [];
  for (let i = 0; i < points.length; i++) {
    const prev = points[Math.max(0, i - 1)], next = points[Math.min(points.length - 1, i + 1)];
    let dx = next[0] - prev[0], dz = next[1] - prev[1];
    const length = Math.hypot(dx, dz) || 1;
    dx /= length; dz /= length;
    let nx = dz, nz = -dx;  // left of travel on the map (x east, z south)
    if (i > 0 && i < points.length - 1) {  // mitre, limited so sharp bends stay tidy
      const ax = points[i][0] - prev[0], az = points[i][1] - prev[1], al = Math.hypot(ax, az) || 1;
      const cos = Math.abs((ax / al) * dx + (az / al) * dz);
      const stretch = 1 / Math.max(0.6, Math.sqrt((1 + cos) / 2));
      nx *= stretch; nz *= stretch;
    }
    left.push([points[i][0] + nx * width / 2, points[i][1] + nz * width / 2]);
    right.push([points[i][0] - nx * width / 2, points[i][1] - nz * width / 2]);
  }
  for (let i = 0; i < points.length - 1; i++) {
    const l0 = [left[i][0], y, left[i][1]], r0 = [right[i][0], y, right[i][1]];
    const l1 = [left[i + 1][0], y, left[i + 1][1]], r1 = [right[i + 1][0], y, right[i + 1][1]];
    mesher.triangle(l0, r0, r1, color);
    mesher.triangle(l0, r1, l1, color);
    if (skirt) {  // viaduct deck edges
      const below = y - 1.4;
      mesher.triangle([r0[0], below, r0[2]], [r1[0], below, r1[2]], r1, skirt);
      mesher.triangle([r0[0], below, r0[2]], r1, r0, skirt);
      mesher.triangle([l1[0], below, l1[2]], [l0[0], below, l0[2]], l0, skirt);
      mesher.triangle([l1[0], below, l1[2]], l0, l1, skirt);
    }
  }
}

export function addBox(mesher, x, z, size, height, color) {
  const h = size / 2, corners = [[x - h, z + h], [x + h, z + h], [x + h, z - h], [x - h, z - h]];  // counter-clockwise on the map
  addWalls(mesher, { r: [corners.flat()], b: 0, h: height }, { tileW: 10, tileH: 10 }, 1, color);
}

/** One geometry from several meshers, each becoming the material group of its index. */
export function mergeMeshers(meshers) {
  const position = [], normal = [], uv = [], geometry = new THREE.BufferGeometry();
  meshers.forEach((mesher, materialIndex) => {
    const start = position.length / 3;
    for (const value of mesher.position) position.push(value);
    for (const value of mesher.normal) normal.push(value);
    for (const value of mesher.uv) uv.push(value);
    if (mesher.position.length) geometry.addGroup(start, mesher.position.length / 3, materialIndex);
  });
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normal, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  return geometry;
}

export function centroid(points) {
  return points.reduce((sum, [x, z]) => [sum[0] + x / points.length, sum[1] + z / points.length], [0, 0]);
}

/** Unit inward normal of edge i of a counter-clockwise ring. */
function inwardNormal(ring, i) {
  const p = ring[i], q = ring[(i + 1) % ring.length];
  const length = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
  return [(q[1] - p[1]) / length, (p[0] - q[0]) / length];
}

/** Move each edge inwards by distance(i) (negative grows the ring) and re-join the corners. */
export function offsetRing(ring, distance) {
  const n = ring.length;
  const lines = ring.map((p, i) => {
    const q = ring[(i + 1) % n], [nx, nz] = inwardNormal(ring, i), d = typeof distance === "function" ? distance(i) : distance;
    return { x: p[0] + nx * d, z: p[1] + nz * d, dx: q[0] - p[0], dz: q[1] - p[1] };
  });
  return ring.map((p, i) => {
    const a = lines[(i - 1 + n) % n], b = lines[i];
    const cross = a.dx * b.dz - a.dz * b.dx;
    if (Math.abs(cross) < 1e-6) return [b.x, b.z];
    const t = ((b.x - a.x) * b.dz - (b.z - a.z) * b.dx) / cross;
    const point = [a.x + a.dx * t, a.z + a.dz * t];
    return Math.hypot(point[0] - p[0], point[1] - p[1]) > 6 ? [b.x, b.z] : point;  // cap sharp mitres
  });
}

/** Part of a ring on the side where x*nx + z*nz >= limit (Sutherland–Hodgman). */
export function clipRing(ring, nx, nz, limit) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const da = a[0] * nx + a[1] * nz - limit, db = b[0] * nx + b[1] * nz - limit;
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

export function nearBoundary(point, ring, tolerance) {
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const t = clamp(((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / (dx * dx + dz * dz || 1), 0, 1);
    if (Math.hypot(a[0] + dx * t - point[0], a[1] + dz * t - point[1]) < tolerance) return true;
  }
  return false;
}

/**
 * For rings that touch (parts of one building): false for each edge hidden against a neighbour
 * at least as tall there (roofs[k] gives part k's roof height at a point).
 */
export function outsideEdges(rings, roofs = [], tolerance = 0.8) {
  return rings.map((ring, k) => ring.map((p, i) => {
    const q = ring[(i + 1) % ring.length], middle = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    return !rings.some((other, j) => j !== k && nearBoundary(p, other, tolerance) && nearBoundary(q, other, tolerance)
      && (!roofs[j] || !roofs[k] || roofs[j](middle) >= roofs[k](middle) - 0.5));
  }));
}

/**
 * Sample the outside edges of a ring every `step` metres. Each sample carries its distance
 * along the ring and an inward vector whose corners are mitred, so recessed faces join up.
 */
export function edgeRuns(ring, outside, step) {
  const n = ring.length, normals = ring.map((_, i) => inwardNormal(ring, i));
  const mitre = (i) => {
    const a = normals[(i - 1 + n) % n], b = normals[i], k = 1 + a[0] * b[0] + a[1] * b[1];
    return k < 0.35 ? b : [(a[0] + b[0]) / k, (a[1] + b[1]) / k];
  };
  const runs = [];
  let walked = 0;
  for (let i = 0; i < n; i++) {
    const p = ring[i], q = ring[(i + 1) % n], length = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (outside[i] && length > 0.05) {
      const pieces = Math.max(1, Math.ceil(length / step)), samples = [];
      for (let j = 0; j <= pieces; j++) {
        const t = j / pieces;
        const normal = j === 0 && outside[(i - 1 + n) % n] ? mitre(i) : j === pieces && outside[(i + 1) % n] ? mitre((i + 1) % n) : normals[i];
        samples.push({ x: p[0] + (q[0] - p[0]) * t, z: p[1] + (q[1] - p[1]) * t, s: walked + length * t, nx: normal[0], nz: normal[1] });
      }
      runs.push(samples);
    }
    walked += length;
  }
  return runs;
}

/**
 * Round a ring's corners by repeated corner cutting (Chaikin), never cutting more than `cut`
 * metres from a corner. Corners where keep(point) is true stay exactly where they are.
 */
export function roundCorners(ring, keep, cut = 5, rounds = 3) {
  let points = ring.map((point) => ({ point, fixed: keep(point) }));
  for (let round = 0; round < rounds; round++) {
    const next = [];
    points.forEach((vertex, i) => {
      if (vertex.fixed) {
        next.push(vertex);
        return;
      }
      const before = points[(i - 1 + points.length) % points.length].point, after = points[(i + 1) % points.length].point;
      const [x, z] = vertex.point;
      for (const other of [before, after]) {
        const length = Math.hypot(other[0] - x, other[1] - z) || 1, t = Math.min(0.25, cut / length);
        next.push({ point: [x + (other[0] - x) * t, z + (other[1] - z) * t], fixed: false });
      }
    });
    points = next;
    cut /= 2;
  }
  return points.map((vertex) => vertex.point);
}

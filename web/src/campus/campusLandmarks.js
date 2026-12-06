// Hand-detailed models of two landmarks, still placed on their OpenStreetMap footprints:
// the Jockey Club Innovation Tower (Zaha Hadid, 76 m) and Li Ka Shing Tower (Block M).
import { Mesher, addCap, addWalls, centroid, clipRing, edgeRuns, mergeMeshers, nearBoundary, offsetRing, outsideEdges, pointsOf, roofHeight, roundCorners, smooth } from "./campusGeometry.js";

const flat = (ring) => ring.flat();

/**
 * Storey bands around the outside edges of a ring: a solid band (spandrel or louvre) standing
 * proud, glass recessed `depth` behind it up to the next band, and a parapet band under the roof.
 */
function addBands(out, ring, outside, options) {
  const { from, floorHeight, depth, roofAt, band, bend = () => 0, deform = (x, y, z) => [x, y, z], step = 3, parapet = 1.3, tiles = {} } = options;
  const vertex = (x, y, z, s, tile) => {
    const [X, Y, Z] = deform(x, y, z);
    return [X, Y, Z, tile ? s / tile.tileW : 0, tile ? Y / tile.tileH : 0];
  };
  for (const samples of edgeRuns(ring, outside, step)) {
    for (let j = 0; j < samples.length - 1; j++) {
      const a = samples[j], b = samples[j + 1];
      const roofA = roofAt([a.x, a.z]), roofB = roofAt([b.x, b.z]);
      const capA = roofA - parapet, capB = roofB - parapet;
      const ia = [a.x + a.nx * depth, a.z + a.nz * depth], ib = [b.x + b.nx * depth, b.z + b.nz * depth];
      const outer = (point, y, s, tile) => vertex(point.x, y, point.z, s, tile);
      const inner = (point, y, s, tile) => vertex(point[0], y, point[1], s, tile);
      for (let k = 0; from + k * floorHeight < Math.max(capA, capB); k++) {
        const base = from + k * floorHeight;
        const a0 = Math.min(base + bend(k, a.s), capA), b0 = Math.min(base + bend(k, b.s), capB);
        const a1 = Math.min(a0 + band(k, a.s), capA), b1 = Math.min(b0 + band(k, b.s), capB);
        const a2 = Math.max(a1, Math.min(base + floorHeight + bend(k + 1, a.s), capA));
        const b2 = Math.max(b1, Math.min(base + floorHeight + bend(k + 1, b.s), capB));
        if (a1 - a0 > 0.02 || b1 - b0 > 0.02) {
          const t = tiles.band;
          out.band.quad(outer(a, a0, a.s, t), outer(b, b0, b.s, t), outer(b, b1, b.s, t), outer(a, a1, a.s, t));
          out.band.quad(outer(a, a1, a.s, t), outer(b, b1, b.s, t), inner(ib, b1, b.s, t), inner(ia, a1, a.s, t));
          out.band.quad(inner(ia, a0, a.s, t), inner(ib, b0, b.s, t), outer(b, b0, b.s, t), outer(a, a0, a.s, t));
        }
        if (a2 - a1 > 0.02 || b2 - b1 > 0.02) {
          const t = tiles.glass;
          out.glass.quad(inner(ia, a1, a.s, t), inner(ib, b1, b.s, t), inner(ib, b2, b.s, t), inner(ia, a2, a.s, t));
        }
      }
      const t = tiles.parapet;
      out.parapet.quad(outer(a, capA, a.s, t), outer(b, capB, b.s, t), outer(b, roofB, b.s, t), outer(a, roofA, a.s, t));
      out.parapet.quad(inner(ia, capA, a.s, t), inner(ib, capB, b.s, t), outer(b, capB, b.s, t), outer(a, capA, a.s, t));
    }
  }
}

/** Vertical walls along the outside edges between two heights (deformed like the bands). */
function addPlainWalls(mesher, ring, outside, bottom, top, deform, tile) {
  for (const samples of edgeRuns(ring, outside, 1e6)) {
    for (let j = 0; j < samples.length - 1; j++) {
      const a = samples[j], b = samples[j + 1];
      const v = (point, y) => { const [x, Y, z] = deform(point.x, y, point.z); return [x, Y, z, point.s / tile.tileW, Y / tile.tileH]; };
      mesher.quad(v(a, bottom), v(b, bottom), v(b, top), v(a, top));
    }
  }
}

/**
 * Jockey Club Innovation Tower: white aluminium louvres that thicken, thin and ripple floor by
 * floor around recessed blue glass, a solid lower zone with slots, a base that narrows towards
 * the north so the southern nose cantilevers, and the sloped tops OSM records for each part.
 * Groups: 0 louvres, 1 glass, 2 concrete, 3 roof.
 */
export function buildInnovationTower(building, tiles) {
  const louvre = new Mesher(), glass = new Mesher(), concrete = new Mesher(), roof = new Mesher();
  const towers = building.volumes.filter((volume) => volume.h >= 40);
  const podium = building.volumes.filter((volume) => volume.h < 40);
  // Zaha Hadid's tower flows: round every outside corner, keeping corners the parts share.
  const sharp = towers.map((volume) => pointsOf(volume.r[0]));
  const rings = sharp.map((ring, k) => roundCorners(ring, (point) => sharp.some((other, j) => j !== k && nearBoundary(point, other, 0.8)), 7));
  const roofs = towers.map((volume, i) => roofHeight(volume, rings[i], volume.h, 1));
  const outside = outsideEdges(rings, roofs);
  const north = rings.reduce((best, ring) => (centroid(ring)[1] < centroid(best)[1] ? ring : best));
  const [cx, cz] = centroid(north);
  const deform = (x, y, z) => {
    const f = 0.8 + 0.2 * smooth(8, 36, y);
    return [cx + (x - cx) * f, y, cz + (z - cz) * f];
  };
  rings.forEach((ring, i) => {
    const seed = i * 1.7 + 0.4;
    addBands({ band: louvre, glass, parapet: louvre }, ring, outside[i], {
      from: 9, floorHeight: 4.8, depth: 0.9, roofAt: roofs[i], deform, parapet: 1.4, tiles: { glass: tiles.vGlass },
      band: (k, s) => (k < 2 ? 3.9 : 1.15 + 0.55 * (0.5 + 0.5 * Math.sin(k * 0.9 + seed)) + 0.22 * Math.sin(s / 9 + k)),
      bend: (k, s) => 0.95 * smooth(1.5, 4, k) * Math.sin((s / 58) * Math.PI * 2 + k * 0.55 + seed)
    });
    addPlainWalls(concrete, ring, outside[i], 0, 9, deform, tiles.plainBrick);
    addCap(roof, [ring], roofs[i]);
  });
  for (const volume of podium) {
    addWalls(concrete, volume, tiles.plainBrick);
    const ring = pointsOf(volume.r[0]);
    addCap(concrete, [ring], roofHeight(volume, ring, volume.h, 1));
  }
  return mergeMeshers([louvre, glass, concrete, roof]);
}

/**
 * Li Ka Shing Tower: red-brick spandrels with recessed bronze ribbon windows, a light sign band,
 * a darker glass curtain wall on the side facing the EF wing, and a glass drum with dark bands and a
 * mast on a recessed floor. Groups: 0 brick, 1 ribbon glass, 2 stone, 3 curtain wall, 4 drum,
 * 5 roof, 6 metal.
 */
export function buildLiKaShingTower(building, tiles, glassToward) {
  const brick = new Mesher(), ribbon = new Mesher(), stone = new Mesher(), curtain = new Mesher();
  const drum = new Mesher(), roof = new Mesher(), metal = new Mesher();
  const slab = building.volumes.find((volume) => !volume.b) || building.volumes[0];
  const crown = building.volumes.find((volume) => volume.b > 0);
  const body = pointsOf(slab.r[0]);
  const bodyTop = 64, wingTop = slab.h, drumBase = 68.5, top = Math.max(crown?.h || 0, slab.h + 8);
  addBands({ band: brick, glass: ribbon, parapet: stone }, body, body.map(() => true), {
    from: 0, floorHeight: 4, depth: 0.45, roofAt: () => bodyTop, parapet: 1.6, step: 1e6,
    band: () => 1.65, tiles: { band: tiles.plainBrick, glass: tiles.mGlass, parapet: tiles.plainBrick }
  });
  addCap(roof, [body], () => bodyTop);

  // The darker glass curtain wall clads the side facing `glassToward` (the EF wing) and rises a
  // few storeys higher than the brick.
  const [mx0, mz0] = centroid(body);
  const [tx, tz] = glassToward || [mx0, mz0 + 1];
  const aim = [tx - mx0, tz - mz0], aimLength = Math.hypot(aim[0], aim[1]) || 1;
  let side = 0, best = -Infinity;
  body.forEach((p, i) => {
    const q = body[(i + 1) % body.length], length = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    const facing = ((p[1] - q[1]) * aim[0] + (q[0] - p[0]) * aim[1]) / length / aimLength;  // outward normal · aim
    if (facing * Math.sqrt(length) > best) { best = facing * Math.sqrt(length); side = i; }
  });
  const p = body[side], q = body[(side + 1) % body.length], length = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
  const nx = (p[1] - q[1]) / length, nz = (q[0] - p[0]) / length;
  const reach = Math.max(...body.map(([x, z]) => x * nx + z * nz));
  const wing = offsetRing(clipRing(body, nx, nz, reach - 4), -0.35);
  if (wing.length >= 3) {
    addWalls(curtain, { r: [flat(wing)], b: 0, h: wingTop }, tiles.mCurtain);
    addCap(roof, [wing], () => wingTop);
  }

  // Recessed floor, then the banded glass drum with a stone rim and a mast.
  const setback = offsetRing(body, 4);
  addWalls(curtain, { r: [flat(setback)], b: bodyTop, h: drumBase }, tiles.mCurtain);
  addCap(roof, [setback], () => drumBase);
  const ring = crown ? pointsOf(crown.r[0]) : offsetRing(body, 8);
  addWalls(drum, { r: [flat(ring)], b: drumBase, h: top - 1 }, tiles.mDrum);
  addWalls(stone, { r: [flat(offsetRing(ring, -0.25))], b: top - 1, h: top }, tiles.plainBrick);
  addCap(roof, [offsetRing(ring, -0.25)], () => top);
  const [mx, mz] = centroid(ring);
  const mast = [[mx + 2.4, mz - 1], [mx + 3.1, mz - 1], [mx + 3.1, mz - 1.7], [mx + 2.4, mz - 1.7]];
  addWalls(metal, { r: [flat(mast)], b: top, h: top + 10 }, tiles.plainBrick);
  return mergeMeshers([brick, ribbon, stone, curtain, drum, roof, metal]);
}

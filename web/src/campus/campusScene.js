// Real-time 3D diorama of the PolyU Hung Hom campus. Footprints and heights come from
// OpenStreetMap (web/assets/polyu-campus.json, © OpenStreetMap contributors, ODbL);
// facades, trees and light are generated here with three.js.
import * as THREE from "three";
import { DEG, Mesher, addBox, addCap, addRibbon, addRoof, addWalls, centroid, clamp, inside, lerp, offsetRing, pointsOf, ringArea, smooth } from "./campusGeometry.js";
import { buildInnovationTower, buildLiKaShingTower } from "./campusLandmarks.js";

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

function seeded(seed) {
  let value = seed % 2147483647 || 1;
  return () => (value = (value * 16807) % 2147483647) / 2147483647;
}

/** Solar azimuth (from north, clockwise) and elevation for Hung Hom at a given instant. */
export function sunPosition(date) {
  const lat = 22.304 * DEG, lon = 114.18;
  const time = new Date(date);
  const day = (time.getTime() - Date.UTC(time.getUTCFullYear(), 0, 0)) / 86400_000;
  const b = (2 * Math.PI * (day - 81)) / 365;
  const declination = 23.44 * DEG * Math.sin(b);
  const equation = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);
  const utc = time.getUTCHours() + time.getUTCMinutes() / 60 + time.getUTCSeconds() / 3600;
  const hourAngle = ((utc + lon / 15 + equation / 60) - 12) * 15 * DEG;
  const elevation = Math.asin(Math.sin(lat) * Math.sin(declination) + Math.cos(lat) * Math.cos(declination) * Math.cos(hourAngle));
  const azimuth = Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle) * Math.sin(lat) - Math.tan(declination) * Math.cos(lat)) + Math.PI;
  return { azimuth, elevation };
}

// Facade tiles: `cell` metres per window column, `floor` metres per storey, window box as cell fractions.
const FACADES = {
  // PolyU wings: brick bands with continuous dark ribbon windows; cores are near-blank brick drums.
  brick: { cell: 3.6, floor: 4, cols: 8, rows: 4, wall: [150, 66, 52], grain: 11, win: [0, 1, 0.34, 0.78], glass: ["#7a8da1", "#26303b"], mullion: 1.2, lit: 0.5 },
  core: { cell: 3, floor: 4, cols: 4, rows: 4, wall: [146, 63, 50], grain: 12, win: [0.42, 0.58, 0.12, 0.88], glass: ["#64788b", "#222a33"], skip: 0.86, lit: 0.55 },
  tower: { cell: 2.4, floor: 4, cols: 10, rows: 4, wall: [147, 63, 50], grain: 10, win: [0.18, 0.82, 0.24, 0.8], glass: ["#7d92a8", "#27313d"], lit: 0.55 },
  library: { cell: 4, floor: 4, cols: 6, rows: 4, wall: [153, 70, 56], grain: 10, win: [0.04, 0.96, 0.16, 0.86], glass: ["#88a0b8", "#2a3846"], mullion: 1.33, lit: 0.72 },
  hall: { cell: 6, floor: 4, cols: 4, rows: 4, wall: [140, 60, 49], grain: 11, win: [0.08, 0.92, 0.6, 0.82], glass: ["#6a7e92", "#25303a"], skip: 0.45, lit: 0.65 },
  itower: { cell: 1.6, floor: 4.8, cols: 16, rows: 4, wall: [238, 240, 243], grain: 3, band: true, win: [0, 1, 0.02, 0.6], glass: ["#8aa0b6", "#2b3745"], lit: 0.9, cool: true, even: true },
  glass: { curtain: true, cell: 1.5, floor: 4, cols: 16, rows: 4, tint: [66, 98, 108], frame: [198, 205, 210], spandrel: 0.14, spandrelTint: [58, 68, 74], lit: 0.6 },
  city: { cell: 3, floor: 3.2, cols: 8, rows: 8, wall: [246, 244, 240], grain: 5, win: [0.2, 0.8, 0.3, 0.74], glass: ["#a3adb8", "#5d6772"], skip: 0.06, lit: 0.4 },
  // Landmark surfaces (campusLandmarks.js): plain brick, and glass that fills the whole tile.
  plainBrick: { cell: 3.6, floor: 4, cols: 8, rows: 4, wall: [150, 66, 52], grain: 12, win: [0, 0, 0, 0], glass: ["#000", "#000"], skip: 1, lit: 0 },
  // Curtain-wall glass (paintCurtain): pane tint, aluminium frame and an optional spandrel band.
  vGlass: { curtain: true, cell: 1.5, floor: 4.8, cols: 20, rows: 4, tint: [46, 68, 92], frame: [206, 214, 222], spandrel: 0, lit: 0.9, cool: true },
  mGlass: { curtain: true, cell: 1.6, floor: 4, cols: 16, rows: 4, tint: [78, 64, 52], frame: [96, 82, 70], spandrel: 0, lit: 0.62 },
  mCurtain: { curtain: true, cell: 1.5, floor: 4, cols: 16, rows: 4, tint: [36, 54, 74], frame: [176, 186, 198], spandrel: 0.2, spandrelTint: [30, 38, 48], lit: 0.6 },
  mDrum: { curtain: true, cell: 2, floor: 4, cols: 16, rows: 4, tint: [60, 82, 100], frame: [160, 168, 176], spandrel: 0.26, spandrelTint: [54, 46, 42], lit: 0.8 }
};
const CITY_TINTS = ["#e2ddd5", "#d8d1c6", "#cfccc6", "#ddd5c8", "#cbd1d7", "#e4ded3", "#d5cfc5"];
// Hong Kong's year: spring cotton-tree (kapok) red and bauhinia pink, summer flame trees,
// autumn gold, and winter's dull greens with bauhinia in bloom.
const SEASON_TREES = {
  spring: [["#7cb65a", 0.2], ["#8fc46a", 0.16], ["#6aa64e", 0.14], ["#f4a7c6", 0.16], ["#ffd2e3", 0.1], ["#e2533f", 0.12], ["#a9d27a", 0.12]],
  summer: [["#2f7d32", 0.24], ["#3b8c3c", 0.22], ["#4a9b45", 0.2], ["#286b2d", 0.14], ["#e8562d", 0.12], ["#f08a2c", 0.08]],
  autumn: [["#cfa53b", 0.16], ["#e3b647", 0.12], ["#d9792f", 0.18], ["#c45232", 0.14], ["#8f9b3f", 0.14], ["#6d8b3b", 0.14], ["#a5573a", 0.12]],
  winter: [["#5d7d47", 0.24], ["#6b8a52", 0.2], ["#7d8f63", 0.14], ["#b98ab9", 0.16], ["#9a8466", 0.14], ["#8a9474", 0.12]]
};
const SEASON_GROUND = {
  spring: { grass: "#93c266", park: "#88ba5e", wood: "#6aa04c", pitch: "#6fb057" },
  summer: { grass: "#6aab4c", park: "#5fa247", wood: "#46853b", pitch: "#58a049" },
  autumn: { grass: "#a8b25a", park: "#9cab53", wood: "#808f44", pitch: "#7aa64f" },
  winter: { grass: "#9aa874", park: "#91a26b", wood: "#728a57", pitch: "#7f9f60" }
};
// Daylight per season: sun colour/strength, sky and ground bounce, shadow softness (haze), the
// reflected sky, ground tone and how full the tree crowns are.
const SEASON_LOOK = {
  spring: { sun: "#fff0e6", sunI: 2.75, hemiSky: "#e5e8fb", hemiGround: "#b9aa96", hemiI: 1.12, exposure: 0.97, shadow: 3.4, ground: "#cdc8bc", skyTop: "#6c9bd3", skyHorizon: "#ece6f0", skyGround: "#8e877a", trees: 1.0 },
  summer: { sun: "#fff6e8", sunI: 3.4, hemiSky: "#cbe2ff", hemiGround: "#a6af8a", hemiI: 1.0, exposure: 1.0, shadow: 1.5, ground: "#c7c3b6", skyTop: "#3c82d6", skyHorizon: "#d5eaf7", skyGround: "#87816f", trees: 1.06 },
  autumn: { sun: "#ffd3a1", sunI: 2.95, hemiSky: "#efdfc6", hemiGround: "#c29e75", hemiI: 1.03, exposure: 0.97, shadow: 2.2, ground: "#d1c4ae", skyTop: "#6d98c6", skyHorizon: "#f3ddc0", skyGround: "#8f8270", trees: 0.97 },
  winter: { sun: "#eef0ff", sunI: 2.5, hemiSky: "#d2ddf0", hemiGround: "#aaa59c", hemiI: 1.08, exposure: 0.95, shadow: 2.6, ground: "#c6c5c1", skyTop: "#7b9ec9", skyHorizon: "#dce5ee", skyGround: "#8a877f", trees: 0.86 }
};
const NIGHT_LOOK = { sun: "#a6b8ff", sunI: 0.8, hemiSky: "#3d4d86", hemiGround: "#1c1a22", hemiI: 0.9, exposure: 1.15, shadow: 2.4, skyTop: "#050a18", skyHorizon: "#1d2745", skyGround: "#0b0d12" };
const PARTICLES = {
  petals: { count: 300, size: 3.6, colors: ["#ffc4da", "#ffe3ee", "#f49ac0", "#ffffff"] },
  leaves: { count: 300, size: 4.2, colors: ["#e8902f", "#d65a2c", "#f2c14e", "#b8452a"] },
  motes: { count: 140, size: 2.4, colors: ["#fff6d8", "#fffbe9"], additive: true },
  fireflies: { count: 120, size: 3.4, colors: ["#d9ff8a", "#f4ff9e"], additive: true },
  snow: { count: 700, size: 3.2, colors: ["#ffffff", "#f4f8ff", "#e9f0fb"] }
};
const RAIN = { drops: 3600, splashes: 420, radius: 290, top: 130, wind: 4.5 };
const AREA_STYLE = {
  rail: { y: 0.12, color: "#b5ada3" }, platform: { y: 0.5, color: "#d3cdc5" }, grass: { y: 0.34, color: "#8fbd62" },
  park: { y: 0.38, color: "#86b65c" }, wood: { y: 0.36, color: "#6a9c4c" }, pitch: { y: 0.42, color: "#6cac56" },
  track: { y: 0.44, color: "#c35a40" }, pool: { y: 0.48, color: "#5bbbe0" }, water: { y: 0.3, color: "#7cc3e0" }
};

function drawCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return [canvas, canvas.getContext("2d")];
}

/** Paint a facade tile into colour, night-glow and roughness maps. */
function paintFacade(spec, seed) {
  const W = 512, H = 256, rnd = seeded(seed);
  const [colorCanvas, c] = drawCanvas(W, H), [glowCanvas, g] = drawCanvas(W, H), [roughCanvas, r] = drawCanvas(W, H);
  const [wr, wg, wb] = spec.wall;
  c.fillStyle = `rgb(${wr},${wg},${wb})`;
  c.fillRect(0, 0, W, H);
  const image = c.getImageData(0, 0, W, H);
  for (let i = 0; i < image.data.length; i += 4) {
    const n = (rnd() - 0.5) * spec.grain * 2;
    image.data[i] += n; image.data[i + 1] += n * 0.82; image.data[i + 2] += n * 0.72;
  }
  c.putImageData(image, 0, 0);
  const cw = W / spec.cols, fh = H / spec.rows;
  if (!spec.band && !spec.cool && wr > wb + 40) {  // brick coursing and darker slab edges
    c.fillStyle = "rgba(255, 228, 214, .07)";
    for (let y = 0; y < H; y += Math.max(2, fh / 7)) c.fillRect(0, Math.round(y), W, 1);
  }
  g.fillStyle = "#000";
  g.fillRect(0, 0, W, H);
  r.fillStyle = "rgb(0, 232, 0)";
  r.fillRect(0, 0, W, H);
  for (let row = 0; row < spec.rows; row++) {
    const floorBottom = H - row * fh;
    c.fillStyle = "rgba(40, 18, 12, .16)";
    if (!spec.band) c.fillRect(0, floorBottom - 2, W, 2);
    if (spec.band) {  // white aluminium fins over a dark glass band (Innovation Tower)
      const finTop = floorBottom - fh, finBottom = floorBottom - spec.win[3] * fh;
      const fin = c.createLinearGradient(0, finTop, 0, finBottom);
      fin.addColorStop(0, "#fbfcfd"); fin.addColorStop(0.7, "#e7eaee"); fin.addColorStop(1, "#c9ced5");
      c.fillStyle = fin;
      c.fillRect(0, finTop, W, finBottom - finTop);
      r.fillStyle = "rgb(0, 120, 0)";
      r.fillRect(0, finTop, W, finBottom - finTop);
    }
    for (let col = 0; col < spec.cols; col++) {
      if (spec.skip && rnd() < spec.skip) continue;
      const [x0, x1, y0, y1] = spec.win;
      const x = col * cw + x0 * cw, w = (x1 - x0) * cw, top = floorBottom - y1 * fh, h = (y1 - y0) * fh;
      const glass = c.createLinearGradient(0, top, 0, top + h);
      glass.addColorStop(0, spec.glass[0]); glass.addColorStop(1, spec.glass[1]);
      c.fillStyle = glass;
      c.fillRect(x, top, w, h);
      c.fillStyle = "rgba(0, 0, 0, .25)";
      c.fillRect(x, top, w, Math.max(1, h * 0.09));
      if (spec.mullion || spec.band || spec.cool) {
        c.fillStyle = spec.band ? "rgba(225, 232, 240, .42)" : "rgba(30, 30, 34, .55)";
        const step = spec.mullion ? (spec.mullion / spec.cell) * cw : cw;
        for (let mx = x + step; mx < x + w - 1; mx += step) c.fillRect(Math.round(mx), top, 1, h);
      }
      r.fillStyle = "rgb(0, 30, 0)";
      r.fillRect(x, top, w, h);
      if (rnd() < spec.lit) {
        const k = spec.even ? 0.8 + rnd() * 0.2 : 0.55 + rnd() * 0.45;
        const warm = spec.cool && rnd() < 0.75 ? [222, 234, 255] : [255, 206 + rnd() * 30, 138 + rnd() * 40];
        g.fillStyle = `rgb(${warm.map((v) => Math.round(v * k)).join(",")})`;
        g.fillRect(x, top, w, h);
        if (!spec.even && rnd() < 0.3) {  // half-closed blinds
          g.fillStyle = "rgba(0, 0, 0, .7)";
          g.fillRect(x, top, w, h * (0.3 + rnd() * 0.4));
        }
      }
    }
  }
  return { colorCanvas, glowCanvas, roughCanvas, tileW: spec.cols * spec.cell, tileH: spec.rows * spec.floor };
}

/**
 * Curtain-wall glass: panes of slightly different tint inside aluminium mullions and transoms,
 * an optional opaque spandrel at each slab, and a night map of offices lit from the ceiling.
 * The third canvas carries roughness in green and metalness in blue.
 */
function paintCurtain(spec, seed) {
  const W = 1024, H = 512, rnd = seeded(seed);
  const [colorCanvas, c] = drawCanvas(W, H), [glowCanvas, g] = drawCanvas(W, H), [roughCanvas, r] = drawCanvas(W, H);
  const cw = W / spec.cols, fh = H / spec.rows, frame = Math.max(2, Math.round(cw * 0.055));
  const rgb = (value, k = 1) => `rgb(${value.map((v) => Math.max(0, Math.min(255, Math.round(v * k)))).join(",")})`;
  c.fillStyle = rgb(spec.frame);
  c.fillRect(0, 0, W, H);
  r.fillStyle = "rgb(255, 90, 215)";  // aluminium: roughness .35, metalness .85
  r.fillRect(0, 0, W, H);
  g.fillStyle = "#000";
  g.fillRect(0, 0, W, H);
  for (let row = 0; row < spec.rows; row++) {
    const floorTop = row * fh, spandrel = (spec.spandrel || 0) * fh;
    const top = floorTop + frame, bottom = floorTop + fh - spandrel - frame;
    if (spandrel > 0) {
      c.fillStyle = rgb(spec.spandrelTint, 0.95 + rnd() * 0.1);
      c.fillRect(0, floorTop + fh - spandrel, W, spandrel);
      r.fillStyle = "rgb(255, 118, 70)";
      r.fillRect(0, floorTop + fh - spandrel, W, spandrel);
    }
    for (let col = 0; col < spec.cols; col++) {
      const x = col * cw + frame / 2, w = cw - frame, k = 0.9 + rnd() * 0.2;
      const pane = c.createLinearGradient(0, top, 0, bottom);
      pane.addColorStop(0, rgb(spec.tint, k * 1.08));
      pane.addColorStop(1, rgb(spec.tint, k * 0.9));
      c.fillStyle = pane;
      c.fillRect(x, top, w, bottom - top);
      r.fillStyle = `rgb(255, ${Math.round(10 + rnd() * 14)}, 0)`;  // glass: smooth and dielectric
      r.fillRect(x, top, w, bottom - top);
      if (rnd() < spec.lit) {
        const light = spec.cool && rnd() < 0.8 ? [214, 230, 255] : [255, 224, 176], level = 0.6 + rnd() * 0.4;
        const lamp = g.createLinearGradient(0, top, 0, bottom);
        lamp.addColorStop(0, rgb(light, level));
        lamp.addColorStop(0.35, rgb(light, level * 0.82));
        lamp.addColorStop(1, rgb(light, level * 0.45));
        g.fillStyle = lamp;
        g.fillRect(x, top, w, bottom - top);
        if (rnd() < 0.22) {  // lowered blinds
          g.fillStyle = "rgba(0, 0, 0, .75)";
          g.fillRect(x, top, w, (bottom - top) * (0.25 + rnd() * 0.5));
        }
      }
    }
  }
  return { colorCanvas, glowCanvas, roughCanvas, tileW: spec.cols * spec.cell, tileH: spec.rows * spec.floor };
}

function paintRoof(seed, base) {
  const W = 256, rnd = seeded(seed);
  const [canvas, c] = drawCanvas(W, W);
  c.fillStyle = base;
  c.fillRect(0, 0, W, W);
  const image = c.getImageData(0, 0, W, W);
  for (let i = 0; i < image.data.length; i += 4) {
    const n = (rnd() - 0.5) * 16;
    image.data[i] += n; image.data[i + 1] += n; image.data[i + 2] += n;
  }
  c.putImageData(image, 0, 0);
  c.fillStyle = "rgba(0, 0, 0, .06)";
  for (let i = 0; i < 14; i++) c.fillRect(rnd() * W, rnd() * W, 10 + rnd() * 26, 8 + rnd() * 18);  // plant and skylights
  return canvas;
}

/** Fade every surface to transparent towards the diorama's rim (premultiplied output). */
function fadeAtRim(material, fade, snow) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCampusFade = fade;
    shader.uniforms.uCampusSnow = snow;
    shader.uniforms.uSnowCover = { value: material.userData.snowCover ?? 1 };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vCampusWorld;\nvarying float vCampusUp;")
      .replace("#include <project_vertex>", `#include <project_vertex>
        vec4 campusWorld = vec4( transformed, 1.0 );
        vec3 campusNormal = objectNormal;
        #ifdef USE_INSTANCING
          campusWorld = instanceMatrix * campusWorld;
          campusNormal = mat3( instanceMatrix ) * campusNormal;
        #endif
        vCampusWorld = ( modelMatrix * campusWorld ).xyz;
        vCampusUp = normalize( mat3( modelMatrix ) * campusNormal ).y;`);
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform vec3 uCampusFade;\nuniform float uCampusSnow;\nuniform float uSnowCover;\nvarying vec3 vCampusWorld;\nvarying float vCampusUp;")
      .replace("#include <color_fragment>", `#include <color_fragment>
        // Snow lies on roofs, ground and tree tops, never on walls.
        diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.92, 0.94, 0.97 ), uCampusSnow * uSnowCover * smoothstep( 0.45, 0.85, vCampusUp ) );`)
      .replace("#include <dithering_fragment>", `#include <dithering_fragment>
        // Walls darken where they meet the ground (a cheap stand-in for ambient occlusion).
        float campusWall = 1.0 - smoothstep( 0.55, 0.9, abs( vCampusUp ) );
        gl_FragColor.rgb *= mix( 1.0, mix( 0.6, 1.0, smoothstep( 0.0, 8.0, vCampusWorld.y ) ), campusWall );
        gl_FragColor *= 1.0 - smoothstep( uCampusFade.z * 0.7, uCampusFade.z, distance( vCampusWorld.xz, uCampusFade.xy ) );`);
  };
  material.customProgramCacheKey = () => "campus-rim-fade-ao-snow";
  return material;
}

const TILE = { tileW: 10, tileH: 10 };

/** A low wall around a roof edge: outside face, inside face and coping. */
function addParapet(mesher, ring, top, height, thickness, color) {
  const inner = offsetRing(ring, thickness);
  if (ringArea(inner) < 4) return;
  const hole = [...inner].reverse();
  addWalls(mesher, { r: [ring.flat()], b: top, h: top + height }, TILE, 1, color);
  addWalls(mesher, { r: [hole.flat()], b: top, h: top + height }, TILE, 1, color);
  addCap(mesher, [ring, hole], () => top + height, color);
}

/** Corners of a w×d rectangle centred on (x, z), long side along `angle`, counter-clockwise on the map. */
function rectangle(x, z, w, d, angle) {
  const ca = Math.cos(angle), sa = Math.sin(angle);
  return [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([u, v]) => [x + u * ca + v * sa, z - (-u * sa + v * ca)]);
}

/** Lift rooms, chillers and tanks scattered over a flat roof (plus an optional green roof). */
function addRoofPlant(mesher, ring, top, rnd, colors, green) {
  let angle = 0, longest = 0;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length], length = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (length > longest) { longest = length; angle = Math.atan2(q[1] - p[1], q[0] - p[0]); }
  });
  const safe = offsetRing(ring, 1.8);
  if (green && ringArea(safe) > 60) addCap(mesher, [safe], () => top + 0.12, green);
  const xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]);
  const want = Math.min(7, 1 + Math.floor(ringArea(ring) / 360));
  for (let placed = 0, tries = 0; placed < want && tries < want * 10; tries++) {
    const x = lerp(Math.min(...xs), Math.max(...xs), rnd()), z = lerp(Math.min(...zs), Math.max(...zs), rnd());
    const w = 2.4 + rnd() * 5.5, d = 1.8 + rnd() * 3.6, height = 1.1 + rnd() * 2.6;
    const corners = rectangle(x, z, w, d, angle);
    if (!corners.every((corner) => inside(corner, safe))) continue;
    const color = colors[Math.floor(rnd() * colors.length)];
    addWalls(mesher, { r: [corners.flat()], b: top, h: top + height }, TILE, 1, color);
    addCap(mesher, [corners], () => top + height, color);
    placed++;
  }
}

/** A tree crown built from a few overlapping smooth blobs, darker underneath. */
function canopyCluster(rnd) {
  const blobs = [[0, 0, 0, 1], [0.55, -0.18, 0.28, 0.72], [-0.52, -0.12, -0.3, 0.7], [0.12, 0.42, -0.12, 0.62], [-0.2, -0.05, 0.55, 0.6]];
  const position = [], normal = [], color = [];
  for (const [bx, by, bz, radius] of blobs) {
    const blob = new THREE.IcosahedronGeometry(radius, 1).translate(bx, by, bz);
    const p = blob.attributes.position, n = blob.attributes.normal;
    for (let i = 0; i < p.count; i++) {
      position.push(p.getX(i), p.getY(i), p.getZ(i));
      normal.push(n.getX(i), n.getY(i), n.getZ(i));
      const shade = (0.6 + 0.4 * smooth(-0.9, 0.95, p.getY(i))) * (0.94 + rnd() * 0.12);
      color.push(shade, shade, shade);
    }
    blob.dispose();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normal, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(color, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

export class CampusScene {
  constructor(canvas, model, index, hooks = {}) {
    this.canvas = canvas;
    this.model = model;
    this.index = index;
    this.hooks = hooks;
    this.layout = { cx: 0.5, cy: 0.5, fillV: 0.8, fillH: 0.8, focus: 1 };
    this.view = { target: new THREE.Vector3(0, 18, -60), yaw: 32 * DEG, pitch: 36 * DEG, dist: 900 };
    this.limits = { min: 70, max: 1700 };
    this.velocity = 0;
    this.autoRotate = true;
    this.zoom = false;
    this.active = true;
    this.pointers = new Map();
    this.selected = [];
    this.hovered = null;
    this.idleSince = 0;
    this.disposables = [];
    this.clock = performance.now();
    this.frame = this.frame.bind(this);

    const renderer = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, premultipliedAlpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    this.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x9aa6b2, 0);  // always present so weather changes never recompile shaders
    this.camera = new THREE.PerspectiveCamera(30, 2, 4, 6000);
    this.fade = { value: new THREE.Vector3(model.center[0], model.center[1], model.radius * 0.93) };
    this.snow = { value: 0 };
    this.raycaster = new THREE.Raycaster();

    this.buildLights();
    this.buildEnvironment();
    this.buildMaterials();
    this.buildGround();
    this.buildCity();
    this.buildCampus();
    this.buildRooftops();
    this.buildTrees();
    this.buildMarkers();
    this.buildSky();
    this.buildParticles();
    this.buildRain();
    this.listen();
  }

  track(item) { this.disposables.push(item); return item; }

  texture(canvas, color) {
    const texture = this.track(new THREE.CanvasTexture(canvas));
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.anisotropy = this.anisotropy;
    return texture;
  }

  material(options) {
    return fadeAtRim(this.track(new THREE.MeshStandardMaterial(options)), this.fade, this.snow);
  }

  /** Physically based glass or coated metal; keeps its own reflection strength (`reflect`). */
  physical(options, reflect) {
    const material = fadeAtRim(this.track(new THREE.MeshPhysicalMaterial(options)), this.fade, this.snow);
    material.userData.reflect = reflect;
    (this.reflective ||= []).push(material);
    return material;
  }

  buildLights() {
    this.hemi = new THREE.HemisphereLight(0xdbe8ff, 0xb5a48d, 1.05);
    this.sun = new THREE.DirectionalLight(0xfff2e0, 3);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, { left: -470, right: 470, top: 470, bottom: -470, near: 20, far: 2400 });
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.9;
    this.sun.shadow.radius = 2.4;
    this.sun.target.position.set(this.model.center[0], 0, this.model.center[1]);
    this.scene.add(this.hemi, this.sun, this.sun.target);
  }

  buildEnvironment() {  // a soft sky dome so glass and aluminium pick up reflections
    const sky = new THREE.Scene();
    const dome = new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), new THREE.ShaderMaterial({
      side: THREE.BackSide,
      uniforms: { top: { value: new THREE.Color("#7fb1ea") }, horizon: { value: new THREE.Color("#eef3f7") }, ground: { value: new THREE.Color("#8d8476") } },
      vertexShader: "varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: `uniform vec3 top; uniform vec3 horizon; uniform vec3 ground; varying vec3 vDir;
        void main() { float h = vDir.y; vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.6)) : mix(horizon, ground, pow(-h, 0.4)); gl_FragColor = vec4(c, 1.0); }`
    }));
    sky.add(dome);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envTarget = this.track(pmrem.fromScene(sky, 0.03));
    pmrem.dispose();
    dome.geometry.dispose();
    dome.material.dispose();
    this.scene.environment = this.envTarget.texture;
    this.scene.environmentIntensity = 0.6;
  }

  buildMaterials() {
    this.facades = {};
    let seed = 11;
    for (const [kind, spec] of Object.entries(FACADES)) {
      const painted = spec.curtain ? paintCurtain(spec, seed += 97) : paintFacade(spec, seed += 97);
      this.facades[kind] = { tileW: painted.tileW, tileH: painted.tileH };
      const surface = this.texture(painted.roughCanvas, false);
      const maps = {
        map: this.texture(painted.colorCanvas, true), roughnessMap: surface, roughness: 1,
        emissiveMap: this.texture(painted.glowCanvas, true), emissive: 0xffffff, emissiveIntensity: 0
      };
      this.facades[kind].material = spec.curtain
        ? this.physical({ ...maps, metalnessMap: surface, metalness: 1, ior: 1.85, specularIntensity: 1, clearcoat: 0.35, clearcoatRoughness: 0.05 }, 1.7)
        : this.material({ ...maps, metalness: kind === "itower" ? 0.18 : 0, vertexColors: kind === "city" });
    }
    const roof = this.texture(paintRoof(5, "#a39b91"), true);
    this.roofs = {
      campus: this.material({ map: roof, roughness: 0.96, color: 0xffffff }),
      white: this.material({ color: 0xf1f3f5, roughness: 0.6, metalness: 0.1 }),
      city: this.material({ map: this.texture(paintRoof(9, "#cbc6bf"), true), vertexColors: true, roughness: 0.95 })
    };
    this.landmark = {
      louvre: this.physical({ color: 0xf4f6f8, roughness: 0.26, metalness: 0.12, clearcoat: 0.6, clearcoatRoughness: 0.12 }, 1.1),
      concrete: this.material({ color: 0xb3b0a9, roughness: 0.93 }),
      stone: this.material({ color: 0xe6dfd2, roughness: 0.75 }),
      metal: this.material({ color: 0x8d939b, roughness: 0.35, metalness: 0.75 })
    };
    this.overlay = this.track(new THREE.MeshBasicMaterial({
      color: 0xff7a59, transparent: true, opacity: 0.26, blending: THREE.AdditiveBlending, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
    }));
    this.hoverOverlay = this.track(this.overlay.clone());
    this.hoverOverlay.color.set(0xffffff);
    this.hoverOverlay.opacity = 0.14;
  }

  buildGround() {
    const [cx, cz] = this.model.center;
    const ground = new THREE.Mesh(this.track(new THREE.CircleGeometry(this.model.radius, 160)),
      this.groundMaterial = this.material({ color: 0xcbc5ba, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(cx, 0, cz);
    ground.receiveShadow = true;
    this.scene.add(ground);

    const podium = new Mesher();
    for (const flat of this.model.campus) addCap(podium, [pointsOf(flat)], () => 0.24, null, 30);
    this.addMesh(podium.geometry(), this.material({ color: 0xd2bba4, roughness: 0.92 }), { receive: true });

    this.areaMaterials = {};
    const meshers = {};
    for (const area of this.model.areas) {
      const style = AREA_STYLE[area.t];
      if (!style) continue;
      const mesher = meshers[area.t] ||= new Mesher();
      addCap(mesher, area.r.map(pointsOf), () => style.y, null, 20);
      if (area.t === "track") {  // the green infield of a running track
        const rings = area.r.map(pointsOf);
        const outer = rings[0];
        const [mx, mz] = outer.reduce((s, p) => [s[0] + p[0] / outer.length, s[1] + p[1] / outer.length], [0, 0]);
        const infield = (meshers.pitch ||= new Mesher());
        addCap(infield, [outer.map(([x, z]) => [mx + (x - mx) * 0.8, mz + (z - mz) * 0.74])], () => 0.46, null, 20);
      }
    }
    for (const [type, mesher] of Object.entries(meshers)) {
      const style = AREA_STYLE[type];
      const material = this.material({ color: new THREE.Color(style.color), roughness: type === "pool" ? 0.15 : 0.95, metalness: type === "pool" ? 0.1 : 0 });
      this.areaMaterials[type] = material;
      this.addMesh(mesher.geometry(), material, { receive: true });
    }

    const roads = new Mesher(true);
    const asphalt = new THREE.Color("#6b6e74"), deck = new THREE.Color("#a7a39c"), ballast = new THREE.Color("#8c837a");
    const pillars = new Mesher(true);
    for (const road of this.model.roads) {
      const points = pointsOf(road.p);
      addRibbon(roads, points, road.w, road.y || 0.55, asphalt, road.y ? deck : null);
      if (road.y) {
        let walked = 0;
        for (let i = 1; i < points.length; i++) {
          const length = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
          for (let s = 38 - walked % 38; s < length; s += 38) {
            const t = s / length;
            addBox(pillars, lerp(points[i - 1][0], points[i][0], t), lerp(points[i - 1][1], points[i][1], t), 1.8, road.y - 1.4, deck);
          }
          walked += length;
        }
      }
    }
    for (const rail of this.model.rails) addRibbon(roads, pointsOf(rail), 3.4, 0.62, ballast);
    const roadMaterial = this.roadMaterial = this.material({ vertexColors: true, roughness: 0.92, emissive: 0x6b4a24, emissiveIntensity: 0 });
    roadMaterial.userData.snowCover = 0.5;  // traffic keeps the roads half clear
    this.addMesh(roads.geometry(), roadMaterial, { receive: true });
    this.addMesh(pillars.geometry(), roadMaterial, { cast: true, receive: true });
  }

  addMesh(geometry, material, { cast = false, receive = false } = {}) {
    this.track(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    this.scene.add(mesh);
    return mesh;
  }

  buildCity() {
    const [cx, cz] = this.model.center, radius = this.model.radius;
    const mesher = new Mesher(true);
    const rnd = seeded(31);
    const city = this.model.city.map((volume) => {
      const ring = pointsOf(volume.r[0]);
      const [mx, mz] = ring.reduce((s, p) => [s[0] + p[0] / ring.length, s[1] + p[1] / ring.length], [0, 0]);
      const scale = 0.3 + 0.7 * smooth(radius, radius * 0.66, Math.hypot(mx - cx, mz - cz));
      return { volume, scale, tint: new THREE.Color(CITY_TINTS[Math.floor(rnd() * CITY_TINTS.length)]) };
    });
    mesher.begin(0);
    for (const item of city) addWalls(mesher, item.volume, this.facades.city, item.scale, item.tint);
    mesher.begin(1);
    for (const item of city) addRoof(mesher, item.volume, item.scale, item.tint);
    this.addMesh(mesher.geometry(), [this.facades.city.material, this.roofs.city], { cast: true, receive: true });
    this.footprints = [...this.model.city, ...this.model.buildings].map((volume) => {
      const ring = pointsOf(volume.r[0]);
      const xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]);
      return { ring, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
    });
  }

  buildCampus() {
    this.buildings = new Map();
    const f = this.facades, l = this.landmark;
    const landmarks = {  // detailed models; materials follow each builder's group order
      V: () => [buildInnovationTower(this.index.get("V"), f), [l.louvre, f.vGlass.material, l.concrete, this.roofs.white]],
      M: () => [buildLiKaShingTower(this.index.get("M"), f, this.centerOf("EF")),
        [f.plainBrick.material, f.mGlass.material, l.stone, f.mCurtain.material, f.mDrum.material, this.roofs.campus, l.metal]]
    };
    for (const [id, building] of this.index) {
      let geometry, materials;
      if (landmarks[id]) {
        [geometry, materials] = landmarks[id]();
      } else {
        const facade = this.facades[building.kind] || this.facades.brick;
        const mesher = new Mesher();
        mesher.begin(0);
        for (const volume of building.volumes) addWalls(mesher, volume, facade);
        mesher.begin(1);
        for (const volume of building.volumes) addRoof(mesher, volume);
        geometry = mesher.geometry();
        materials = [facade.material, building.kind === "itower" || building.kind === "glass" ? this.roofs.white : this.roofs.campus];
      }
      const mesh = this.addMesh(geometry, materials, { cast: true, receive: true });
      mesh.userData.buildingId = id;
      this.buildings.set(id, { mesh, building });
    }
    this.pickables = [...this.buildings.values()].filter((b) => b.building.en).map((b) => b.mesh);
  }

  /** Parapets, rooftop plant and the odd green roof, as one shadow-casting layer. */
  buildRooftops() {
    const mesher = new Mesher(true), rnd = seeded(404);
    const tones = { brick: new THREE.Color("#8d4436"), stone: new THREE.Color("#d9d2c5"), white: new THREE.Color("#e8ebee"), city: new THREE.Color("#cfccc6") };
    const plant = ["#c9ccd0", "#b8bcc1", "#dfe2e5", "#a8acb2", "#e9eaeb", "#9ea4aa"].map((hex) => new THREE.Color(hex));
    const green = new THREE.Color("#7c9a57");
    for (const [id, building] of this.index) {
      if (id === "V" || id === "M") continue;  // the landmark models carry their own tops
      const core = building.kind === "core";
      const rim = core ? tones.stone : building.kind === "glass" || building.kind === "itower" ? tones.white : tones.brick;
      for (const volume of building.volumes) {
        if (volume.skillion) continue;
        const ring = pointsOf(volume.r[0]);
        addParapet(mesher, ring, volume.h, core ? 0.7 : 1.05, 0.45, rim);
        if (!core && ringArea(ring) > 220) addRoofPlant(mesher, ring, volume.h, rnd, plant, building.kind === "brick" && rnd() < 0.2 ? green : null);
      }
    }
    const [cx, cz] = this.model.center;
    for (const volume of this.model.city) {
      const ring = pointsOf(volume.r[0]), [mx, mz] = centroid(ring);
      if (volume.b > 0 || Math.hypot(mx - cx, mz - cz) > this.model.radius * 0.62 || ringArea(ring) < 120) continue;
      addParapet(mesher, ring, volume.h, 0.8, 0.35, tones.city);
      if (ringArea(ring) > 300) addRoofPlant(mesher, ring, volume.h, rnd, plant, null);
    }
    this.addMesh(mesher.geometry(), this.material({ vertexColors: true, roughness: 0.82 }), { cast: true, receive: true });
  }

  centerOf(id) {
    const building = this.index.get(id);
    return building ? [(building.minX + building.maxX) / 2, (building.minZ + building.maxZ) / 2] : null;
  }

  occupied(point) {
    return this.footprints.some((f) => point[0] >= f.minX - 1.5 && point[0] <= f.maxX + 1.5 && point[1] >= f.minZ - 1.5 &&
      point[1] <= f.maxZ + 1.5 && inside(point, f.ring));
  }

  buildTrees() {
    const rnd = seeded(77);
    const [cx, cz] = this.model.center;
    const spots = [];
    for (let i = 0; i < this.model.trees.length; i += 2) spots.push([this.model.trees[i], this.model.trees[i + 1], 1.1]);
    const density = { wood: 1 / 75, park: 1 / 140, grass: 1 / 260 };
    for (const area of this.model.areas) {
      if (!density[area.t]) continue;
      const rings = area.r.map(pointsOf);
      const xs = rings[0].map((p) => p[0]), zs = rings[0].map((p) => p[1]);
      const want = Math.min(260, Math.round(ringArea(rings[0]) * density[area.t]));
      for (let placed = 0, tries = 0; placed < want && tries < want * 5; tries++) {
        const point = [lerp(Math.min(...xs), Math.max(...xs), rnd()), lerp(Math.min(...zs), Math.max(...zs), rnd())];
        if (!inside(point, rings[0]) || rings.slice(1).some((hole) => inside(point, hole)) || this.occupied(point)) continue;
        spots.push([point[0], point[1], 0.75 + rnd() * 0.55]);
        placed++;
      }
    }
    for (const flat of this.model.campus) {  // a planted edge along the campus boundary
      const ring = pointsOf(flat);
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
        for (let s = 6; s < length; s += 13 + rnd() * 6) {
          const point = [lerp(p[0], q[0], s / length), lerp(p[1], q[1], s / length)];
          if (!this.occupied(point)) spots.push([point[0], point[1], 0.8 + rnd() * 0.35]);
        }
      }
    }
    const trees = spots.filter(([x, z]) => Math.hypot(x - cx, z - cz) < this.model.radius * 0.97);
    const canopyGeometry = this.track(canopyCluster(seeded(5)));
    const trunkGeometry = this.track(new THREE.CylinderGeometry(0.2, 0.32, 1, 6).translate(0, 0.5, 0));
    this.canopyMaterial = this.material({ roughness: 0.92, vertexColors: true });
    const trunkMaterial = this.material({ color: 0x6d5644, roughness: 1 });
    const canopies = new THREE.InstancedMesh(canopyGeometry, this.canopyMaterial, trees.length);
    const trunks = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, trees.length);
    const matrix = new THREE.Matrix4(), position = new THREE.Vector3(), size = new THREE.Vector3(), white = new THREE.Color(1, 1, 1);
    this.treeSeeds = [];
    this.treeData = trees.map(([x, z, scale], i) => {
      const radius = (2.1 + rnd() * 1.3) * scale, trunk = (2.2 + rnd() * 1.4) * scale;
      const quaternion = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rnd() * Math.PI);
      matrix.compose(position.set(x, 0.3, z), quaternion, size.set(scale, trunk + radius * 0.3, scale));
      trunks.setMatrixAt(i, matrix);
      canopies.setColorAt(i, white);
      this.treeSeeds.push(rnd());
      return { x, z, radius, trunk, quaternion };
    });
    canopies.castShadow = trunks.castShadow = true;
    canopies.receiveShadow = true;
    this.canopies = canopies;
    this.layoutCanopies(1);
    this.scene.add(canopies, trunks);
  }

  /** Place the crowns; `scale` thins them in winter and fills them out in summer. */
  layoutCanopies(scale) {
    this.treeScale = scale;
    const matrix = new THREE.Matrix4(), position = new THREE.Vector3(), size = new THREE.Vector3();
    this.treeData.forEach((tree, i) => {
      const radius = tree.radius * scale;
      matrix.compose(position.set(tree.x, tree.trunk + radius * 0.72, tree.z), tree.quaternion, size.set(radius, radius * 0.86, radius));
      this.canopies.setMatrixAt(i, matrix);
    });
    this.canopies.instanceMatrix.needsUpdate = true;
    this.canopies.computeBoundingSphere();
  }

  treeColors(season) {
    this.treeColorCache ||= new Map();
    if (!this.treeColorCache.has(season)) {
      const palette = SEASON_TREES[season] || SEASON_TREES.summer, color = new THREE.Color();
      const out = new Float32Array(this.treeSeeds.length * 3);
      this.treeSeeds.forEach((seed, i) => {
        let pick = seed, entry = palette[0];
        for (const item of palette) { entry = item; pick -= item[1]; if (pick <= 0) break; }
        color.set(entry[0]).offsetHSL(0, 0, (((seed * 7919) % 1) - 0.5) * 0.08);
        out.set([color.r, color.g, color.b], i * 3);
      });
      this.treeColorCache.set(season, out);
    }
    return this.treeColorCache.get(season);
  }

  /** A sky dome (gradient, sun, faint cloud bands) used only while capturing reflections. */
  buildSky() {
    this.skyUniforms = {
      top: { value: new THREE.Color() }, horizon: { value: new THREE.Color() }, ground: { value: new THREE.Color() },
      sunDir: { value: new THREE.Vector3(0, 1, 0) }, sunColor: { value: new THREE.Color() }, sunSize: { value: 1 }
    };
    this.skyDome = new THREE.Mesh(this.track(new THREE.SphereGeometry(2400, 48, 24)), this.track(new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, uniforms: this.skyUniforms,
      vertexShader: "varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: `uniform vec3 top; uniform vec3 horizon; uniform vec3 ground; uniform vec3 sunDir; uniform vec3 sunColor; uniform float sunSize; varying vec3 vDir;
        void main() {
          vec3 dir = normalize(vDir);
          float h = dir.y;
          vec3 sky = h > 0.0 ? mix(horizon, top, pow(h, 0.55)) : mix(horizon, ground, pow(min(1.0, -h * 3.0), 0.5));
          float d = max(dot(dir, sunDir), 0.0);
          sky += sunColor * (pow(d, 900.0) * 6.0 + pow(d, 24.0) * 0.35) * sunSize;
          float cloud = smoothstep(0.55, 0.92, sin(dir.x * 9.0 + dir.z * 4.0 + sin(dir.z * 13.0)) * 0.5 + 0.5) * smoothstep(0.02, 0.25, h) * (1.0 - smoothstep(0.35, 0.7, h));
          sky = mix(sky, horizon * 1.08 + sunColor * 0.04 * sunSize, cloud * 0.28);
          gl_FragColor = vec4(sky, 1.0);
        }`
    })));
    this.skyDome.visible = false;
    this.skyDome.frustumCulled = false;
    this.scene.add(this.skyDome);
  }

  /** Render the real campus and sky into the reflection map that glass and windows use. */
  captureReflections() {
    if (this.disposed) return;
    const [cx, cz] = this.model.center;
    this.pmrem ||= new THREE.PMREMGenerator(this.renderer);
    const hidden = [this.ring, this.hoverMesh, this.particles, this.rain, this.splashes, ...this.overlays].filter((object) => object?.visible);
    for (const object of hidden) object.visible = false;
    this.skyDome.position.set(cx, 0, cz);
    this.skyDome.visible = true;
    const target = this.pmrem.fromScene(this.scene, 0, 2, 4200, { size: 256, position: new THREE.Vector3(cx, 70, cz) });
    this.skyDome.visible = false;
    for (const object of hidden) object.visible = true;
    this.reflection?.dispose();
    this.reflection = target;
    this.scene.environment = target.texture;
    for (const material of this.reflective || []) {
      if (!material.envMap) material.needsUpdate = true;
      material.envMap = target.texture;
    }
  }

  /** Petals in spring, falling leaves in autumn, light motes on summer days and fireflies on summer nights. */
  buildParticles() {
    const max = Math.max(...Object.values(PARTICLES).map((kind) => kind.count));
    const geometry = this.track(new THREE.BufferGeometry());
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(max * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(max * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.particleSeeds = Float32Array.from({ length: max }, (_, i) => seeded(i * 131 + 7)());
    const [canvas, c] = drawCanvas(64, 64);
    const dot = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    dot.addColorStop(0, "rgba(255,255,255,1)");
    dot.addColorStop(0.45, "rgba(255,255,255,.85)");
    dot.addColorStop(1, "rgba(255,255,255,0)");
    c.fillStyle = dot;
    c.fillRect(0, 0, 64, 64);
    this.particleMaterial = this.track(new THREE.PointsMaterial({
      size: 4, sizeAttenuation: false, map: this.texture(canvas, true), vertexColors: true, transparent: true, depthWrite: false, toneMapped: false
    }));
    this.particles = new THREE.Points(geometry, this.particleMaterial);
    this.particles.frustumCulled = false;
    this.particles.visible = false;
    this.particles.renderOrder = 4;
    this.scene.add(this.particles);
  }

  /**
   * Rain as thousands of 1-px streaks in world space: each fades from its head to its tail like
   * motion blur, slants with the wind and shortens with distance. Splashes flicker where drops land.
   */
  buildRain() {
    const lines = this.track(new THREE.BufferGeometry());
    lines.setAttribute("position", new THREE.BufferAttribute(new Float32Array(RAIN.drops * 6), 3).setUsage(THREE.DynamicDrawUsage));
    lines.setAttribute("color", new THREE.BufferAttribute(new Float32Array(RAIN.drops * 8), 4).setUsage(THREE.DynamicDrawUsage));
    this.rain = new THREE.LineSegments(lines, this.track(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, toneMapped: false })));
    this.rain.frustumCulled = false;
    this.rain.visible = false;
    this.rain.renderOrder = 5;
    this.drops = Array.from({ length: RAIN.drops }, () => ({ x: 0, y: 0, z: 0, speed: 0, length: 0, alpha: 0 }));
    const splashes = this.track(new THREE.BufferGeometry());
    splashes.setAttribute("position", new THREE.BufferAttribute(new Float32Array(RAIN.splashes * 3), 3).setUsage(THREE.DynamicDrawUsage));
    splashes.setAttribute("color", new THREE.BufferAttribute(new Float32Array(RAIN.splashes * 3), 3).setUsage(THREE.DynamicDrawUsage));
    const [canvas, c] = drawCanvas(32, 32);
    c.strokeStyle = "rgba(255,255,255,.9)";
    c.lineWidth = 3;
    c.beginPath();
    c.ellipse(16, 16, 12, 7, 0, 0, Math.PI * 2);
    c.stroke();
    this.splashes = new THREE.Points(splashes, this.track(new THREE.PointsMaterial({
      size: 5, sizeAttenuation: false, map: this.texture(canvas, true), vertexColors: true, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false
    })));
    this.splashes.frustumCulled = false;
    this.splashes.visible = false;
    this.splashLife = new Float32Array(RAIN.splashes);
    this.splashNext = 0;
    this.scene.add(this.rain, this.splashes);
  }

  spawnDrop(drop, anywhere) {
    const [cx, cz] = this.model.center, angle = Math.random() * Math.PI * 2, radius = Math.sqrt(Math.random()) * RAIN.radius;
    drop.x = cx + Math.cos(angle) * radius;
    drop.z = cz + Math.sin(angle) * radius;
    drop.y = anywhere ? Math.random() * RAIN.top : RAIN.top - Math.random() * 18;
    drop.speed = 26 + Math.random() * 12;
    drop.length = 6 + Math.random() * 7;
    drop.alpha = 0.45 + Math.random() * 0.55;
  }

  setRain(on, night) {
    this.rain.visible = this.splashes.visible = on;
    this.flash = 0;
    if (this.currentLook) this.hemi.intensity = this.currentLook.hemiIntensity;
    if (!on) return;
    this.rainTint = night ? [0.62, 0.68, 0.78, 0.28] : [0.86, 0.9, 0.95, 0.42];
    for (const drop of this.drops) this.spawnDrop(drop, true);
    this.splashLife.fill(0);
    this.nextFlash = performance.now() + 4000 + Math.random() * 6000;
  }

  updateRain(dt, now) {
    const positions = this.rain.geometry.attributes.position.array, colors = this.rain.geometry.attributes.color.array;
    const [r, g, b, a] = this.rainTint, wind = RAIN.wind;
    const splashPositions = this.splashes.geometry.attributes.position.array, splashColors = this.splashes.geometry.attributes.color.array;
    this.drops.forEach((drop, i) => {
      drop.y -= drop.speed * dt;
      drop.x += wind * dt;
      if (drop.y < 0.5) {
        if (Math.random() < 0.35) {  // a few splashes are enough to make the ground shimmer
          const k = this.splashNext;
          this.splashNext = (k + 1) % RAIN.splashes;
          splashPositions[k * 3] = drop.x; splashPositions[k * 3 + 1] = 0.7; splashPositions[k * 3 + 2] = drop.z;
          this.splashLife[k] = 1;
        }
        this.spawnDrop(drop, false);
      }
      const reach = drop.length / Math.hypot(wind, drop.speed), p = i * 6, c = i * 8;
      positions[p] = drop.x; positions[p + 1] = drop.y; positions[p + 2] = drop.z;
      positions[p + 3] = drop.x - wind * reach; positions[p + 4] = drop.y + drop.speed * reach; positions[p + 5] = drop.z;
      colors[c] = colors[c + 4] = r; colors[c + 1] = colors[c + 5] = g; colors[c + 2] = colors[c + 6] = b;
      colors[c + 3] = a * drop.alpha; colors[c + 7] = 0;  // bright head, transparent tail
    });
    for (let k = 0; k < RAIN.splashes; k++) {
      const life = this.splashLife[k] = Math.max(0, this.splashLife[k] - dt * 3.2);
      splashColors[k * 3] = 0.7 * life; splashColors[k * 3 + 1] = 0.75 * life; splashColors[k * 3 + 2] = 0.82 * life;
    }
    this.rain.geometry.attributes.position.needsUpdate = this.rain.geometry.attributes.color.needsUpdate = true;
    this.splashes.geometry.attributes.position.needsUpdate = this.splashes.geometry.attributes.color.needsUpdate = true;
    if (this.night && now > this.nextFlash) {  // distant lightning: a double flicker every 8-20 s
      this.flashStart = now;
      this.nextFlash = now + 8000 + Math.random() * 12000;
    }
    const since = now - (this.flashStart || -1e9);
    this.flash = since < 420 ? (since < 90 ? 1 : since < 180 ? 0.2 : since < 260 ? 0.75 : Math.max(0, 1 - (since - 260) / 160) * 0.5) : 0;
  }

  setParticles(season, night, weather) {
    const mode = this.reduced ? null : season === "spring" ? "petals" : season === "autumn" ? "leaves"
      : season === "winter" ? (weather === "snow" ? "snow" : null)
        : weather === "rain" ? null : night ? "fireflies" : "motes";
    this.setRain(!this.reduced && weather === "rain", night);
    this.particleMode = mode;
    this.particles.visible = !!mode;
    if (!mode) return;
    const kind = PARTICLES[mode], [cx, cz] = this.model.center, color = new THREE.Color();
    const position = this.particles.geometry.attributes.position, tint = this.particles.geometry.attributes.color;
    this.particleMaterial.size = kind.size;
    this.particleMaterial.blending = kind.additive ? THREE.AdditiveBlending : THREE.NormalBlending;
    this.particleMaterial.opacity = mode === "snow" ? (night ? 0.75 : 0.95)
      : night && mode !== "fireflies" ? 0.45 : mode === "motes" ? 0.7 : 0.95;
    this.particleMaterial.needsUpdate = true;
    this.particles.geometry.setDrawRange(0, kind.count);
    for (let i = 0; i < kind.count; i++) {
      const angle = Math.random() * Math.PI * 2, radius = Math.sqrt(Math.random()) * 280;
      position.setXYZ(i, cx + Math.cos(angle) * radius, mode === "fireflies" ? 1 + Math.random() * 10 : Math.random() * (mode === "snow" ? 115 : 95), cz + Math.sin(angle) * radius);
      color.set(kind.colors[i % kind.colors.length]);
      tint.setXYZ(i, color.r, color.g, color.b);
    }
    this.particleTint = Float32Array.from(tint.array);
    position.needsUpdate = tint.needsUpdate = true;
  }

  updateParticles(dt, now) {
    const mode = this.particleMode, [cx, cz] = this.model.center;
    const position = this.particles.geometry.attributes.position, tint = this.particles.geometry.attributes.color;
    const p = position.array, seeds = this.particleSeeds, count = PARTICLES[mode].count;
    for (let i = 0; i < count; i++) {
      const seed = seeds[i], k = i * 3;
      let x = p[k], y = p[k + 1], z = p[k + 2];
      if (mode === "snow") {
        y -= (1.1 + seed * 1.3) * dt;
        x += (0.8 + Math.sin(now * 0.0008 + seed * 37) * 1.4) * dt;
        z += Math.cos(now * 0.0007 + seed * 19) * 1.1 * dt;
      } else if (mode === "petals" || mode === "leaves") {
        y -= (mode === "leaves" ? 3.4 + seed * 2.2 : 2 + seed * 1.4) * dt;
        x += (2.4 + Math.sin(now * 0.0007 + seed * 40) * 2.6) * dt;
        z += Math.cos(now * 0.0006 + seed * 23) * 1.6 * dt;
      } else if (mode === "motes") {
        x += (0.6 + Math.sin(now * 0.0003 + seed * 50) * 0.5) * dt;
        y += Math.sin(now * 0.0005 + seed * 31) * 0.4 * dt;
        z += Math.cos(now * 0.0004 + seed * 17) * 0.5 * dt;
      } else {
        x += Math.sin(now * 0.0011 + seed * 53) * 1.4 * dt;
        z += Math.cos(now * 0.0013 + seed * 71) * 1.4 * dt;
        y = clamp(y + Math.sin(now * 0.0017 + seed * 29) * 0.6 * dt, 0.6, 14);
        const glow = Math.pow(Math.max(0, Math.sin(now * 0.0035 + seed * 47)), 3);
        tint.array[k] = this.particleTint[k] * glow;
        tint.array[k + 1] = this.particleTint[k + 1] * glow;
        tint.array[k + 2] = this.particleTint[k + 2] * glow;
      }
      if (y < 0.4 && mode !== "motes" && mode !== "fireflies") {  // landed: fall again from the sky
        const angle = Math.random() * Math.PI * 2, radius = Math.sqrt(Math.random()) * 280;
        x = cx + Math.cos(angle) * radius; z = cz + Math.sin(angle) * radius; y = 70 + Math.random() * 35;
      }
      const dx = x - cx, dz = z - cz;
      if (Math.hypot(dx, dz) > 290) { x = cx - dx * 0.92; z = cz - dz * 0.92; }  // drift back in on the far side
      p[k] = x; p[k + 1] = y; p[k + 2] = z;
    }
    position.needsUpdate = true;
    if (mode === "fireflies") tint.needsUpdate = true;
  }

  buildMarkers() {
    this.ring = new THREE.Mesh(this.track(new THREE.RingGeometry(0.93, 1, 96)), this.track(new THREE.MeshBasicMaterial({
      color: 0xff6a4d, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false
    })));
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.renderOrder = 6;  // drawn over buildings so the selection stays visible from any side
    this.ring.visible = false;
    this.scene.add(this.ring);
    this.overlays = [];
    this.hoverMesh = new THREE.Mesh(undefined, this.hoverOverlay);
    this.hoverMesh.visible = false;
    this.hoverMesh.renderOrder = 3;
    this.scene.add(this.hoverMesh);
  }

  /** Light, sky, foliage and particles for a season and either daylight at `date` or night. */
  setAtmosphere({ season = "winter", night = false, date = new Date(), weather = "clear" } = {}) {
    const changed = season !== this.season || night !== this.night || weather !== this.weather;
    this.season = season;
    this.night = night;
    this.weather = weather;
    const target = this.computeLook(season, night, date, weather);
    if (!this.currentLook || this.reduced) {
      this.applyLook(target);
      this.captureReflections();
    } else if (changed) {
      this.lookTween = { from: this.currentLook, to: target, start: performance.now(), ms: 1100 };
    } else {
      this.applyLook(target);  // the sun creeping on in auto mode
    }
    if (changed || this.particleMode === undefined) this.setParticles(season, night, weather);
    this.requestRender();
  }

  computeLook(season, night, date, weather = "clear") {
    const base = SEASON_LOOK[season] || SEASON_LOOK.summer, light = night ? NIGHT_LOOK : base;
    const sun = sunPosition(date);
    const elevation = night ? 38 * DEG : Math.max(sun.elevation, 10 * DEG);
    const azimuth = night ? 140 * DEG : sun.azimuth;
    const golden = night ? 0 : 1 - smooth(10 * DEG, 32 * DEG, elevation);
    const color = (hex) => new THREE.Color(hex);
    const look = {
      sunDir: new THREE.Vector3(Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), -Math.cos(azimuth) * Math.cos(elevation)),
      sunColor: color(light.sun).lerp(color("#ffb27a"), golden * 0.8), sunIntensity: lerp(light.sunI, light.sunI * 0.78, golden),
      hemiSky: color(light.hemiSky), hemiGround: color(light.hemiGround), hemiIntensity: light.hemiI,
      exposure: light.exposure, envIntensity: night ? 0.4 : 0.75, shadowRadius: light.shadow, glow: night ? 1.25 : 0, roadGlow: night ? 0.32 : 0,
      ground: color(base.ground), areas: Object.fromEntries(Object.entries(SEASON_GROUND[season] || {}).map(([type, hex]) => [type, color(hex)])),
      trees: this.treeColors(season), treeScale: base.trees,
      skyTop: color(light.skyTop), skyHorizon: color(light.skyHorizon).lerp(color("#ffd2a6"), golden * 0.6), skyGround: color(light.skyGround),
      sunSize: night ? 0 : 1, snow: weather === "snow" ? 1 : 0, wet: weather === "rain" ? 1 : 0,
      fogColor: color(night ? "#10151c" : "#9aa6b2"), fogDensity: 0
    };
    if (weather === "snow" || weather === "rain") {  // overcast: soft, grey-white light and a low cloud sky
      const snow = weather === "snow";
      const sky = night ? (snow ? ["#4a5778", "#3a4055", "#0d1424", "#2a3550", "#161b26"] : ["#2c3650", "#15171c", "#04070d", "#151c28", "#0a0c10"])
        : snow ? ["#e7ecf3", "#dfe3ea", "#aab7c7", "#e6ebf0", "#c9ced6"] : ["#b4bfcb", "#6f7674", "#66727f", "#a9b3bd", "#5d625f"];
      Object.assign(look, {
        hemiSky: color(sky[0]), hemiGround: color(sky[1]), skyTop: color(sky[2]), skyHorizon: color(sky[3]), skyGround: color(sky[4]),
        hemiIntensity: night ? (snow ? 1.05 : 0.85) : snow ? 1.4 : 1.25,
        shadowRadius: snow ? 5 : 7, sunSize: night ? 0 : snow ? 0.25 : 0
      });
      look.fogColor = color(night ? (snow ? "#1a2232" : "#0e131a") : snow ? "#dfe5ec" : "#8e9aa6");
      look.fogDensity = snow ? 0.00034 : 0.00046;  // the rain curtain softens everything a kilometre away
      if (!night) {
        look.sunColor.lerp(color(snow ? "#e6ebf5" : "#d5dbe2"), 0.7);
        look.sunIntensity *= snow ? 0.55 : 0.35;
        look.exposure = snow ? 0.96 : 1.04;
        look.envIntensity = snow ? 0.8 : 0.9;
      }
    }
    return look;
  }

  mixLook(a, b, t) {
    const color = (x, y) => x.clone().lerp(y, t), number = (key) => lerp(a[key], b[key], t);
    const trees = new Float32Array(b.trees.length);
    for (let i = 0; i < trees.length; i++) trees[i] = lerp(a.trees[i], b.trees[i], t);
    return {
      sunDir: a.sunDir.clone().lerp(b.sunDir, t).normalize(), sunColor: color(a.sunColor, b.sunColor), sunIntensity: number("sunIntensity"),
      hemiSky: color(a.hemiSky, b.hemiSky), hemiGround: color(a.hemiGround, b.hemiGround), hemiIntensity: number("hemiIntensity"),
      exposure: number("exposure"), envIntensity: number("envIntensity"), shadowRadius: number("shadowRadius"), glow: number("glow"), roadGlow: number("roadGlow"),
      ground: color(a.ground, b.ground), areas: Object.fromEntries(Object.keys(b.areas).map((type) => [type, color(a.areas[type] || b.areas[type], b.areas[type])])),
      trees, treeScale: number("treeScale"),
      skyTop: color(a.skyTop, b.skyTop), skyHorizon: color(a.skyHorizon, b.skyHorizon), skyGround: color(a.skyGround, b.skyGround), sunSize: number("sunSize"),
      snow: number("snow"), wet: number("wet"), fogColor: color(a.fogColor, b.fogColor), fogDensity: number("fogDensity")
    };
  }

  applyLook(look) {
    this.currentLook = look;
    const [cx, cz] = this.model.center;
    this.sun.position.set(cx, 0, cz).addScaledVector(look.sunDir, 900);
    this.sun.color.copy(look.sunColor);
    this.sun.intensity = look.sunIntensity;
    this.sun.shadow.radius = look.shadowRadius;
    this.hemi.color.copy(look.hemiSky);
    this.hemi.groundColor.copy(look.hemiGround);
    this.hemi.intensity = look.hemiIntensity;
    this.renderer.toneMappingExposure = look.exposure;
    this.scene.environmentIntensity = look.envIntensity;
    for (const material of this.reflective || []) material.envMapIntensity = look.envIntensity * material.userData.reflect;
    this.roadMaterial.emissiveIntensity = look.roadGlow;
    for (const facade of Object.values(this.facades)) facade.material.emissiveIntensity = look.glow * (facade === this.facades.city ? 0.75 : 1);
    // Rain darkens and glosses everything that faces the sky; snow settles in the shader.
    this.snow.value = look.snow;
    this.scene.fog.color.copy(look.fogColor);
    this.scene.fog.density = look.fogDensity;
    this.groundMaterial.color.copy(look.ground).multiplyScalar(1 - 0.22 * look.wet);
    this.groundMaterial.roughness = lerp(1, 0.4, look.wet);
    this.roadMaterial.color.setScalar(1 - 0.3 * look.wet);
    this.roadMaterial.roughness = lerp(0.92, 0.28, look.wet);
    this.roofs.campus.roughness = lerp(0.96, 0.55, look.wet);
    for (const [type, color] of Object.entries(look.areas)) this.areaMaterials[type]?.color.copy(color).multiplyScalar(1 - 0.15 * look.wet);
    this.canopies.instanceColor.array.set(look.trees);
    this.canopies.instanceColor.needsUpdate = true;
    if (Math.abs(look.treeScale - this.treeScale) > 1e-3) this.layoutCanopies(look.treeScale);
    this.skyUniforms.top.value.copy(look.skyTop);
    this.skyUniforms.horizon.value.copy(look.skyHorizon);
    this.skyUniforms.ground.value.copy(look.skyGround);
    this.skyUniforms.sunDir.value.copy(look.sunDir);
    this.skyUniforms.sunColor.value.copy(look.sunColor);
    this.skyUniforms.sunSize.value = look.sunSize;
    this.renderer.shadowMap.needsUpdate = true;
  }

  setLayout(layout) {
    Object.assign(this.layout, layout);
    this.applyCamera();
    this.requestRender();
  }

  setInteraction({ zoom = this.zoom, autoRotate = this.autoRotate, reduced = this.reduced } = {}) {
    this.zoom = zoom;
    this.autoRotate = autoRotate;
    this.reduced = reduced;
    this.requestRender();
  }

  resize(width, height, pixelRatio) {
    if (!width || !height) return;
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height, false);
    this.size = { width, height };
    this.applyCamera();
    this.render();
  }

  /** Distance that fits a sphere of `radius` into the usable part of the frame. */
  fitDistance(radius) {
    const half = Math.tan((this.camera.fov / 2) * DEG);
    const aspect = this.size ? this.size.width / this.size.height : 2;
    return clamp(Math.max(radius / (half * this.layout.fillV), radius / (half * aspect * this.layout.fillH)), this.limits.min, this.limits.max);
  }

  /** Fly to a footprint frame {x, z, radius, height} (or the whole campus when null). */
  focus(frame, { instant = false, pitch, yaw } = {}) {
    const overview = !frame;
    const area = frame || { x: 0, z: -62, radius: 300, height: 60 };
    // Single buildings get extra room (layout.focus) so tall towers keep their tops in a short banner.
    const sphere = overview ? Math.hypot(area.radius, area.height * 0.5) : (Math.hypot(area.radius, area.height * 0.6) + 28) * this.layout.focus;
    const to = {
      target: new THREE.Vector3(area.x, overview ? 16 : area.height * 0.45, area.z),
      yaw: yaw === undefined ? this.view.yaw : yaw * DEG,
      pitch: (pitch ?? (overview ? 36 : area.radius > 90 ? 32 : 24)) * DEG,
      dist: this.fitDistance(sphere)
    };
    this.overviewMode = overview;
    const from = { target: this.view.target.clone(), yaw: this.view.yaw, pitch: this.view.pitch, dist: this.view.dist };
    if (instant || this.reduced) {
      Object.assign(this.view, to);
      this.tween = null;
    } else {
      this.tween = { from, to, start: performance.now(), ms: 1500, hop: Math.min(420, from.target.distanceTo(to.target) * 0.45) };
    }
    this.velocity = 0;
    this.idleSince = performance.now();
    this.requestRender();
  }

  /** Highlight buildings and ring them on the ground. */
  select(ids, frame) {
    for (const mesh of this.overlays) this.scene.remove(mesh);
    // Groups get a warm tint so their members read together; a single building keeps its true
    // colours (the ring and its label mark it).
    this.overlays = (ids?.length > 1 ? ids : []).map((id) => this.buildings.get(id)).filter(Boolean).map(({ mesh }) => {
      const overlay = new THREE.Mesh(mesh.geometry, this.overlay);
      overlay.renderOrder = 2;
      this.scene.add(overlay);
      return overlay;
    });
    this.selected = ids || [];
    if (frame && this.overlays.length) {
      const radius = Math.max(26, frame.radius * 1.1);
      this.ring.scale.set(radius, radius, 1);
      this.ring.position.set(frame.x, 0.9, frame.z);
      this.ring.visible = true;
    } else {
      this.ring.visible = false;
    }
    this.requestRender();
  }

  setHover(id) {
    if (id === this.hovered) return;
    this.hovered = id;
    const target = id && this.buildings.get(id);
    this.hoverMesh.visible = !!target && !this.selected.includes(id);
    if (target) this.hoverMesh.geometry = target.mesh.geometry;
    this.requestRender();
  }

  /** Building id under a canvas point (CSS pixels), or null. */
  pick(x, y) {
    if (!this.size) return null;
    const pointer = new THREE.Vector2((x / this.size.width) * 2 - 1, -(y / this.size.height) * 2 + 1);
    this.raycaster.setFromCamera(pointer, this.camera);
    const hit = this.raycaster.intersectObjects(this.pickables, false)[0];
    return hit?.object.userData.buildingId || null;
  }

  /** Screen position (CSS pixels) of a world point, with a flag for points behind the camera. */
  project(x, y, z) {
    const point = new THREE.Vector3(x, y, z).project(this.camera);
    return { x: (point.x + 1) / 2 * (this.size?.width || 0), y: (1 - point.y) / 2 * (this.size?.height || 0), visible: point.z < 1 && point.z > -1 };
  }

  anchor(id) {
    const building = this.index.get(id);
    if (!building) return null;
    return { x: (building.minX + building.maxX) / 2, y: building.height + 4, z: (building.minZ + building.maxZ) / 2 };
  }

  applyCamera() {
    const { target, yaw, pitch, dist } = this.view;
    const camera = this.camera;
    camera.position.set(
      target.x + dist * Math.cos(pitch) * Math.sin(yaw),
      target.y + dist * Math.sin(pitch),
      target.z + dist * Math.cos(pitch) * Math.cos(yaw)
    );
    camera.lookAt(target);
    if (this.size) {
      const { width, height } = this.size;
      camera.aspect = width / height;
      camera.setViewOffset(width, height, -(this.layout.cx - 0.5) * width, -(this.layout.cy - 0.5) * height, width, height);
      camera.near = Math.max(4, dist * 0.08);
      camera.far = dist + 2400;
      camera.updateProjectionMatrix();
    }
  }

  step(now) {
    const dt = Math.min(0.05, (now - this.clock) / 1000);
    this.clock = now;
    let moving = false, busy = !!(this.tween || this.drag || this.pinch);
    if (this.tween) {
      const { from, to, start, ms, hop } = this.tween;
      const t = clamp((now - start) / ms, 0, 1), k = easeInOut(t);
      this.view.target.lerpVectors(from.target, to.target, k);
      this.view.yaw = from.yaw + wrapAngle(to.yaw - from.yaw) * k;
      this.view.pitch = lerp(from.pitch, to.pitch, k);
      this.view.dist = lerp(from.dist, to.dist, k) + hop * Math.sin(Math.PI * k);
      if (t >= 1) this.tween = null;
      moving = true;
    } else if (!this.drag) {
      if (Math.abs(this.velocity) > 1e-5) {
        this.view.yaw += this.velocity;
        this.velocity *= Math.pow(0.9, dt * 60);
        moving = busy = true;
      }
      if (this.autoRotate && !this.reduced && now - this.idleSince > 3500) {
        this.view.yaw += dt * (this.overviewMode === false ? 0.07 : 0.045);
        moving = true;
      }
    }
    if (this.lookTween) {  // seasons and day/night blend instead of jumping
      const { from, to, start, ms } = this.lookTween, t = clamp((now - start) / ms, 0, 1);
      this.applyLook(this.mixLook(from, to, easeInOut(t)));
      if (t >= 1) {
        this.lookTween = null;
        this.captureReflections();
      }
      moving = busy = true;
    }
    if (this.particles?.visible) this.updateParticles(dt, now);
    if (this.rain?.visible) {
      this.updateRain(dt, now);
      if (this.currentLook) this.hemi.intensity = this.currentLook.hemiIntensity + (this.flash || 0) * 2.6;
    }
    const pulsing = !this.reduced && (this.overlays.length > 0 || this.ring.visible || !!this.particles?.visible || !!this.rain?.visible);
    if (pulsing) {
      const wave = 0.5 + 0.5 * Math.sin(now / 420);
      this.overlay.opacity = 0.16 + 0.16 * wave;
      this.ring.material.opacity = 0.45 + 0.4 * wave;
    }
    return { moving: moving || busy, busy, pulsing };
  }

  frame(now) {
    this.raf = 0;
    if (!this.active || this.disposed) return;
    const { moving, busy, pulsing } = this.step(now);
    // Interaction runs at full rate; idle drift and pulsing settle for ~30 fps.
    if (busy || this.dirty || now - (this.lastRender || 0) > 32) this.render();
    if (moving || pulsing) this.raf = requestAnimationFrame(this.frame);
  }

  render() {
    this.dirty = false;
    this.lastRender = performance.now();
    this.applyCamera();
    this.renderer.render(this.scene, this.camera);
    this.hooks.onFrame?.(this);
  }

  requestRender() {
    this.dirty = true;
    if (!this.raf && this.active && !this.disposed) this.raf = requestAnimationFrame(this.frame);
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    if (active) {
      this.clock = performance.now();
      this.requestRender();
    } else if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  listen() {
    const canvas = this.canvas;
    const local = (event) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    this.handlers = {
      pointerdown: (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        const point = local(event);
        this.pointers.set(event.pointerId, point);
        if (this.pointers.size === 1) this.drag = { ...point, start: point, yaw: this.view.yaw, pitch: this.view.pitch, moved: false, last: point, time: performance.now() };
        else if (this.pointers.size === 2 && this.zoom) {
          const [a, b] = [...this.pointers.values()];
          this.pinch = { span: Math.hypot(a.x - b.x, a.y - b.y), dist: this.view.dist };
        }
        canvas.setPointerCapture?.(event.pointerId);
        this.tween = null;
        this.velocity = 0;
        this.idleSince = performance.now();
      },
      pointermove: (event) => {
        const point = local(event);
        if (!this.pointers.has(event.pointerId)) {
          if (event.pointerType === "mouse") this.queueHover(point);
          return;
        }
        this.pointers.set(event.pointerId, point);
        if (this.pinch && this.pointers.size === 2) {
          const [a, b] = [...this.pointers.values()];
          this.view.dist = clamp(this.pinch.dist * this.pinch.span / Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)), this.limits.min, this.limits.max);
          this.requestRender();
          return;
        }
        const drag = this.drag;
        if (!drag) return;
        const dx = point.x - drag.start.x, dy = point.y - drag.start.y;
        if (!drag.moved && Math.hypot(dx, dy) > 5) drag.moved = true;
        if (!drag.moved) return;
        const now = performance.now();
        this.view.yaw = drag.yaw - dx * 0.0058;
        this.view.pitch = clamp(drag.pitch + dy * 0.004, 14 * DEG, 74 * DEG);
        this.velocity = -(point.x - drag.last.x) * 0.0058 * Math.min(1, 16 / Math.max(1, now - drag.time));
        drag.last = point;
        drag.time = now;
        this.idleSince = now;
        this.hooks.onHover?.(null);
        this.requestRender();
      },
      pointerup: (event) => {
        const drag = this.drag;
        this.pointers.delete(event.pointerId);
        if (this.pointers.size < 2) this.pinch = null;
        if (this.pointers.size) return;
        this.drag = null;
        this.idleSince = performance.now();
        if (drag && !drag.moved && event.type === "pointerup") {
          const point = local(event);
          this.hooks.onPick?.(this.pick(point.x, point.y));
          this.velocity = 0;
        }
        this.requestRender();
      },
      pointerleave: () => {
        if (!this.drag) {
          this.setHover(null);
          this.hooks.onHover?.(null);
        }
      },
      wheel: (event) => {
        if (!this.zoom) return;
        event.preventDefault();
        this.tween = null;
        this.view.dist = clamp(this.view.dist * Math.exp(event.deltaY * 0.0011), this.limits.min, this.limits.max);
        this.idleSince = performance.now();
        this.requestRender();
      }
    };
    this.handlers.pointercancel = this.handlers.pointerup;
    for (const [type, handler] of Object.entries(this.handlers)) canvas.addEventListener(type, handler, type === "wheel" ? { passive: false } : undefined);
  }

  queueHover(point) {
    this.hoverPoint = point;
    if (this.hoverQueued) return;
    this.hoverQueued = true;
    requestAnimationFrame(() => {
      this.hoverQueued = false;
      if (this.disposed || this.drag) return;
      const id = this.pick(this.hoverPoint.x, this.hoverPoint.y);
      this.setHover(id);
      this.hooks.onHover?.(id, this.hoverPoint);
    });
  }

  dispose() {
    this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    for (const [type, handler] of Object.entries(this.handlers || {})) this.canvas.removeEventListener(type, handler);
    for (const item of this.disposables) item.dispose?.();
    this.reflection?.dispose();
    this.pmrem?.dispose();
    this.canopies?.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}

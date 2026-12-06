// Campus facts shared by the 3D hero and its tests: tour stops, room codes and the next class.
import { dayKey, hkParts } from "../utils.js";

export const CAMPUS_URL = "./assets/polyu-campus.json";

const range = (letters) => [...letters].map((letter) => "core-" + letter);

// "一块一块" tour: each stop frames one landmark or teaching cluster from an unobstructed side
// (view = [yaw, pitch] in degrees; yaw 0 looks north from the south, 90 looks west from the east).
export const STOPS = [
  { id: "overview", zh: "理大全景", en: "Campus overview", tag: "PolyU", ids: [],
    note: ["红磡校园 · 拖动旋转，点击任意建筑查看", "Hung Hom campus · drag to orbit, tap any building"] },
  { id: "V", zh: "赛马会创新楼", en: "Jockey Club Innovation Tower", ids: ["V"], view: [-42, 24],
    note: ["扎哈·哈迪德设计，设计学院所在地", "Designed by Zaha Hadid, home of the School of Design"] },
  { id: "M", zh: "李嘉诚楼", en: "Li Ka Shing Tower", ids: ["M"], view: [-38, 22],
    note: ["校园中央的红砖高塔", "The red-brick tower at the heart of campus"] },
  { id: "L", zh: "包玉刚图书馆", en: "Pao Yue-kong Library", ids: ["L"], view: [12, 38],
    note: ["理大主图书馆", "The university's main library"] },
  { id: "west", zh: "A–J 教学楼群", en: "Cores A–J", tag: "A–J", view: [-28, 36],
    ids: [...range("ABCDEFGHJ"), "A", "AG", "BC", "CD", "CF", "DE", "EF", "FG", "FJ", "GH", "HJ", "gh-podium-annexe"],
    note: ["红砖核心筒连着翼楼，课室编号就是楼名，如 BC201", "Red-brick cores joined by wings; room codes name the block, e.g. BC201"] },
  { id: "east", zh: "P–U 教学楼群", en: "Cores P–U", tag: "P–U", view: [72, 36],
    ids: [...range("PQRSTU"), "P", "PQ", "QR", "QT", "R", "S", "ST", "TU", "U", "cheung-on-tak-lecture-theatre"],
    note: ["核心筒 P–U 与翼楼 PQ、QR、QT、ST、TU，如 PQ703", "Cores P–U with the PQ, QR, QT, ST and TU wings, e.g. PQ703"] },
  { id: "north-east", zh: "李兆基楼与工业中心", en: "Lee Shau Kee Building & Industrial Centre", tag: "Y · W", ids: ["Y", "W"], view: [128, 30],
    note: ["校园东北角的 Y 座和 W 座", "Blocks Y and W in the north-east corner"] },
  { id: "Z", zh: "Z 座", en: "Block Z", ids: ["Z"], view: [196, 28],
    note: ["运动场北面的校园北区", "The northern site beyond the sports ground"] },
  { id: "amenities", zh: "邵逸夫楼与体育馆", en: "Shaw Amenities & Sports Complex", tag: "VA · VS", ids: ["VA", "VS", "fong-shu-chuen-hall"], view: [-76, 34],
    note: ["学生设施与室内体育馆", "Student amenities and indoor sports halls"] },
  { id: "auditorium", zh: "赛马会综艺馆", en: "Jockey Club Auditorium", tag: "JCA", view: [104, 34],
    ids: ["jockey-club-auditorium", "wong-man-and-tang-kit-wah-global-student-hub", "house-of-innovation", "N", "X"],
    note: ["典礼与演出场地，旁边是环球学生荟", "Ceremonies and performances, beside the Global Student Hub"] }
];

const WINGS = ["AG", "BC", "CD", "CF", "DE", "EF", "FG", "FJ", "GH", "HJ", "PQ", "QR", "QT", "ST", "TU", "VA", "VS"];
const ROOM = new RegExp(`(?:^|[^A-Z0-9])(${WINGS.join("|")}|[A-HJL-NP-Z])[\\s-]?(\\d{3,4}[A-Z]?)(?![0-9])`);

/** PolyU room codes start with their block: "Y302" is Block Y, "PQ703" the PQ wing. */
export function parseRoom(text) {
  const match = ROOM.exec(String(text || "").toUpperCase());
  return match ? { block: match[1], code: match[1] + match[2] } : null;
}

/** Group the model's volumes into selectable buildings keyed by id. */
export function indexBuildings(model) {
  const index = new Map();
  for (const volume of model?.buildings || []) {
    let building = index.get(volume.id);
    if (!building) {
      building = { id: volume.id, zh: volume.zh || "", en: volume.en || "", ref: volume.ref || "", kind: volume.kind,
        levels: 0, estimated: false, height: 0, minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, volumes: [] };
      index.set(volume.id, building);
    }
    building.volumes.push(volume);
    building.levels = Math.max(building.levels, volume.lv || 0);
    building.estimated ||= !!volume.est;
    building.height = Math.max(building.height, volume.h);
    for (let i = 0; i < volume.r[0].length; i += 2) {
      building.minX = Math.min(building.minX, volume.r[0][i]);
      building.maxX = Math.max(building.maxX, volume.r[0][i]);
      building.minZ = Math.min(building.minZ, volume.r[0][i + 1]);
      building.maxZ = Math.max(building.maxZ, volume.r[0][i + 1]);
    }
  }
  return index;
}

/** Buildings a room-code prefix can refer to ("P" is both Block P and Core P). */
export function blockIds(block, index) {
  return [block, block.length === 1 ? "core-" + block : ""].filter((id) => id && index.has(id));
}

/** Footprint centre, radius and height that frame a set of buildings. */
export function frame(ids, index) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, height = 0;
  for (const id of ids) {
    const b = index.get(id);
    if (!b) continue;
    minX = Math.min(minX, b.minX); maxX = Math.max(maxX, b.maxX);
    minZ = Math.min(minZ, b.minZ); maxZ = Math.max(maxZ, b.maxZ);
    height = Math.max(height, b.height);
  }
  if (!Number.isFinite(minX)) return null;
  return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2, radius: Math.hypot(maxX - minX, maxZ - minZ) / 2, height };
}

export function buildingName(building, english) {
  return (english ? building?.en : building?.zh) || building?.en || "";
}

/** "PQ 座 · 9 层" / "Block PQ · 9 floors"; cores read "Core P". */
export function buildingTag(building, english) {
  if (!building) return "";
  const core = building.id.startsWith("core-");
  const ref = building.ref ? (core ? (english ? "Core " : "") + building.ref + (english ? "" : " 核心筒")
    : english ? "Block " + building.ref : building.ref + " 座") : "";
  const floors = building.levels && !building.estimated ? (english ? building.levels + " floors" : building.levels + " 层") : "";
  return [ref, floors].filter(Boolean).join(" · ");
}

/** The first upcoming calendar or personal-schedule entry (next 7 days) with a campus room. */
export function nextCampusClass(events, index, now = new Date()) {
  const today = dayKey(now);
  const clock = String(hkParts(now).h).padStart(2, "0") + ":" + String(new Date(now).getUTCMinutes()).padStart(2, "0");
  const limit = dayKey(new Date(now.getTime() + 7 * 86400_000));
  const upcoming = (events || [])
    .filter((event) => event?.date && !event.done && event.date >= today && event.date <= limit)
    .filter((event) => event.date > today || !/^\d\d:\d\d$/.test(event.end || event.time || "") || (event.end || event.time) > clock)
    .sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")));
  for (const event of upcoming) {
    const room = parseRoom(event.place) || parseRoom(event.note) || parseRoom(event.title);
    const ids = room ? blockIds(room.block, index) : [];
    if (ids.length) return { event, room, ids };
  }
  return null;
}

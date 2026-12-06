import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// The private server runs one Node process. Keep each file's read-modify-write in order.
const writers = new Map();

export function serializeWrite(file, action) {
  const previous = writers.get(file) || Promise.resolve();
  const current = previous.catch(() => {}).then(action);
  writers.set(file, current);
  return current.finally(() => {
    if (writers.get(file) === current) writers.delete(file);
  });
}

export async function writePrivateJson(file, data) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

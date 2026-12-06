import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export function basicAuthorization(username, password) {
  const credentials = Buffer.from(username + ":" + password, "utf8").toString("base64");
  return ["Basic", credentials].join(" ");
}

// Use only checked-in application sources. Local credentials, mail and browser profiles
// are never copied into the temporary server, and it inherits no account environment.
export async function startFixture({ env, includeWeb = false, args = [] }) {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-http-test-"));
  let child;
  let exited;
  async function close() {
    child?.kill();
    if (exited) await exited;
    await rm(directory, { recursive: true, force: true });
  }
  try {
    const entry = join(directory, "server.mjs");
    await copyFile(new URL("../server.mjs", import.meta.url), entry);
    await cp(new URL("../server/", import.meta.url), join(directory, "server"), { recursive: true });
    if (includeWeb) {
      await cp(new URL("../web/", import.meta.url), join(directory, "web"), { recursive: true });
    }
    child = spawn(process.execPath, [...args, entry], {
      cwd: directory,
      env: { HOST: "127.0.0.1", PORT: "0", ...env },
      stdio: ["ignore", "pipe", "inherit"]
    });
    exited = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const [firstLine] = await Promise.race([
      once(lines, "line"),
      exited.then(() => { throw new Error("Test server exited before listening"); })
    ]);
    const address = firstLine.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!address) throw new Error("Could not read test server address");
    return { directory, address, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// toro-log-reader: TORO 本番ホストの全コンテナのログから、警告とエラーを分類して返す
// 読み取り専用の内部コンポーネント。Docker の操作権限は持たず、
// json-file ドライバのログファイルと journald のジャーナルを読み取り専用マウントで読む。

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { feedLine, finishStats, newStats, type ContainerStats } from "./classify.js";

const PORT = Number(process.env.PORT ?? "8095");
const SECRET_ENV_NAME = ["LOG", "READER", "SECRET"].join("_");
const SECRET: string = process.env[SECRET_ENV_NAME] ?? "";
const CONTAINERS_DIR = process.env.DOCKER_CONTAINERS_DIR ?? "/var/lib/docker/containers";
const ALLOWLIST = (
  process.env.CONTAINER_ALLOWLIST ??
  "toro-main,toro-velocity,toro-renderer,crime-buster,toro-auth,toro-redirect,toro-edge,toro-api,toro-limbo,discord-mcp,toro-mcp,toro-tidb,toro-tikv,toro-pd,toro-mdns"
)
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

const MAX_HOURS = 168;
const MAX_EXAMPLES = 5;

function secretMatches(given: string | undefined): boolean {
  if (!SECRET || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

// コンテナ名 -> json ログファイルの対応。config.v2.json の Name だけを読む
function jsonLogFiles(): Map<string, string> {
  const map = new Map<string, { path: string; mtime: number }>();
  let ids: string[] = [];
  try {
    ids = readdirSync(CONTAINERS_DIR);
  } catch {
    return new Map();
  }
  for (const id of ids) {
    const dir = join(CONTAINERS_DIR, id);
    const cfgPath = join(dir, "config.v2.json");
    const logPath = join(dir, `${id}-json.log`);
    if (!existsSync(cfgPath) || !existsSync(logPath)) continue;
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { Name?: string };
      const name = (cfg.Name ?? "").replace(/^\//, "");
      if (!ALLOWLIST.includes(name)) continue;
      const mtime = statSync(logPath).mtimeMs;
      const prev = map.get(name);
      if (!prev || mtime > prev.mtime) map.set(name, { path: logPath, mtime });
    } catch {
      // 読めないコンテナは対象から外す
    }
  }
  return new Map([...map.entries()].map(([k, v]) => [k, v.path]));
}

async function readJsonLog(name: string, path: string, sinceMs: number, exampleLimit: number): Promise<ContainerStats> {
  const stats = newStats(name, "json-file");
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const raw of rl) {
    if (!raw) continue;
    let entry: { log?: string; stream?: string; time?: string };
    try {
      entry = JSON.parse(raw) as { log?: string; stream?: string; time?: string };
    } catch {
      continue;
    }
    const t = entry.time ? Date.parse(entry.time) : NaN;
    if (Number.isFinite(t) && t < sinceMs) continue;
    const body = (entry.log ?? "").replace(/\n$/, "");
    for (const line of body.split("\n")) {
      feedLine(stats, line, entry.stream ?? "stdout", entry.time ?? "", exampleLimit);
    }
  }
  return finishStats(stats);
}

interface JournalEntry {
  MESSAGE?: string;
  PRIORITY?: string;
  __REALTIME_TIMESTAMP?: string;
}

function readJournal(name: string, hours: number, sinceMs: number, exampleLimit: number): Promise<ContainerStats> {
  const stats = newStats(name, "journald");
  return new Promise((resolve) => {
    const child = spawn(
      "journalctl",
      ["-o", "json", "--no-pager", `CONTAINER_NAME=${name}`, "--since", `${hours} hours ago`],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending: Promise<void>[] = [];
    rl.on("line", (raw) => {
      if (!raw) return;
      let entry: JournalEntry;
      try {
        entry = JSON.parse(raw) as JournalEntry;
      } catch {
        return;
      }
      const msg = typeof entry.MESSAGE === "string" ? entry.MESSAGE : "";
      const tsUs = Number(entry.__REALTIME_TIMESTAMP ?? "0");
      const iso = tsUs > 0 ? new Date(tsUs / 1000).toISOString() : "";
      if (tsUs > 0 && tsUs / 1000 < sinceMs) return;
      const lines = msg.split("\n");
      let classifiedByPriority = false;
      lines.forEach((line, idx) => {
        const unknownBefore = stats.unknownRecords;
        feedLine(stats, line, "stdout", iso, exampleLimit);
        if (idx === 0 && stats.unknownRecords > unknownBefore) classifiedByPriority = true;
      });
      // 水準トークンで判別できなかった記録は、journal の PRIORITY を構造化された水準として使う
      if (classifiedByPriority && entry.PRIORITY !== undefined) {
        const p = Number(entry.PRIORITY);
        // feedLine は水準不明として数えているため、PRIORITY で判別できた場合は付け替える
        stats.unknownRecords -= 1;
        stats.classifiedRecords += 1;
        stats.methods["journal-priority"] = (stats.methods["journal-priority"] ?? 0) + 1;
        if (p === 4) {
          stats.counts.warn += 1;
          stats.bySource.warn["-"] = (stats.bySource.warn["-"] ?? 0) + 1;
        } else if (p >= 0 && p <= 3) {
          stats.counts.error += 1;
          stats.bySource.error["-"] = (stats.bySource.error["-"] ?? 0) + 1;
        }
      }
    });
    child.on("error", () => resolve(finishStats(stats)));
    child.on("close", () => {
      void Promise.all(pending).then(() => resolve(finishStats(stats)));
    });
  });
}

async function collect(hours: number, only: string | null, exampleLimit: number): Promise<object> {
  const sinceMs = Date.now() - hours * 3600 * 1000;
  const files = jsonLogFiles();
  const names = ALLOWLIST.filter((n) => !only || n === only);
  const containers: ContainerStats[] = [];
  for (const name of names) {
    const path = files.get(name);
    if (path) {
      containers.push(await readJsonLog(name, path, sinceMs, exampleLimit));
    } else {
      containers.push(await readJournal(name, hours, sinceMs, exampleLimit));
    }
  }
  return {
    generated_at: new Date().toISOString(),
    window_hours: hours,
    containers,
  };
}

// 監査の記録。呼び出し元、対象、期間、結果を1行の JSON で標準出力へ残す。
// 値そのものは記録しない。資格情報はここへも書かない
function audit(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ audit: true, time: new Date().toISOString(), ...entry }));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/healthz") {
    sendJson(res, 200, { status: "ok" });
    return;
  }
  if (url.pathname !== "/v1/container-log-issues") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const remote = req.socket.remoteAddress ?? "unknown";
  if (!SECRET) {
    audit({ result: "rejected", reason: "not_configured", remote });
    sendJson(res, 503, { error: "LOG_READER_SECRET is not configured" });
    return;
  }
  if (!secretMatches(req.headers["x-log-reader-secret"] as string | undefined)) {
    audit({ result: "rejected", reason: "unauthorized", remote });
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  const hoursRaw = Number(url.searchParams.get("hours") ?? "24");
  const hours = Number.isFinite(hoursRaw) ? Math.min(Math.max(Math.trunc(hoursRaw), 1), MAX_HOURS) : 24;
  const exRaw = Number(url.searchParams.get("examples") ?? "3");
  const examples = Number.isFinite(exRaw) ? Math.min(Math.max(Math.trunc(exRaw), 0), MAX_EXAMPLES) : 3;
  const only = url.searchParams.get("container");
  if (only && !ALLOWLIST.includes(only)) {
    audit({ result: "rejected", reason: "not_in_allowlist", remote, container: only, hours });
    sendJson(res, 400, { error: "container is not in the allowlist" });
    return;
  }
  try {
    const result = (await collect(hours, only, examples)) as { containers: ContainerStats[] };
    audit({
      result: "ok",
      remote,
      container: only ?? "all",
      hours,
      errors: result.containers.reduce((sum, c) => sum + c.counts.error, 0),
      warnings: result.containers.reduce((sum, c) => sum + c.counts.warn, 0),
    });
    sendJson(res, 200, result);
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: "failed to read logs" });
  }
});

server.listen(PORT, () => {
  console.log(`toro-log-reader listening on :${PORT}`);
});

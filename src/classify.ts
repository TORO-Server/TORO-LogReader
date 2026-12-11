// ログ行の水準判別。行へのキーワード一致ではなく、形式ごとの水準トークンを解析する。
// 判別できない行は無理に分類へ入れず、水準不明として数える。

export type Level = "warn" | "error";

export interface ClassifiedStart {
  kind: "record";
  level: Level | "info" | "other";
  source: string | null;
  method: string;
  lowConfidence: boolean;
  text: string;
}

export type LineResult =
  | ClassifiedStart
  | { kind: "continuation" }
  | { kind: "unknown"; text: string };

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(line: string): string {
  return line.replace(ANSI, "");
}

function normLevel(raw: string): Level | "info" | "other" {
  const v = raw.toUpperCase();
  if (v === "WARN" || v === "WARNING") return "warn";
  if (v === "ERROR" || v === "SEVERE" || v === "FATAL" || v === "ERR") return "error";
  if (v === "INFO" || v === "INFORMATION") return "info";
  return "other";
}

// Paper / Velocity: [HH:MM:SS LEVEL] の後に任意で [発生元] と区切りの :
const PAPER = /^\[(\d{2}:\d{2}:\d{2}) (INFO|WARN|WARNING|ERROR|SEVERE|FATAL)\]\s*:?\s*(?:\[([^\]]{1,80})\]\s*:?\s*)?(.*)$/;

// TiDB / TiKV / PD: [日時] [LEVEL] [file.go:123] ["..."]
const TIDB = /^\[[^\]]+\]\s+\[(INFO|WARN|WARNING|ERROR|FATAL)\]\s+\[([^\]:]+)(?::\d+)?\]\s*(.*)$/;

// Java のロガー形式: [スレッド名] LEVEL ロガー名 - 本文 (discord-mcp 等)
const JAVA_LOGGER = /^\[[^\]]+\]\s+(INFO|WARN|WARNING|ERROR|SEVERE|FATAL)\s+(\S+)\s+-\s+(.*)$/;

// Rust tracing 形式: ISO 日時に続く水準トークン (toro-limbo 等)。ANSI は除去済み前提
const TRACING = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/;

// logfmt 形式: level=WARN のキーと値 (crime-buster 等)
const LOGFMT = /(?:^|\s)level=(INFO|WARN|WARNING|ERROR|FATAL)\b/;

// スタックトレース等の継続行
const CONTINUATION = /^(\s|at\s|Caused by|\.\.\.\s|\}|\]|\)|\(|\w+(\.\w+)+\.\w*(Exception|Error)\b)/;

function shortLogger(name: string): string {
  const parts = name.split(".");
  return parts[parts.length - 1] || name;
}

export function classifyLine(rawLine: string, stream: string): LineResult {
  let cleaned = stripAnsi(rawLine).replace(/\s+$/, "");
  // コンソールの再描画 (プロンプトとキャリッジリターンで上書きされる行) は、
  // 最後のキャリッジリターンより後ろが最終表示なので、そこだけを対象にする
  const lastCr = cleaned.lastIndexOf("\r");
  if (lastCr >= 0) cleaned = cleaned.slice(lastCr + 1);
  const line = cleaned.replace(/^>+\s*/, "");
  const text = line.trim();
  if (text.length === 0) return { kind: "continuation" };

  // JSON 形式: level フィールドの値で判別する
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const lv = obj["level"];
      if (typeof lv === "string" || typeof lv === "number") {
        const level =
          typeof lv === "number"
            ? lv >= 50
              ? "error"
              : lv === 40
                ? "warn"
                : lv <= 30
                  ? "info"
                  : "other"
            : normLevel(lv);
        const src =
          (typeof obj["logger"] === "string" && obj["logger"]) ||
          (typeof obj["name"] === "string" && obj["name"]) ||
          (typeof obj["component"] === "string" && obj["component"]) ||
          null;
        return { kind: "record", level, source: src, method: "json-level", lowConfidence: false, text };
      }
    } catch {
      // JSON として読めない行は後段の形式で試す
    }
  }

  let m = PAPER.exec(line);
  if (m) {
    return {
      kind: "record",
      level: normLevel(m[2]),
      source: m[3] ?? null,
      method: "paper-token",
      lowConfidence: false,
      text,
    };
  }

  m = TIDB.exec(line);
  if (m) {
    return {
      kind: "record",
      level: normLevel(m[1]),
      source: m[2],
      method: "tidb-token",
      lowConfidence: false,
      text,
    };
  }

  m = JAVA_LOGGER.exec(line);
  if (m) {
    return {
      kind: "record",
      level: normLevel(m[1]),
      source: shortLogger(m[2]),
      method: "java-logger-token",
      lowConfidence: false,
      text,
    };
  }

  m = TRACING.exec(line);
  if (m) {
    return {
      kind: "record",
      level: normLevel(m[1] === "TRACE" || m[1] === "DEBUG" ? "INFO" : m[1]),
      source: null,
      method: "tracing-token",
      lowConfidence: false,
      text,
    };
  }

  m = LOGFMT.exec(line);
  if (m) {
    return {
      kind: "record",
      level: normLevel(m[1]),
      source: null,
      method: "logfmt-level",
      lowConfidence: false,
      text,
    };
  }

  if (CONTINUATION.test(line)) return { kind: "continuation" };

  // 水準トークンを持たない形式への補助判別。標準エラー出力でエラー語句を含む場合のみ、
  // 確度の低いエラーとして扱い、出力でその旨を明示する
  if (stream === "stderr" && /(exception|fatal|panic)/i.test(line)) {
    return { kind: "record", level: "error", source: null, method: "stderr-keyword", lowConfidence: true, text };
  }

  return { kind: "unknown", text };
}

export interface ContainerStats {
  name: string;
  driver: string;
  totalRecords: number;
  classifiedRecords: number;
  unknownRecords: number;
  coverage: number;
  counts: { warn: number; error: number };
  lowConfidence: { warn: number; error: number };
  bySource: { warn: Record<string, number>; error: Record<string, number> };
  methods: Record<string, number>;
  examples: { level: Level; source: string | null; time: string; text: string }[];
}

export function newStats(name: string, driver: string): ContainerStats {
  return {
    name,
    driver,
    totalRecords: 0,
    classifiedRecords: 0,
    unknownRecords: 0,
    coverage: 0,
    counts: { warn: 0, error: 0 },
    lowConfidence: { warn: 0, error: 0 },
    bySource: { warn: {}, error: {} },
    methods: {},
    examples: [],
  };
}

// 資格情報らしい値を代表例へ出さないためのマスク。ログには平文の資格情報が
// 混ざる場合があるため、キーと値の組、Bearer トークン、JWT、長い 16 進文字列を伏せる
const SENSITIVE_PATTERNS: [RegExp, string][] = [
  [/authorization\s*[:=]\s*bearer\s+\S+/gi, "Authorization=***"],
  [/(password|passwd|pwd|token|secret|api[-_ ]?key|authorization)\s*[:=]\s*\S+/gi, "$1=***"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer ***"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "***"],
  [/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{10,}\b/g, "***"],
  [/\b[A-Fa-f0-9]{40,}\b/g, "***"],
];

export function maskSensitive(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const MAX_EXAMPLE_TEXT = 300;

export function feedLine(
  stats: ContainerStats,
  rawLine: string,
  stream: string,
  time: string,
  exampleLimit: number,
): void {
  const r = classifyLine(rawLine, stream);
  if (r.kind === "continuation") return;
  stats.totalRecords += 1;
  if (r.kind === "unknown") {
    stats.unknownRecords += 1;
    return;
  }
  stats.classifiedRecords += 1;
  stats.methods[r.method] = (stats.methods[r.method] ?? 0) + 1;
  if (r.level === "warn" || r.level === "error") {
    const lv = r.level;
    stats.counts[lv] += 1;
    if (r.lowConfidence) stats.lowConfidence[lv] += 1;
    const src = r.source ?? "-";
    stats.bySource[lv][src] = (stats.bySource[lv][src] ?? 0) + 1;
    if (stats.examples.filter((e) => e.level === lv).length < exampleLimit) {
      stats.examples.push({
        level: lv,
        source: r.source,
        time,
        text: maskSensitive(r.text).slice(0, MAX_EXAMPLE_TEXT),
      });
    }
  }
}

export function finishStats(stats: ContainerStats): ContainerStats {
  stats.coverage =
    stats.totalRecords === 0 ? 1 : Math.round((stats.classifiedRecords / stats.totalRecords) * 1000) / 1000;
  return stats;
}

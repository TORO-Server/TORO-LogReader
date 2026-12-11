import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyLine, feedLine, finishStats, newStats } from "../src/classify.js";

function kind(line: string, stream = "stdout") {
  const r = classifyLine(line, stream);
  return r.kind === "record" ? `${r.level}:${r.source ?? "-"}` : r.kind;
}

test("paper format uses the level token and the bracketed source", () => {
  assert.equal(kind("[15:11:37 ERROR]: [MarumasaCar] Unhandled exception number 2048 occurred"), "error:MarumasaCar");
  assert.equal(kind("[15:36:56 ERROR]: [MyPet] Unhandled exception occurred"), "error:MyPet");
  assert.equal(kind("[05:29:47 ERROR]: [dynmap] Invalid rotate error - line 1642"), "error:dynmap");
  assert.equal(kind("[12:00:00 WARN]: [Multiverse-Core] something"), "warn:Multiverse-Core");
  assert.equal(kind("[12:00:00 INFO]: [spark] tick"), "info:spark");
});

test("paper message text containing ERROR does not count without the token", () => {
  assert.equal(kind("[12:00:00 INFO]: player said ERROR in chat"), "info:-");
});

test("velocity format", () => {
  assert.equal(kind("[21:34:28 INFO] [geyser]: Scoreboard updater"), "info:geyser");
  assert.equal(kind("[21:34:53 WARN]: [server connection] slow"), "warn:server connection");
});

test("stack trace lines are continuations, not records", () => {
  assert.equal(classifyLine("\tat ProtocolLib.jar//com.comphenix.protocol.reflect.StructureModifier.read(StructureModifier.java:302)", "stdout").kind, "continuation");
  assert.equal(classifyLine("Caused by: java.lang.IllegalStateException: x", "stdout").kind, "continuation");
});

test("json level field", () => {
  assert.equal(kind('{"level":"error","logger":"admin.api","msg":"failed"}'), "error:admin.api");
  assert.equal(kind('{"level":"warn","msg":"slow"}'), "warn:-");
  assert.equal(kind('{"level":"info","msg":"ok"}'), "info:-");
});

test("tidb style tokens", () => {
  assert.equal(kind('[2026/12/11 12:36:28.716 +00:00] [ERROR] [split_observer.rs:148] ["failed"]'), "error:split_observer.rs");
  assert.equal(kind('[2026/12/11 12:36:28.716 +00:00] [WARN] [peer.rs:4464] ["skip"]'), "warn:peer.rs");
  assert.equal(kind('[2026/12/11 12:36:09.370 +00:00] [INFO] [advancer.go:668] ["ok"]'), "info:advancer.go");
});

test("java logger style", () => {
  assert.equal(
    kind("[DefaultDispatcher-worker-8] WARN io.example.SomeService - careful"),
    "warn:SomeService",
  );
});

test("logfmt level", () => {
  assert.equal(kind("time=2026-12-11T21:31:21.263+09:00 level=WARN msg=detected"), "warn:-");
});

test("tracing style with ansi codes stripped", () => {
  assert.equal(kind("\x1b[2m2026-11-29T21:00:02.623213Z\x1b[0m \x1b[32m INFO\x1b[0m  joined the game"), "info:-");
});

test("plain lines are unknown, and stats expose coverage", () => {
  const s = newStats("toro-renderer", "json-file");
  feedLine(s, "2026-12-11 12:36:08 map 1: 358 changed chunks", "stdout", "", 3);
  feedLine(s, "[12:00:00 WARN]: [Multiverse-Core] x", "stdout", "", 3);
  feedLine(s, "\tat somewhere", "stdout", "", 3);
  finishStats(s);
  assert.equal(s.totalRecords, 2);
  assert.equal(s.unknownRecords, 1);
  assert.equal(s.counts.warn, 1);
  assert.equal(s.coverage, 0.5);
});

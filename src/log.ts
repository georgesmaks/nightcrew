import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redact, redactValue } from "./security.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  agent?: string;
  taskId?: string;
  runId?: string;
  message: string;
  data?: unknown;
}

type Sink = (entry: LogEntry) => void;
const sinks: Sink[] = [];
let filePath: string | undefined;

/** Sends every log line to a JSONL file as well as stderr. Timestamps are ISO-8601 UTC. */
export function logToFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  filePath = path;
}

export function stopLogToFile(): void {
  filePath = undefined;
}

export function addLogSink(sink: Sink): () => void {
  sinks.push(sink);
  return () => sinks.splice(sinks.indexOf(sink), 1);
}

export function log(level: LogLevel, event: string, message: string, fields: Omit<LogEntry, "ts" | "level" | "event" | "message"> = {}): LogEntry {
  const entry: LogEntry = redactValue({ ts: new Date().toISOString(), level, event, message: redact(message), ...fields });
  if (filePath) appendFileSync(filePath, `${JSON.stringify(entry)}\n`);
  if (level !== "debug" || process.env.NIGHTCREW_DEBUG) {
    const who = entry.agent ? `[${entry.agent}]` : "";
    const task = entry.taskId ? `(${entry.taskId})` : "";
    process.stderr.write(`${entry.ts} ${level.toUpperCase().padEnd(5)} ${event} ${who}${task} ${entry.message}\n`);
  }
  for (const sink of sinks) sink(entry);
  return entry;
}

export const logger = {
  debug: (event: string, message: string, f?: Parameters<typeof log>[3]) => log("debug", event, message, f),
  info: (event: string, message: string, f?: Parameters<typeof log>[3]) => log("info", event, message, f),
  warn: (event: string, message: string, f?: Parameters<typeof log>[3]) => log("warn", event, message, f),
  error: (event: string, message: string, f?: Parameters<typeof log>[3]) => log("error", event, message, f)
};

import fs from "node:fs/promises";
import path from "node:path";

export interface CodexUsageWindow {
  resetsAt: string;
  usedPercent: number;
  windowMinutes: number;
}

export interface CodexUsageSnapshot {
  capturedAt: string;
  limitId: string | null;
  planType: string | null;
  primary: CodexUsageWindow | null;
  secondary: CodexUsageWindow | null;
}

type LiveWindow = { resetsAt: number | null; usedPercent: number; windowDurationMins: number | null };
type LiveLimits = { limitId: string | null; planType: string | null; primary: LiveWindow | null; secondary: LiveWindow | null };

export function liveUsage(limits?: LiveLimits): CodexUsageSnapshot | null {
  const convert = (window: LiveWindow | null) => window && window.resetsAt && window.windowDurationMins
    ? { resetsAt: new Date(window.resetsAt * 1000).toISOString(),
        usedPercent: window.usedPercent, windowMinutes: window.windowDurationMins }
    : null;
  if (!limits) return null;
  const primary = convert(limits.primary);
  const secondary = convert(limits.secondary);
  if (!primary && !secondary) return null;
  return { primary, secondary, capturedAt: new Date().toISOString(), limitId: limits.limitId, planType: limits.planType };
}

interface CachedSnapshot {
  mtimeMs: number;
  snapshot: CodexUsageSnapshot | null;
}

export class CodexUsageReader {
  private cacheByFilePath = new Map<string, CachedSnapshot>();
  private readonly codexHome: string;

  constructor(codexHome: string) {
    this.codexHome = codexHome;
  }

  async getLatestSnapshot(): Promise<CodexUsageSnapshot | null> {
    const files = await this.listRecentSessionFiles();
    let best: CodexUsageSnapshot | null = null;

    for (const filePath of files) {
      const snapshot = await this.readSnapshotFromFile(filePath);
      if (!snapshot) {
        continue;
      }

      if (!best || snapshot.capturedAt > best.capturedAt) {
        best = snapshot;
      }
    }

    return best;
  }

  private async listRecentSessionFiles(limit = 20): Promise<string[]> {
    const sessionsRoot = path.join(this.codexHome, "sessions");
    const files: Array<{ mtimeMs: number; path: string }> = [];

    const walk = async (directoryPath: string): Promise<void> => {
      const entries = await fs.readdir(directoryPath, { withFileTypes: true });
      for (const entry of entries) {
        const absolutePath = path.join(directoryPath, entry.name);
        if (entry.isDirectory()) {
          await walk(absolutePath);
          continue;
        }

        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
          continue;
        }

        const stat = await fs.stat(absolutePath);
        files.push({
          mtimeMs: stat.mtimeMs,
          path: absolutePath
        });
      }
    };

    try {
      await walk(sessionsRoot);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }

      throw error;
    }

    return files
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
      .slice(0, limit)
      .map((entry) => entry.path);
  }

  private async readSnapshotFromFile(filePath: string): Promise<CodexUsageSnapshot | null> {
    const stat = await fs.stat(filePath);
    const cached = this.cacheByFilePath.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.snapshot;
    }

    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    let latest: CodexUsageSnapshot | null = null;

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) {
        continue;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      if (parsed?.type !== "event_msg" || parsed?.payload?.type !== "token_count" || !parsed?.payload?.rate_limits) {
        continue;
      }

      latest = normalizeSnapshot(parsed);
      break;
    }

    this.cacheByFilePath.set(filePath, {
      mtimeMs: stat.mtimeMs,
      snapshot: latest
    });

    return latest;
  }
}

function normalizeSnapshot(parsedLine: any): CodexUsageSnapshot | null {
  const rateLimits = parsedLine?.payload?.rate_limits;
  const capturedAt = parseIsoTimestamp(parsedLine?.timestamp);
  if (!rateLimits || !capturedAt) {
    return null;
  }

  return {
    capturedAt,
    limitId: typeof rateLimits.limit_id === "string" ? rateLimits.limit_id : null,
    planType: typeof rateLimits.plan_type === "string" ? rateLimits.plan_type : null,
    primary: normalizeWindow(rateLimits.primary),
    secondary: normalizeWindow(rateLimits.secondary)
  };
}

function normalizeWindow(value: any): CodexUsageWindow | null {
  if (!value) {
    return null;
  }

  const windowMinutes = Number(value.window_minutes);
  const usedPercent = Number(value.used_percent);
  const resetsAtSeconds = Number(value.resets_at);

  if (!Number.isFinite(windowMinutes) || !Number.isFinite(usedPercent) || !Number.isFinite(resetsAtSeconds)) {
    return null;
  }

  return {
    resetsAt: new Date(resetsAtSeconds * 1000).toISOString(),
    usedPercent,
    windowMinutes
  };
}

function parseIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  return new Date(timestamp).toISOString();
}

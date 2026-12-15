import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isSameOrParentPath, normalizePath } from "./path-utils";
import { AssistantMessage, ProjectInfo, ThreadInfo, ThreadTransportKind } from "./types";

interface SessionIndexEntry {
  id: string;
  thread_name: string;
  updated_at: string;
}

interface CachedSessionMeta {
  cwd: string | null;
  firstUserMessage: string | null;
  lastAssistantMessage: AssistantMessage | null;
  lastUserMessage: string | null;
  mtimeMs: number;
  source: string | null;
  updatedAt: string;
}

export class CodexSessionStore {
  private readonly codexHome: string;
  private parsedSessionCache = new Map<string, CachedSessionMeta>();
  private sessionFilesCache: Map<string, string> | null = null;

  constructor(codexHome: string) {
    this.codexHome = codexHome;
  }

  async getThread(threadId: string): Promise<ThreadInfo | null> {
    const threads = await this.listThreads();
    return threads.find((thread) => thread.id === threadId) ?? null;
  }

  async getThreadsForProject(projectPath: string): Promise<ThreadInfo[]> {
    const threads = await this.listThreads();
    return threads
      .filter((thread) => thread.cwd && isSameOrParentPath(projectPath, thread.cwd))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listProjects(projectsRoot: string, createdPaths: string[] = []): Promise<ProjectInfo[]> {
    const threads = await this.listThreads();
    const projectMap = new Map<string, ProjectInfo>();

    for (const thread of threads) {
      if (!thread.cwd || !isSameOrParentPath(projectsRoot, thread.cwd)) {
        continue;
      }

      const key = normalizePath(thread.cwd);
      const current = projectMap.get(key);
      if (!current) {
        projectMap.set(key, {
          latestThreadUpdatedAt: thread.updatedAt,
          name: path.basename(thread.cwd),
          path: thread.cwd,
          source: "codex",
          threadCount: 1
        });
        continue;
      }

      current.threadCount += 1;
      if (!current.latestThreadUpdatedAt || thread.updatedAt > current.latestThreadUpdatedAt) {
        current.latestThreadUpdatedAt = thread.updatedAt;
      }
    }

    const filesystemProjects = await this.readFilesystemProjects(projectsRoot);
    const directories = await Promise.all(createdPaths.filter(directory => isSameOrParentPath(projectsRoot, directory))
      .map(async directory => (await fs.stat(directory).catch(() => null))?.isDirectory() ? directory : null));
    for (const filesystemProject of [...filesystemProjects, ...directories.filter((directory): directory is string => directory !== null)]) {
      const key = normalizePath(filesystemProject);
      if (projectMap.has(key)) {
        continue;
      }

      projectMap.set(key, {
        latestThreadUpdatedAt: null,
        name: path.basename(filesystemProject),
        path: filesystemProject,
        source: "filesystem",
        threadCount: 0
      });
    }

    return [...projectMap.values()].sort((left, right) => {
      if (left.latestThreadUpdatedAt && right.latestThreadUpdatedAt) {
        return right.latestThreadUpdatedAt.localeCompare(left.latestThreadUpdatedAt);
      }

      if (left.latestThreadUpdatedAt) {
        return -1;
      }

      if (right.latestThreadUpdatedAt) {
        return 1;
      }

      return left.name.localeCompare(right.name, "ru");
    });
  }

  async listThreads(): Promise<ThreadInfo[]> {
    const [indexEntries, sessionFiles] = await Promise.all([this.readSessionIndex(), this.scanSessionFiles()]);
    const entriesById = new Map(indexEntries.map((entry) => [entry.id, entry]));
    const allThreadIds = new Set<string>([...entriesById.keys(), ...sessionFiles.keys()]);
    const threads: ThreadInfo[] = [];

    for (const threadId of allThreadIds) {
      const indexEntry = entriesById.get(threadId);
      const sessionFilePath = sessionFiles.get(threadId) ?? null;
      const sessionMeta = sessionFilePath ? await this.readSessionMeta(sessionFilePath) : null;
      const title = sanitizeThreadTitle(indexEntry?.thread_name) || buildThreadTitle(sessionMeta, threadId);
      const updatedAt = pickLatestIsoTimestamp(indexEntry?.updated_at ?? null, sessionMeta?.updatedAt ?? null);
      const source = sessionMeta?.source ?? null;
      const transportKind = chooseTransportKind(Boolean(indexEntry), source);

      threads.push({
        cwd: sessionMeta?.cwd ?? null,
        firstUserMessage: sessionMeta?.firstUserMessage ?? null,
        id: threadId,
        isIndexed: Boolean(indexEntry),
        lastAssistantMessage: sessionMeta?.lastAssistantMessage ?? null,
        lastUserMessage: sessionMeta?.lastUserMessage ?? null,
        sessionFilePath,
        source,
        title,
        transportKind,
        updatedAt
      });
    }

    return threads.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async refresh(): Promise<void> {
    this.parsedSessionCache.clear();
    this.sessionFilesCache = null;
  }

  private async readFilesystemProjects(projectsRoot: string): Promise<string[]> {
    const entries = await fs.readdir(projectsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !entry.name.startsWith("$"))
      .filter((entry) => entry.name !== "System Volume Information")
      .map((entry) => path.join(projectsRoot, entry.name))
      .sort((left, right) => left.localeCompare(right, "ru"));
  }

  private async readSessionIndex(): Promise<SessionIndexEntry[]> {
    const sessionIndexPath = path.join(this.codexHome, "session_index.jsonl");

    try {
      const content = await fs.readFile(sessionIndexPath, "utf8");
      return content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .flatMap(line => {
          try { return [JSON.parse(line) as SessionIndexEntry]; }
          catch { return []; } // Codex can be appending the last line.
        });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }

      throw error;
    }
  }

  private async readSessionMeta(sessionFilePath: string): Promise<CachedSessionMeta> {
    const stat = await fs.stat(sessionFilePath);
    const cached = this.parsedSessionCache.get(sessionFilePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached;
    }

    const content = await fs.readFile(sessionFilePath, "utf8");
    let cwd: string | null = null;
    let firstUserMessage: string | null = null;
    let lastUserMessage: string | null = null;
    let lastAssistantMessage: AssistantMessage | null = null;
    let source: string | null = null;
    let newestTimestamp = stat.mtime.toISOString();

    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const parsedTimestamp = parseIsoTimestamp(parsed.timestamp);
      if (parsedTimestamp && parsedTimestamp > newestTimestamp) {
        newestTimestamp = parsedTimestamp;
      }

      if (parsed.type === "session_meta") {
        if (parsed.payload?.cwd) {
          cwd = String(parsed.payload.cwd);
        }

        if (parsed.payload?.source) {
          source = String(parsed.payload.source);
        }

        const metaTimestamp = parseIsoTimestamp(parsed.payload?.timestamp);
        if (metaTimestamp && metaTimestamp > newestTimestamp) {
          newestTimestamp = metaTimestamp;
        }
      }

      const userMessage = extractUserMessage(parsed);
      if (userMessage) {
        if (!firstUserMessage) {
          firstUserMessage = userMessage;
        }

        lastUserMessage = userMessage;
      }

      const assistantMessage = extractAssistantMessage(parsed);
      if (assistantMessage) {
        lastAssistantMessage = assistantMessage;
      }
    }

    const result: CachedSessionMeta = {
      cwd,
      firstUserMessage,
      lastAssistantMessage,
      lastUserMessage,
      mtimeMs: stat.mtimeMs,
      source,
      updatedAt: newestTimestamp
    };

    this.parsedSessionCache.set(sessionFilePath, result);
    return result;
  }

  private async scanSessionFiles(): Promise<Map<string, string>> {
    if (this.sessionFilesCache) {
      return this.sessionFilesCache;
    }

    const sessionsRoot = path.join(this.codexHome, "sessions");
    const result = new Map<string, string>();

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

        const match = entry.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        if (match) {
          result.set(match[1], absolutePath);
        }
      }
    };

    try {
      await walk(sessionsRoot);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
    }

    this.sessionFilesCache = result;
    return result;
  }
}

export class SessionFileTailer {
  private currentOffset = 0;
  private readonly filePath: string;
  private interval: NodeJS.Timeout | null = null;
  private leftover = "";
  private readonly onAssistantMessage: (message: AssistantMessage) => void | Promise<void>;
  private readonly pollIntervalMs: number;

  constructor(options: {
    filePath: string;
    onAssistantMessage: (message: AssistantMessage) => void | Promise<void>;
    pollIntervalMs: number;
  }) {
    this.filePath = options.filePath;
    this.onAssistantMessage = options.onAssistantMessage;
    this.pollIntervalMs = options.pollIntervalMs;
  }

  async start(): Promise<void> {
    const stat = await fs.stat(this.filePath);
    this.currentOffset = stat.size;

    let reading = false;
    this.interval = setInterval(() => {
      if (reading) return;
      reading = true;
      void this.tick().catch(error => {
        if (error.code === "ENOENT") this.stop(); // The thread may have moved to the archive.
        else console.error("[telegram] Could not mirror this session update.");
      }).finally(() => { reading = false; });
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private async tick(): Promise<void> {
    const stat = await fs.stat(this.filePath);
    if (stat.size < this.currentOffset) {
      this.currentOffset = 0;
      this.leftover = "";
    }

    if (stat.size === this.currentOffset) {
      return;
    }

    const handle = await fs.open(this.filePath, "r");
    try {
      const readLength = stat.size - this.currentOffset;
      const buffer = Buffer.alloc(readLength);
      await handle.read(buffer, 0, readLength, this.currentOffset);
      this.currentOffset = stat.size;

      const combined = this.leftover + buffer.toString("utf8");
      const lines = combined.split(/\r?\n/);
      this.leftover = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }

        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        const assistantMessage = extractAssistantMessage(parsed);
        if (assistantMessage) {
          await this.onAssistantMessage(assistantMessage);
        }
      }
    } finally {
      await handle.close();
    }
  }
}

function buildThreadTitle(meta: CachedSessionMeta | null, threadId: string): string {
  const message = meta?.firstUserMessage || meta?.lastUserMessage || "";
  const normalized = sanitizeThreadTitle(message);
  if (normalized) {
    return normalized;
  }

  return `Chat ${threadId.slice(0, 8)}`;
}

function chooseTransportKind(isIndexed: boolean, source: string | null): ThreadTransportKind {
  if (source === "exec") {
    return "cli";
  }

  return isIndexed ? "ipc" : "cli";
}

function extractAssistantMessage(parsedLine: any): AssistantMessage | null {
  if (parsedLine?.type !== "response_item") {
    return null;
  }

  if (parsedLine.payload?.type !== "message" || parsedLine.payload?.role !== "assistant") {
    return null;
  }

  const content = Array.isArray(parsedLine.payload.content) ? parsedLine.payload.content : [];
  const text = content
    .filter((entry: any) => entry?.type === "output_text" && typeof entry.text === "string")
    .map((entry: any) => entry.text)
    .join("\n")
    .trim();

  if (!text) {
    return null;
  }

  const phase = parsedLine.payload?.phase === "commentary" ? "commentary"
    : ["final", "final_answer"].includes(parsedLine.payload?.phase) ? "final" : "unknown";

  return {
    fingerprint: crypto.createHash("sha1").update(`${parsedLine.timestamp}|${phase}|${text}`).digest("hex"),
    phase,
    text,
    timestamp: String(parsedLine.timestamp ?? new Date().toISOString())
  };
}

function extractUserMessage(parsedLine: any): string | null {
  if (parsedLine?.type !== "response_item") {
    return null;
  }

  if (parsedLine.payload?.type !== "message" || parsedLine.payload?.role !== "user") {
    return null;
  }

  const content = Array.isArray(parsedLine.payload.content) ? parsedLine.payload.content : [];
  const textParts: string[] = [];

  for (const entry of content) {
    if (entry?.type === "input_text" && typeof entry.text === "string") {
      const value = cleanUserText(entry.text);
      if (value && value !== "<image>") {
        textParts.push(value);
      }
      continue;
    }

    if (entry?.type === "input_image") {
      textParts.push("[image]");
      continue;
    }

    if (entry?.type === "input_file") {
      textParts.push("[file]");
    }
  }

  const joined = textParts.join("\n").trim();
  return joined || null;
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

function pickLatestIsoTimestamp(primary: string | null, secondary: string | null): string {
  const left = parseIsoTimestamp(primary);
  const right = parseIsoTimestamp(secondary);

  if (left && right) {
    return left > right ? left : right;
  }

  return left || right || new Date().toISOString();
}

function sanitizeThreadTitle(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  // Index entries can contain an already-truncated environment block too.
  if (isContextPreamble(value)) return null;
  const normalized = cleanUserText(value).replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77).trim()}...` : normalized;
}

function isContextPreamble(text: string): boolean {
  return /^\s*(?:# AGENTS\.md instructions for\b|<(?:environment_context|permissions instructions|skills_instructions|turn_aborted|external_codex_apps_open_page)\b)/i.test(text);
}

function cleanUserText(text: string): string {
  if (/^\s*# AGENTS\.md instructions for\b/i.test(text)) return "";
  const cleaned = text
    .replace(/<(environment_context|permissions instructions|skills_instructions|turn_aborted|external_codex_apps_open_page)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, "")
    .trim();
  return isContextPreamble(cleaned) ? "" : cleaned;
}

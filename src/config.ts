import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

export type WindowsSandbox = "mxc" | "elevated" | "unelevated";

export interface AppConfig {
  allowedTelegramUserId: number | null;
  allowedTelegramUsername: string | null;
  botToken: string;
  codexCliPath: string;
  codexWindowsSandbox?: WindowsSandbox;
  codexHome: string;
  codexIpcPipe: string;
  dataDir: string;
  maxRecents: number;
  pollIntervalMs: number;
  projectsPageSize: number;
  projectsRoot: string;
  threadsPageSize: number;
  uploadsRelativeDir: string;
  voiceTranscriptionEnabled: boolean;
  voiceTranscriptionFfmpegPath: string;
  voiceTranscriptionLanguage: string;
  voiceTranscriptionModelPath: string;
  voiceTranscriptionTimeoutMs: number;
  voiceTranscriptionUseGpu: boolean;
}

function normalizeCodexPipePath(value: string | undefined): string {
  const fallback = "\\\\.\\pipe\\codex-ipc";
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const trimmed = value.trim();

  // Support .env values copied in an escaped form like "\\\\.\\pipe\\codex-ipc".
  if (trimmed.startsWith("\\\\\\\\") || trimmed.includes("\\\\pipe\\\\")) {
    const collapsed = trimmed.replace(/\\\\/g, "\\");
    return collapsed.startsWith("\\\\") ? collapsed : fallback;
  }

  return trimmed;
}

function requireNonEmpty(name: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`Environment variable ${name} is required.`);
  }

  return value.trim();
}

function parseOptionalNumber(value: string | undefined): number | null {
  if (!value || value.trim().length === 0) {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Expected integer value, got "${value}".`);
  }

  return parsed;
}

function parseOptionalUsername(value: string | undefined): string | null {
  if (!value || value.trim().length === 0) {
    return null;
  }

  return value.replace(/^@/, "").trim() || null;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected positive integer value, got "${value}".`);
  }

  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }

  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  throw new Error(`Expected boolean value, got "${value}".`);
}

export function loadConfig(): AppConfig {
  const userProfile = process.env.USERPROFILE || os.homedir();
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(userProfile, ".codex");
  const allowedTelegramUserId = parseOptionalNumber(process.env.ALLOWED_TELEGRAM_USER_ID);
  const allowedTelegramUsername = parseOptionalUsername(process.env.ALLOWED_TELEGRAM_USERNAME);
  const dataDir = process.env.DATA_DIR?.trim() || path.join(process.cwd(), "data");

  if (allowedTelegramUserId === null && !allowedTelegramUsername) {
    throw new Error("Set ALLOWED_TELEGRAM_USERNAME or ALLOWED_TELEGRAM_USER_ID in .env.");
  }

  const sandbox = process.env.CODEX_WINDOWS_SANDBOX?.trim() || undefined;
  if (sandbox !== undefined && sandbox !== "mxc" && sandbox !== "elevated" && sandbox !== "unelevated") {
    throw new Error("CODEX_WINDOWS_SANDBOX must be mxc, elevated, or unelevated.");
  }

  return {
    allowedTelegramUserId,
    codexWindowsSandbox: sandbox,
    allowedTelegramUsername,
    botToken: requireNonEmpty("BOT_TOKEN", process.env.BOT_TOKEN),
    codexCliPath: process.env.CODEX_CLI_PATH?.trim() || path.join(codexHome, ".sandbox-bin", "codex.exe"),
    codexHome,
    codexIpcPipe: normalizeCodexPipePath(process.env.CODEX_IPC_PIPE),
    dataDir,
    maxRecents: parsePositiveInt(process.env.MAX_RECENTS, 12),
    pollIntervalMs: parsePositiveInt(process.env.POLL_INTERVAL_MS, 1500),
    projectsPageSize: parsePositiveInt(process.env.PROJECTS_PAGE_SIZE, 8),
    projectsRoot: process.env.PROJECTS_ROOT?.trim() || "D:\\",
    threadsPageSize: parsePositiveInt(process.env.THREADS_PAGE_SIZE, 8),
    uploadsRelativeDir: process.env.UPLOADS_RELATIVE_DIR?.trim() || ".tg-codex\\uploads",
    voiceTranscriptionEnabled: parseBoolean(process.env.VOICE_TRANSCRIPTION_ENABLED, true),
    voiceTranscriptionFfmpegPath: process.env.VOICE_TRANSCRIPTION_FFMPEG_PATH?.trim() || "ffmpeg",
    voiceTranscriptionLanguage: process.env.VOICE_TRANSCRIPTION_LANGUAGE?.trim() || "ru",
    voiceTranscriptionModelPath:
      process.env.VOICE_TRANSCRIPTION_MODEL_PATH?.trim() || path.join(dataDir, "models", "ggml-small-q5_1.bin"),
    voiceTranscriptionTimeoutMs: parsePositiveInt(process.env.VOICE_TRANSCRIPTION_TIMEOUT_MS, 120000),
    voiceTranscriptionUseGpu: parseBoolean(process.env.VOICE_TRANSCRIPTION_USE_GPU, true)
  };
}

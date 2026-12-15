import fs from "node:fs/promises";
import path from "node:path";
import { LanguageCode, NotificationMode, PendingActionState, PersistedChatState, ProfileId } from "./types";

interface PersistedStoreShape {
  chatStates: Record<string, PersistedChatState>;
  version: number;
}

const STORE_VERSION = 1;
const PENDING_ACTION_TTL_MS = 30 * 60 * 1000;

function createDefaultChatState(): PersistedChatState {
  return {
    execution: "auto", access: "read-only", model: null, effort: null, tier: null,
    webSearch: "default", replySize: 2800,
    favoriteThreadIds: [],
    createdProjectPaths: [],
    language: "ru",
    notificationMode: "all",
    pendingAction: null,
    pinnedProjectPaths: [],
    profileId: "default",
    recentProjectPaths: [],
    recentThreadIds: [],
    selectedProjectPath: null,
    selectedThreadId: null
  };
}

function dedupeLimited(values: string[], limit: number): string[] {
  const unique = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    const normalized = value.trim();
    if (!normalized || unique.has(normalized)) {
      continue;
    }

    unique.add(normalized);
    result.push(normalized);

    if (result.length >= limit) {
      break;
    }
  }

  return result;
}

function normalizePendingAction(value: PendingActionState | null | undefined): PendingActionState | null {
  if (!value || !["new-chat", "search", "rename", "goal", "section", "plan", "skill", "review", "find-message", "find-action", "budget", "project-name", "project-parent"].includes(value.type)) {
    return null;
  }

  const createdAt = Date.parse(value.createdAt);
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > PENDING_ACTION_TTL_MS) {
    return null;
  }

  return {
    ...value,
    createdAt: new Date(createdAt).toISOString(),
    type: value.type
  };
}

function normalizeLanguage(value: string | null | undefined): LanguageCode {
  return value === "en" ? "en" : "ru";
}

function normalizeNotificationMode(value: string | null | undefined): NotificationMode {
  return value === "final" || value === "mute" ? value : "all";
}

function normalizeProfileId(value: string | null | undefined): ProfileId {
  return value === "fast" || value === "deep" ? value : "default";
}

function normalizeChatState(state: Partial<PersistedChatState> | null | undefined, maxRecents: number): PersistedChatState {
  return {
    execution: state?.execution === "interactive" || state?.execution === "cli" ? state.execution : "auto",
    access: state?.access === "workspace-write" ? state.access : "read-only",
    model: typeof state?.model === "string" && /^[\w.-]+$/.test(state.model) ? state.model : null,
    effort: typeof state?.effort === "string" && /^[a-z]+$/.test(state.effort) ? state.effort : null,
    tier: typeof state?.tier === "string" && /^[\w-]+$/.test(state.tier) ? state.tier : null,
    webSearch: state?.webSearch && ["disabled", "cached", "live"].includes(state.webSearch) ? state.webSearch : "default",
    replySize: state?.replySize && [1000, 1800, 2800, 3500].includes(state.replySize) ? state.replySize : 2800,
    createdProjectPaths: dedupeLimited(Array.isArray(state?.createdProjectPaths) ? state.createdProjectPaths : [], Infinity),
    favoriteThreadIds: dedupeLimited(Array.isArray(state?.favoriteThreadIds) ? state.favoriteThreadIds : [], maxRecents),
    language: normalizeLanguage(state?.language),
    notificationMode: normalizeNotificationMode(state?.notificationMode),
    pendingAction: normalizePendingAction(state?.pendingAction),
    pinnedProjectPaths: dedupeLimited(Array.isArray(state?.pinnedProjectPaths) ? state.pinnedProjectPaths : [], maxRecents),
    profileId: normalizeProfileId(state?.profileId),
    recentProjectPaths: dedupeLimited(Array.isArray(state?.recentProjectPaths) ? state.recentProjectPaths : [], maxRecents),
    recentThreadIds: dedupeLimited(Array.isArray(state?.recentThreadIds) ? state.recentThreadIds : [], maxRecents),
    selectedProjectPath: typeof state?.selectedProjectPath === "string" && state.selectedProjectPath.trim()
      ? state.selectedProjectPath.trim()
      : null,
    selectedThreadId: typeof state?.selectedThreadId === "string" && state.selectedThreadId.trim()
      ? state.selectedThreadId.trim()
      : null
  };
}

export class TelegramBotStore {
  private readonly filePath: string;
  private initialized = false;
  private readonly maxRecents: number;
  private state: PersistedStoreShape = {
    chatStates: {},
    version: STORE_VERSION
  };

  constructor(dataDir: string, maxRecents: number) {
    this.filePath = path.join(dataDir, "telegram-state.json");
    this.maxRecents = maxRecents;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedStoreShape>;
      const chatStates = parsed.chatStates && typeof parsed.chatStates === "object" ? parsed.chatStates : {};

      this.state = {
        chatStates: Object.fromEntries(
          Object.entries(chatStates).map(([chatId, chatState]) => [chatId, normalizeChatState(chatState, this.maxRecents)])
        ),
        version: STORE_VERSION
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
    }

    this.initialized = true;
    await this.save();
  }

  async listChatIds(): Promise<number[]> {
    await this.init();
    return Object.keys(this.state.chatStates)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value));
  }

  async getChatState(chatId: number): Promise<PersistedChatState> {
    await this.init();
    return structuredClone(this.getMutableChatState(chatId));
  }

  async clearSelection(chatId: number): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.selectedProjectPath = null;
      state.selectedThreadId = null;
      state.pendingAction = null;
    });
  }

  async setNotificationMode(chatId: number, notificationMode: NotificationMode): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.notificationMode = notificationMode;
    });
  }

  async setLanguage(chatId: number, language: LanguageCode): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.language = language;
    });
  }

  async setPendingAction(chatId: number, type: PendingActionState["type"] | null, value?: string): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.pendingAction = type
        ? {
            createdAt: new Date().toISOString(),
            project: state.selectedProjectPath,
            threadId: state.selectedThreadId,
            value,
            type
          }
        : null;
    });
  }

  async setProfileId(chatId: number, profileId: ProfileId): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.profileId = profileId;
    });
  }

  async setSelectedProject(chatId: number, projectPath: string, created = false): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.selectedProjectPath = projectPath;
      if (created) state.createdProjectPaths = dedupeLimited([projectPath, ...state.createdProjectPaths], Infinity);
      state.selectedThreadId = null;
      state.pendingAction = null;
      state.recentProjectPaths = dedupeLimited([projectPath, ...state.recentProjectPaths], this.maxRecents);
    });
  }

  async setSelectedThread(chatId: number, threadId: string, projectPath: string | null): Promise<PersistedChatState> {
    return this.updateChatState(chatId, (state) => {
      state.selectedThreadId = threadId;
      state.pendingAction = null;
      state.recentThreadIds = dedupeLimited([threadId, ...state.recentThreadIds], this.maxRecents);

      if (projectPath) {
        state.selectedProjectPath = projectPath;
        state.recentProjectPaths = dedupeLimited([projectPath, ...state.recentProjectPaths], this.maxRecents);
      }
    });
  }

  async toggleFavoriteThread(chatId: number, threadId: string): Promise<boolean> {
    let favorite = false;

    await this.updateChatState(chatId, (state) => {
      if (state.favoriteThreadIds.includes(threadId)) {
        state.favoriteThreadIds = state.favoriteThreadIds.filter((value) => value !== threadId);
        favorite = false;
        return;
      }

      state.favoriteThreadIds = dedupeLimited([threadId, ...state.favoriteThreadIds], this.maxRecents);
      favorite = true;
    });

    return favorite;
  }

  async togglePinnedProject(chatId: number, projectPath: string): Promise<boolean> {
    let pinned = false;

    await this.updateChatState(chatId, (state) => {
      if (state.pinnedProjectPaths.includes(projectPath)) {
        state.pinnedProjectPaths = state.pinnedProjectPaths.filter((value) => value !== projectPath);
        pinned = false;
        return;
      }

      state.pinnedProjectPaths = dedupeLimited([projectPath, ...state.pinnedProjectPaths], this.maxRecents);
      pinned = true;
    });

    return pinned;
  }

  async updateChatState(chatId: number, updater: (state: PersistedChatState) => void): Promise<PersistedChatState> {
    await this.init();
    const mutable = this.getMutableChatState(chatId);
    updater(mutable);
    this.state.chatStates[String(chatId)] = normalizeChatState(mutable, this.maxRecents);
    await this.save();
    return structuredClone(this.state.chatStates[String(chatId)]);
  }

  private getMutableChatState(chatId: number): PersistedChatState {
    const key = String(chatId);
    const existing = this.state.chatStates[key];
    if (existing) {
      existing.pendingAction = normalizePendingAction(existing.pendingAction);
      return existing;
    }

    const created = createDefaultChatState();
    this.state.chatStates[key] = created;
    return created;
  }

  private saving = Promise.resolve();

  private save(): Promise<void> {
    const serialized = JSON.stringify(this.state, null, 2);
    const writing = this.saving.then(async () => {
      const temporaryPath = this.filePath + ".tmp";
      await fs.writeFile(temporaryPath, serialized, "utf8");
      await fs.rename(temporaryPath, this.filePath);
    });
    this.saving = writing.catch(() => {});
    return writing;
  }
}

import crypto from "node:crypto";
import { AppServer, withServer } from "./app-server";
import { button, ControlPanel } from "./control-panel";
import { InteractiveTask, Task } from "./interactive";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TelegramBotStore } from "./bot-store";
import { CodexCliBridge, CodexCliRun } from "./codex-cli";
import { CodexUsageReader, liveUsage } from "./codex-usage";
import { AppConfig } from "./config";
import { CodexIpcClient } from "./codex-ipc";
import { CodexSessionStore, SessionFileTailer } from "./codex-sessions";
import { notificationModeLabel, profileLabel, t, usageWindowLabel } from "./i18n";
import { isSameOrParentPath, normalizePath } from "./path-utils";
import { escapeHtml, formatReplyPages } from "./message-format";
import { ReplyPageStore, SavedReplyPages } from "./reply-pages";
import TelegramBot, {
  CallbackQuery,
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  Message,
  SendMessageOptions,
  User
} from "./telegram-api";
import { AssistantMessage, LanguageCode, NotificationMode, ProfileId, ThreadInfo } from "./types";
import { LocalVoiceTranscriber, VoiceTranscriptionResult } from "./voice-transcriber";

interface ActiveCliRunState {
  started: number;
  run: CodexCliRun;
  threadId: string | null;
}

interface SavedTelegramAttachment {
  filePath: string;
  kind: "document" | "photo" | "voice";
  originalName: string;
}

interface OutgoingTelegramAttachment {
  filePath: string;
  kindHint: "auto" | "document" | "photo" | "voice";
}

export class TelegramCodexBridge {
  private readonly panel: ControlPanel;
  private readonly interactive = new Map<number, InteractiveTask>();
  private readonly activeCliRunsByChatId = new Map<number, ActiveCliRunState>();
  private readonly bot: TelegramBot;
  private readonly cliBridge: CodexCliBridge;
  private readonly config: AppConfig;
  private readonly ipcClient: CodexIpcClient;
  private readonly pathByProjectKey = new Map<string, string>();
  private readonly projectKeyByPath = new Map<string, string>();
  private readonly sessions: CodexSessionStore;
  private readonly store: TelegramBotStore;
  private readonly replyPages: ReplyPageStore;
  private readonly tailersByChatId = new Map<number, SessionFileTailer>();
  private readonly usageReader: CodexUsageReader;
  private readonly voiceTranscriber: LocalVoiceTranscriber;
  private readonly deliveredFingerprintsByChatId = new Map<number, Set<string>>();

  constructor(config: AppConfig) {
    this.config = config;
    this.store = new TelegramBotStore(config.dataDir, config.maxRecents);
    this.panel = new ControlPanel({
      config, store: this.store,
      busy: chat => this.isBusy(chat),
      task: chat => this.interactive.get(chat),
      stopAction: (chat, threadId) => this.stopAction(chat, threadId),
      start: (chat, task) => this.startInteractive(chat, task),
      screen: (chat, messageId, html, rows) => this.sendOrEditMessage(chat, html,
        { messageId, parse_mode: "HTML", reply_markup: { inline_keyboard: rows } }),
      report: (chat, title, text) => this.sendLongMessage(chat, text, title, false),
      home: (chat, mid, notice) => this.renderMainMenu(chat, mid, notice),
      select: (chat, id) => this.panelSelect(chat, id),
      projectCreated: (chat, directory, mid) => this.activateCreatedProject(chat, directory, mid)
    });
    this.bot = new TelegramBot(config.botToken, { polling: false });
    this.cliBridge = new CodexCliBridge(config.codexCliPath, config.codexWindowsSandbox);
    this.ipcClient = new CodexIpcClient(config.codexIpcPipe);
    this.sessions = new CodexSessionStore(config.codexHome);
    this.replyPages = new ReplyPageStore(config.dataDir);
    this.usageReader = new CodexUsageReader(config.codexHome);
    this.voiceTranscriber = new LocalVoiceTranscriber({
      dataDir: config.dataDir,
      enabled: config.voiceTranscriptionEnabled,
      ffmpegPath: config.voiceTranscriptionFfmpegPath,
      language: config.voiceTranscriptionLanguage,
      modelPath: config.voiceTranscriptionModelPath,
      timeoutMs: config.voiceTranscriptionTimeoutMs,
      useGpu: config.voiceTranscriptionUseGpu
    });
  }

  private stopAction(chat: number, threadId: string | null): string {
    const run = this.interactive.get(chat) ?? this.activeCliRunsByChatId.get(chat);
    return run ? "stop:local:" + run.started : "stop:desktop:" + threadId;
  }

  private async localized(chat: number, ru: string, en: string): Promise<string> {
    return (await this.store.getChatState(chat)).language === "ru" ? ru : en;
  }

  private isBusy(chat: number): boolean {
    return this.activeCliRunsByChatId.has(chat) || this.interactive.has(chat);
  }

  private async panelSelect(chat: number, id: string | null): Promise<void> {
    await this.sessions.refresh();
    if (id) {
      const thread = await this.waitForThread(id);
      if (!thread?.cwd || !isSameOrParentPath(this.config.projectsRoot, thread.cwd)) throw new Error("Chat unavailable.");
      await this.selectThread(chat, id);
    } else {
      await this.stopTailer(chat);
      const state = await this.store.getChatState(chat);
      if (state.selectedProjectPath) await this.store.setSelectedProject(chat, state.selectedProjectPath);
      else await this.store.clearSelection(chat);
      await this.renderMainMenu(chat);
    }
  }

  private async startInteractive(chat: number, task: Task, create = false): Promise<void> {
    const state = await this.store.getChatState(chat);
    const cwd = state.selectedProjectPath;
    const threadId = create ? null : state.selectedThreadId;
    const ru = state.language === "ru";
    if (!cwd || !isSameOrParentPath(this.config.projectsRoot, cwd)) throw new Error(t(state.language, "card.choose"));
    if (this.isBusy(chat)) throw new Error(t(state.language, "card.busy"));
    const server = new AppServer(this.config.codexCliPath, cwd, this.config.codexWindowsSandbox);
    const run = new InteractiveTask(server, state, {
      selected: async id => {
        if (id !== state.selectedThreadId) await this.store.setSelectedThread(chat, id, cwd);
        await this.sessions.refresh();
      },
      message: async (text, commentary) => {
        const current = await this.store.getChatState(chat);
        if (current.selectedThreadId !== run.activeThread || current.notificationMode === "mute" ||
            (commentary && current.notificationMode === "final")) return;
        const heading = t(current.language, commentary ? "reply.commentary" : "reply.title");
        await this.sendAssistantMessage(chat, text, cwd, heading);
      },
      notice: async (text, rows) => {
        await this.bot.sendMessage(chat, text, { reply_markup: rows?.length ? { inline_keyboard: rows } : undefined });
      },
      finished: async () => {
        if (this.interactive.get(chat) !== run) return;
        this.interactive.delete(chat);
        await this.sessions.refresh();
        const current = await this.store.getChatState(chat);
        if (current.selectedThreadId) {
          const thread = await this.sessions.getThread(current.selectedThreadId);
          if (thread && !this.isBusy(chat)) await this.startTailer(chat, thread);
        }
      }
    });
    this.interactive.set(chat, run);
    await this.stopTailer(chat);
    try {
      await this.bot.sendMessage(chat, ru ? "⏳ Запускаю Codex…" : "⏳ Starting Codex…", { reply_markup: { inline_keyboard: [[
        button("ui:task", ru ? "Ход работы" : "Progress"), button(this.stopAction(chat, threadId), t(state.language, "interrupt"))
      ]] } });
    } catch (error) {
      await run.stop();
      throw error;
    }
    await run.start(cwd, threadId, task);
  }

  async start(): Promise<void> {
    await this.store.init();
    await this.ipcClient.connect().catch(() => {
      // The bridge retries on demand.
    });

    this.bot.on("polling_error", (error) => {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      process.stderr.write(`[telegram polling error] ${message}\n`);
    });

    this.bot.on("webhook_error", (error) => {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      process.stderr.write(`[telegram webhook error] ${message}\n`);
    });

    this.bot.onText(/^\/(menu|settings|more|find|history|model|skills|git|goal|plan|review|stop|cancel|help)(?:@\w+)?$/i, message => {
      if (!this.isAuthorized(message.from)) return;
      const chat = message.chat.id;
      const command = message.text!.split("@")[0].slice(1).toLowerCase();
      const actions: Record<string, string> = { find: "actions", settings: "settings", history: "history", model: "models", skills: "catalog:skills",
        git: "git", goal: "goal", review: "review", plan: "plan", more: "more", help: "help" };
      void (async () => {
        if (command === "stop") return this.handleInterrupt(chat);
        if (command === "menu" || command === "cancel") {
          await this.store.setPendingAction(chat, null);
          return this.renderMainMenu(chat);
        }
        return this.panel.open(chat, "ui:" + actions[command]);
      })().catch(error => this.handleHandlerError(chat, error));
    });

    this.bot.onText(/^\/newproject(?:@\w+)?$/i, message => {
      if (!this.isAuthorized(message.from)) return;
      void this.panel.open(message.chat.id, "ui:project-name").catch(error => this.handleHandlerError(message.chat.id, error));
    });

    this.bot.onText(/^\/start(?:@\w+)?(?:\s+.*)?$/i, (message) => {
      void this.handleStart(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/projects(?:@\w+)?$/i, (message) => {
      void this.handleProjectsCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/chats(?:@\w+)?$/i, (message) => {
      void this.handleChatsCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/last(?:@\w+)?$/i, (message) => {
      void this.handleLastCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/refresh(?:@\w+)?$/i, (message) => {
      void this.handleRefreshCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/status(?:@\w+)?$/i, (message) => {
      void this.handleStatusCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/usage(?:@\w+)?$/i, (message) => {
      void this.handleUsageCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/where(?:@\w+)?$/i, (message) => {
      void this.handleWhereCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/panic(?:@\w+)?$/i, (message) => {
      void this.handlePanicCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/search(?:@\w+)?(?:\s+(.+))?$/i, (message, match) => {
      void this.handleSearchCommand(message.chat.id, message.from, match?.[1] ?? null).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/new(?:@\w+)?(?:\s+([\s\S]+))?$/i, (message, match) => {
      void this.handleNewCommand(message.chat.id, message.from, match?.[1] ?? null).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });

    this.bot.on("callback_query", (query) => {
      const chatId = query.message?.chat.id;
      void this.handleCallbackQuery(query).catch((error) => this.handleHandlerError(chatId, error));
    });

    this.bot.on("message", (message) => {
      if (message.text?.startsWith("/")) {
        return;
      }

      if (message.photo?.length || message.document || message.voice) {
        void this.handleAttachmentMessage(message).catch((error) => this.handleHandlerError(message.chat.id, error));
        return;
      }

      if (!message.text) {
        return;
      }

      void this.handlePlainText(message.chat.id, message.from, message.text).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });

    await this.bot.deleteWebHook();
    await this.bot.startPolling();
    await this.restoreTailers();
  }

  private async handleAttachmentMessage(message: Message): Promise<void> {
    if (!this.isAuthorized(message.from)) {
      this.logUnauthorized(message.from);
      return;
    }

    const chatId = message.chat.id;
    const state = await this.store.getChatState(chatId);
    const selectedThread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const projectPath = selectedThread?.cwd || state.selectedProjectPath;

    if (!projectPath || !isSameOrParentPath(this.config.projectsRoot, projectPath)) {
      await this.bot.sendMessage(chatId, t(state.language, "card.choose"));
      return;
    }

    if (state.pendingAction && !["search", "new-chat"].includes(state.pendingAction.type)) {
      await this.bot.sendMessage(chatId, state.language === "ru" ? "Ожидаю текст. Отмена — /cancel" : "Waiting for text. Use /cancel to cancel.");
      return;
    }
    const saved = await this.saveTelegramAttachment(message, projectPath);
    const voiceTranscription = saved.kind === "voice" ? await this.voiceTranscriber.transcribe(saved.filePath) : null;
    const prompt = buildAttachmentPrompt(saved.filePath, saved.kind, saved.originalName, message.caption || null, voiceTranscription);
    const shouldAttachImage = saved.kind === "photo" || isSupportedInputImagePath(saved.filePath);

    if (state.pendingAction?.type === "search") {
      await this.store.setPendingAction(chatId, null);
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Поиск отменён. Отправляю вложение в Codex.", "Search mode was cancelled because you sent an attachment. I will forward it to Codex instead."));
    }

    if (state.pendingAction?.type === "new-chat" || !state.selectedThreadId) {
      await this.store.setPendingAction(chatId, null);
      await this.startNewChat(chatId, prompt, shouldAttachImage ? [saved.filePath] : []);
      return;
    }

    if (!selectedThread) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Чат недоступен. Обнови список и выбери чат заново.", "The selected chat is no longer available. Refresh and select it again."));
      return;
    }

    await this.dispatchPromptToThread(chatId, selectedThread, prompt, shouldAttachImage ? [saved.filePath] : []);
  }

  private async handleCallbackQuery(query: CallbackQuery): Promise<void> {
    if (!this.isAuthorized(query.from) || query.message?.chat.type !== "private" || query.message.chat.id !== query.from?.id) {
      if (query.id) {
        await this.bot.answerCallbackQuery(query.id, { text: "Access denied." });
      }
      return;
    }

    const chatId = query.message?.chat.id;
    if (!chatId || !query.data) {
      return;
    }

    try {
      const data = query.data;

      const mid = query.message?.message_id;
      if (data.startsWith("answer:")) {
        const [, key, index] = data.split(":");
        const valid = this.interactive.get(chatId)?.answer(key, Number(index));
        const lang = (await this.store.getChatState(chatId)).language;
        const result = valid ? (lang === "ru" ? "Ответ принят" : "Answered") : (lang === "ru" ? "Запрос уже закрыт" : "Request closed");
        await this.bot.answerCallbackQuery(query.id, { text: result });
        if (valid && mid) await this.bot.editMessageText("✓ " + result, { chat_id: chatId, message_id: mid });
        return;
      }
      if (data.startsWith("ui:") || data === "settings") {
        await this.bot.answerCallbackQuery(query.id).catch(() => {});
        try {
          await this.panel.open(chatId, data === "settings" ? "ui:settings" : data, mid);
        } catch (error) { await this.handleHandlerError(chatId, error); }
        return;
      }
      if (data === "chats" || data.startsWith("projects:") || data === "reply-menu") {
        await this.store.setPendingAction(chatId, null);
      }
      if (data === "chats") {
        const current = await this.store.getChatState(chatId);
        if (!current.selectedProjectPath) await this.renderProjects(chatId, 0, mid);
        else await this.renderThreads(chatId, this.getProjectKey(current.selectedProjectPath), 0, mid);
      } else if (data.startsWith("reply:")) {
        await this.handleReplyPage(query);
        return;
      } else if (data === "noop") {
        // Marker button.
      } else if (data === "menu") {
        await this.store.setPendingAction(chatId, null);
        await this.renderMainMenu(chatId, query.message?.message_id);
      } else if (data === "reply-menu") {
        await this.renderMainMenu(chatId);
      } else if (data === "last") {
        await this.sendLastReply(chatId);
      } else if (data === "refresh") {
        await this.refreshState(chatId);
        await this.renderMainMenu(chatId, query.message?.message_id, await this.localized(chatId, "Списки обновлены.", "Lists refreshed."));
      } else if (data === "status") {
        await this.sendStatus(chatId);
      } else if (data === "where") {
        await this.sendWhere(chatId, query.message?.message_id);
      } else if (data === "details") {
        await this.sendDetails(chatId, query.message?.message_id);
      } else if (data === "panic") {
        await this.resetChatState(chatId, await this.localized(chatId, "Выбор проекта и чата сброшен. Настройки сохранены.", "Everything was reset for this Telegram chat."));
      } else if (data === "interrupt" || data.startsWith("stop:")) {
        const state = await this.store.getChatState(chatId);
        if (data !== this.stopAction(chatId, state.selectedThreadId)) {
          await this.bot.answerCallbackQuery(query.id, { text: state.language === "ru" ? "Открой текущую задачу заново." : "Reopen the current task." });
          return;
        }
        await this.handleInterrupt(chatId);
      } else if (data === "recents") {
        await this.renderLibrary(chatId, false, mid);
      } else if (data === "favorites") {
        await this.renderLibrary(chatId, true, mid);
      } else if (data === "search") {
        await this.store.setPendingAction(chatId, "search");
        const lang = (await this.store.getChatState(chatId)).language;
        await this.sendOrEditMessage(chatId, t(lang, "search.ask"), {
          messageId: query.message?.message_id,
          reply_markup: {
            inline_keyboard: [[button("ui:library", t(lang, "back"))]]
          }
        });
      } else if (data === "newchat") {
        await this.prepareNewChat(chatId, query.message?.message_id);

      } else if (data === "language") {
        await this.renderLanguageMenu(chatId, query.message?.message_id);
      } else if (data.startsWith("language:set:")) {
        const language = normalizeLanguageCode(data.slice("language:set:".length));
        await this.store.setLanguage(chatId, language);
        await this.panel.open(chatId, "ui:display", mid);
      } else if (data === "usage") {
        await this.sendUsage(chatId);
      } else if (data === "notify") {
        await this.renderNotificationMenu(chatId, query.message?.message_id);
      } else if (data.startsWith("notify:set:")) {
        const mode = normalizeNotificationMode(data.slice("notify:set:".length));
        await this.store.setNotificationMode(chatId, mode);
        await this.panel.open(chatId, "ui:display", mid);
      } else if (data === "profile") {
        await this.renderProfileMenu(chatId, query.message?.message_id);
      } else if (data.startsWith("profile:set:")) {
        const profileId = normalizeProfileId(data.slice("profile:set:".length));
        await this.store.updateChatState(chatId, state => { state.profileId = profileId; state.effort = null; });
        await this.panel.open(chatId, "ui:engine", mid);
      } else if (data === "pinproj") {
        await this.togglePinnedProject(chatId, query.message?.message_id);
      } else if (data === "favthread") {
        await this.toggleFavoriteThread(chatId, query.message?.message_id);
      } else if (data.startsWith("projects:")) {
        const page = Number(data.split(":")[1] ?? "0");
        await this.renderProjects(chatId, page, query.message?.message_id);
      } else if (data.startsWith("project:")) {
        await this.selectProject(chatId, data.slice("project:".length), query.message?.message_id);
      } else if (data.startsWith("threads:")) {
        const [, projectKey, rawPage] = data.split(":");
        await this.renderThreads(chatId, projectKey, Number(rawPage ?? "0"), query.message?.message_id);
      } else if (data.startsWith("thread:")) {
        await this.selectThread(chatId, data.slice("thread:".length));
      }

      if (query.id) {
        await this.bot.answerCallbackQuery(query.id);
      }
    } catch (error) {
      if (query.id) {
        const message = error instanceof Error ? error.message : String(error);
        await this.bot.answerCallbackQuery(query.id, { text: message.slice(0, 180) });
      }
    }
  }

  private async handleChatsCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedProjectPath) {
      await this.renderProjects(chatId, 0);
      return;
    }

    await this.renderThreads(chatId, this.getProjectKey(state.selectedProjectPath), 0);
  }

  private async handleInterrupt(chatId: number): Promise<void> {
    const task = this.interactive.get(chatId);
    if (task) return task.stop();
    const activeCliRun = this.activeCliRunsByChatId.get(chatId);
    if (activeCliRun) {
      activeCliRun.run.interrupt();
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Локальная задача CLI остановлена.", "Active local Codex CLI run was interrupted."));
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Сначала выбери проект и чат.", "Chat is not selected yet. Pick a project and a chat first."));
      return;
    }

    await this.ipcClient.interruptTurn(state.selectedThreadId);
    await this.bot.sendMessage(chatId, await this.localized(chatId, "Запрос на остановку отправлен в Codex.", "Interrupt signal sent to the selected Codex chat."));
  }

  private async handleLastCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendLastReply(chatId);
  }

  private async handleNewCommand(chatId: number, from: User | undefined, prompt: string | null): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    if (prompt && prompt.trim()) {
      await this.startNewChat(chatId, prompt.trim(), []);
      return;
    }

    await this.prepareNewChat(chatId);
  }

  private async handlePlainText(chatId: number, from: User | undefined, text: string): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }

    const state = await this.store.getChatState(chatId);
    const task = this.interactive.get(chatId);
    if (!state.pendingAction && task?.answerText(trimmed)) return;
    if (state.pendingAction && !["search", "new-chat"].includes(state.pendingAction.type)) {
      return this.panel.input(chatId, state, trimmed);
    }
    if (state.pendingAction?.type === "search") {
      await this.store.setPendingAction(chatId, null);
      await this.performSearch(chatId, trimmed);
      return;
    }

    if (state.pendingAction?.type === "new-chat") {
      await this.store.setPendingAction(chatId, null);
      await this.startNewChat(chatId, trimmed, []);
      return;
    }

    if (task && task.activeThread === state.selectedThreadId) return task.steer({ prompt: trimmed });
    if (!state.selectedThreadId) {
      if (state.selectedProjectPath) {
        await this.startNewChat(chatId, trimmed, []);
        return;
      }

      await this.bot.sendMessage(chatId, t(state.language, "card.choose"));
      return;
    }

    const thread = await this.sessions.getThread(state.selectedThreadId);
    if (!thread) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Чат недоступен. Обнови список и выбери чат заново.", "The selected Codex chat was not found. Refresh and select it again."));
      return;
    }

    await this.dispatchPromptToThread(chatId, thread, trimmed, []);
  }

  private async handlePanicCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.resetChatState(chatId, await this.localized(chatId, "Выбор проекта и чата сброшен. Настройки сохранены.", "Everything was reset for this Telegram chat."));
  }

  private async handleProjectsCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.store.setPendingAction(chatId, null);
    await this.renderProjects(chatId, 0);
  }

  private async handleRefreshCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.refreshState(chatId);
    await this.renderMainMenu(chatId, undefined, await this.localized(chatId, "Списки обновлены.", "Lists refreshed."));
  }

  private async handleSearchCommand(chatId: number, from: User | undefined, query: string | null): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    if (query && query.trim()) {
      await this.performSearch(chatId, query.trim());
      return;
    }

    await this.store.setPendingAction(chatId, "search");
    await this.bot.sendMessage(chatId, t((await this.store.getChatState(chatId)).language, "search.ask"));
  }

  private async handleStart(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      await this.bot.sendMessage(chatId, "Access denied.");
      return;
    }

    const state = await this.store.setPendingAction(chatId, null);
    if (state.selectedThreadId) {
      const thread = await this.sessions.getThread(state.selectedThreadId);
      if (thread) {
        await this.startTailer(chatId, thread);
      }
    }

    await this.renderMainMenu(chatId);
  }

  private async handleStatusCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendStatus(chatId);
  }

  private async handleUsageCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendUsage(chatId);
  }

  private async handleWhereCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendWhere(chatId);
  }

  private async prepareNewChat(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    if (this.isBusy(chatId)) return this.panel.open(chatId, "ui:task", messageId);
    if (!state.selectedProjectPath) {
      await this.renderProjects(chatId, 0, messageId);
      return;
    }

    await this.store.setPendingAction(chatId, "new-chat");
    await this.sendOrEditMessage(chatId, (lang === "ru" ? "Отправь первое сообщение нового чата." : "Send the first message of the new chat.") + "\n📁 " + path.basename(state.selectedProjectPath), {
      messageId,
      reply_markup: {
        inline_keyboard: [[{ callback_data: "menu", text: t(lang, "back") }]]
      }
    });
  }

  private async dispatchPromptToThread(chatId: number, thread: ThreadInfo, prompt: string, imagePaths: string[]): Promise<void> {
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Задача CLI ещё выполняется. Дождись её завершения или нажми «Прервать».", "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt."));
      return;
    }

    const state = await this.store.getChatState(chatId);
    const cwd = thread.cwd || state.selectedProjectPath;
    if (!cwd || !isSameOrParentPath(this.config.projectsRoot, cwd)) {
      await this.bot.sendMessage(chatId, t(state.language, "card.choose"));
      return;
    }

    const running = this.interactive.get(chatId);
    if (running?.activeThread === thread.id) return running.steer({ prompt, images: imagePaths });
    if (state.execution === "cli") return this.startCliResume(chatId, thread, prompt, imagePaths);
    if (state.execution === "interactive" || thread.transportKind !== "ipc" || imagePaths.length) {
      return this.startInteractive(chatId, { prompt, images: imagePaths });
    }

    const ready = await this.ipcClient.connect().then(() => true, () => false);
    if (!ready) return this.startInteractive(chatId, { prompt, images: imagePaths });
    const response = await this.ipcClient.sendUserMessage(thread.id, cwd, prompt);
    if (response.resultType === "success") {
      await this.bot.sendMessage(chatId, (state.language === "ru" ? "Передано в Desktop · " : "Sent to Desktop · ") + thread.title);
    } else if (response.error?.includes("no-client-found")) {
      await this.startInteractive(chatId, { prompt, images: imagePaths });
    } else {
      await this.bot.sendMessage(chatId, "Codex IPC · " + (response.error || "unknown error"));
    }
  }

  private async performSearch(chatId: number, query: string): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const normalizedQuery = query.toLowerCase();
    const [projects, threads] = await Promise.all([
      this.sessions.listProjects(this.config.projectsRoot, state.createdProjectPaths),
      this.sessions.listThreads()
    ]);

    const matchedProjects = projects
      .filter((project) => project.name.toLowerCase().includes(normalizedQuery) || project.path.toLowerCase().includes(normalizedQuery));

    const matchedThreads = threads
      .filter(thread => thread.cwd && isSameOrParentPath(this.config.projectsRoot, thread.cwd))
      .filter((thread) =>
        [thread.title, thread.cwd || "", thread.firstUserMessage || "", thread.lastUserMessage || ""]
          .join("\n")
          .toLowerCase()
          .includes(normalizedQuery)
      );
    const display = truncateLabel(query, 90);
    const title = t(lang, matchedProjects.length || matchedThreads.length ? "search.results" : "search.empty", { query: display });
    await this.showLibrary(chatId, title, matchedThreads, matchedProjects.map(p => p.path));
  }

  private async refreshState(chatId: number): Promise<void> {
    await this.sessions.refresh();

    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      return;
    }

    const thread = await this.sessions.getThread(state.selectedThreadId);
    if (!thread) {
      await this.stopTailer(chatId);
      await this.store.updateChatState(chatId, (mutable) => {
        mutable.selectedThreadId = null;
      });
      return;
    }

    await this.startTailer(chatId, thread);
  }

  private async renderLibrary(chatId: number, favorites: boolean, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const ids = favorites ? state.favoriteThreadIds : state.recentThreadIds;
    const threads = new Map((await this.sessions.listThreads()).map(thread => [thread.id, thread]));
    await this.showLibrary(chatId, t(state.language, favorites ? "favorites" : "recents.title"),
      ids.flatMap(id => threads.get(id) ?? []), favorites ? state.pinnedProjectPaths : state.recentProjectPaths, messageId);
  }

  private async showLibrary(chatId: number, title: string, threads: ThreadInfo[], paths: string[], messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const inRoot = (p: string) => isSameOrParentPath(this.config.projectsRoot, p);
    await this.panel.chooser(chatId, state, messageId, title, "ui:library", [
      ...threads.filter(thread => thread.cwd && inRoot(thread.cwd)).map(thread => ({
        name: "💬 " + thread.title, select: () => this.selectThread(chatId, thread.id)
      })),
      ...paths.filter(inRoot).map(project => ({
        name: "📁 " + (path.basename(project) || project),
        select: (mid?: number) => this.selectProject(chatId, this.getProjectKey(project), mid)
      }))
    ]);
  }

  private async renderMainMenu(chatId: number, messageId?: number, notice?: string): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const selectedThread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const projectPath = selectedThread?.cwd || state.selectedProjectPath;
    const selectedProject = projectPath ? path.basename(projectPath) || projectPath : t(lang, "project.none");
    const selectedThreadText = selectedThread?.title || t(lang, "chat.none");
    const prompts = {
      search: t(lang, "search"), "new-chat": t(lang, "new.chat"), rename: "Название", goal: "Цель",
      section: "Раздел", plan: "План", skill: "Навык", review: "Ревью", "find-message": "Поиск в чате",
      "find-action": "Поиск функции", budget: "Бюджет токенов",
      "project-name": "Название проекта", "project-parent": "Выбор папки"
    };

    const lines = [
      `<b>${escapeHtml(notice ?? t(lang, this.isBusy(chatId) ? "card.busy" : "card.ready"))}</b>`,
      "",
      `📁 <b>${escapeHtml(selectedProject)}</b>`,
      `💬 ${escapeHtml(selectedThreadText)}`,
      "",
      state.pendingAction ? escapeHtml(t(lang, "card.pending", {
        action: lang === "ru" ? prompts[state.pendingAction.type] : state.pendingAction.type
      })) : escapeHtml(t(lang, selectedThread ? "card.hint" : projectPath ? "card.new" : "card.choose"))
    ]
      .join("\n");

    const keyboard: InlineKeyboardButton[][] = [
      [button("projects:0", "📁 " + t(lang, "projects")), button("chats", "💬 " + t(lang, "chats"))],
      [button("newchat", "＋ " + t(lang, "new.chat")), button("ui:more", lang === "ru" ? "••• Ещё" : "••• More")]
    ];
    if (this.isBusy(chatId)) keyboard.push([button("ui:task", lang === "ru" ? "Ход работы" : "Progress"), button(this.stopAction(chatId, state.selectedThreadId), t(lang, "interrupt"))]);

    await this.sendOrEditMessage(chatId, lines, {
      messageId,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: keyboard
      }
    });
  }

  private async renderLanguageMenu(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;

    await this.sendOrEditMessage(chatId, t(lang, "language.choose"), {
      messageId,
      reply_markup: {
        inline_keyboard: [
          [{ callback_data: "language:set:ru", text: `${lang === "ru" ? "✓" : ""} ${t(lang, "language.ru")}` }],
          [{ callback_data: "language:set:en", text: `${lang === "en" ? "✓" : ""} ${t(lang, "language.en")}` }],
          [{ callback_data: "ui:display", text: t(lang, "back") }]
        ]
      }
    });
  }

  private async renderNotificationMenu(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const rows: InlineKeyboardButton[][] = [
      [{ callback_data: "notify:set:all", text: `${state.notificationMode === "all" ? "✓" : ""} ${t(lang, "notify.all")}` }],
      [{ callback_data: "notify:set:final", text: `${state.notificationMode === "final" ? "✓" : ""} ${t(lang, "notify.final")}` }],
      [{ callback_data: "notify:set:mute", text: `${state.notificationMode === "mute" ? "✓" : ""} ${t(lang, "notify.mute")}` }],
      [{ callback_data: "ui:display", text: t(lang, "back") }]
    ];

    await this.sendOrEditMessage(chatId, t(lang, "notify.choose"), {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderProfileMenu(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const rows: InlineKeyboardButton[][] = [
      [{ callback_data: "profile:set:default", text: `${state.profileId === "default" ? "✓" : ""} ${t(lang, "profile.default")}` }],
      [{ callback_data: "profile:set:fast", text: `${state.profileId === "fast" ? "✓" : ""} ${t(lang, "profile.fast")}` }],
      [{ callback_data: "profile:set:deep", text: `${state.profileId === "deep" ? "✓" : ""} ${t(lang, "profile.deep")}` }],
      [{ callback_data: "ui:engine", text: t(lang, "back") }]
    ];

    await this.sendOrEditMessage(chatId, t(lang, "profile.choose"), {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderProjects(chatId: number, page: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const pinned = new Set(state.pinnedProjectPaths.map((value) => value.toLowerCase()));
    const projects = prioritizeProjects(await this.sessions.listProjects(this.config.projectsRoot, state.createdProjectPaths), pinned);
    const pageSize = Math.min(5, this.config.projectsPageSize);
    const totalPages = Math.max(1, Math.ceil(Math.max(projects.length, 1) / pageSize));
    const currentPage = clampPage(page, totalPages);
    const visibleProjects = paginate(projects, currentPage, pageSize);

    const rows: InlineKeyboardButton[][] = visibleProjects.map((project) => {
      const key = this.getProjectKey(project.path);
      const isPinned = pinned.has(project.path.toLowerCase());
      const isSelected = normalizeForCompare(state.selectedProjectPath) === normalizeForCompare(project.path);
      const suffix = project.threadCount > 0 ? ` (${project.threadCount})` : "";
      return [
        {
          callback_data: `project:${key}`,
          text: `${isSelected ? "✓" : ""}${isPinned ? "📌" : ""} ${truncateLabel(project.name, 28)}${suffix}`
        }
      ];
    });

    if (totalPages > 1) rows.push(buildProjectsPagerRow(currentPage, totalPages, lang));
    rows.push([button("ui:project-name", lang === "ru" ? "＋ Создать проект" : "＋ Create project")]);
    rows.push([
      { callback_data: "search", text: t(lang, "search") },
      { callback_data: "menu", text: t(lang, "back") }
    ]);

    const text = [
      "📁 " + t(lang, "projects"),
      "",
      t(lang, "page", { current: currentPage + 1, total: totalPages }),
      t(lang, "projects.hint")
    ].join("\n");

    await this.sendOrEditMessage(chatId, text, {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async resolveProject(chatId: number, key: string): Promise<string | null> {
    if (!this.pathByProjectKey.has(key)) {
      const state = await this.store.getChatState(chatId);
      for (const project of await this.sessions.listProjects(this.config.projectsRoot, state.createdProjectPaths)) {
        this.getProjectKey(project.path);
      }
    }
    const candidate = this.pathByProjectKey.get(key);
    return candidate && isSameOrParentPath(this.config.projectsRoot, candidate) ? candidate : null;
  }

  private async renderThreads(chatId: number, projectKey: string, page: number, messageId?: number): Promise<void> {
    const projectPath = await this.resolveProject(chatId, projectKey);
    if (!projectPath) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Проект не найден. Обнови список проектов.", "Project was not found. Refresh the list and try again."));
      return;
    }

    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const favoriteThreadIds = new Set(state.favoriteThreadIds);
    const threads = await this.sessions.getThreadsForProject(projectPath);
    const pageSize = Math.min(5, this.config.threadsPageSize);
    const totalPages = Math.max(1, Math.ceil(Math.max(threads.length, 1) / pageSize));
    const currentPage = clampPage(page, totalPages);
    const visibleThreads = paginate(threads, currentPage, pageSize);

    const rows: InlineKeyboardButton[][] = visibleThreads.map((thread) => [
      {
        callback_data: `thread:${thread.id}`,
        text: `${state.selectedThreadId === thread.id ? "✓" : ""}${favoriteThreadIds.has(thread.id) ? "★" : ""} ${truncateLabel(thread.title, 43)}`
      }
    ]);

    if (threads.length === 0) {
      rows.push([{ callback_data: "newchat", text: t(lang, "new.chat") }]);
      rows.push([
        { callback_data: `project:${projectKey}`, text: t(lang, "project") },
        { callback_data: "menu", text: t(lang, "back") }
      ]);
      await this.sendOrEditMessage(
        chatId,
        t(lang, "projects.empty", { path: path.basename(projectPath) || projectPath }),
        {
          messageId,
          reply_markup: {
            inline_keyboard: rows
          }
        }
      );
      return;
    }

    if (totalPages > 1) rows.push(buildThreadsPagerRow(projectKey, currentPage, totalPages, lang));
    rows.push([
      { callback_data: "newchat", text: t(lang, "new.chat") },
      { callback_data: "menu", text: t(lang, "back") }
    ]);

    await this.sendOrEditMessage(
      chatId,
      `💬 ${t(lang, "chats")} · ${path.basename(projectPath) || projectPath}\n${t(lang, "page", { current: currentPage + 1, total: totalPages })}`,
      {
        messageId,
        reply_markup: {
          inline_keyboard: rows
        }
      }
    );
  }

  private async resetChatState(chatId: number, notice: string): Promise<void> {
    await this.interactive.get(chatId)?.stop();
    const activeCliRun = this.activeCliRunsByChatId.get(chatId);
    if (activeCliRun) {
      activeCliRun.run.interrupt();
      this.activeCliRunsByChatId.delete(chatId);
    }

    await this.stopTailer(chatId);
    await this.store.clearSelection(chatId);
    await this.renderMainMenu(chatId, undefined, notice);
  }

  private async restoreTailers(): Promise<void> {
    const chatIds = await this.store.listChatIds();
    for (const chatId of chatIds) {
      if (chatId <= 0 || (this.config.allowedTelegramUserId !== null && chatId !== this.config.allowedTelegramUserId)) continue;
      if (this.config.allowedTelegramUserId === null) {
        const username = await this.bot.privateUsername(chatId).catch(() => null);
        if (!username || !this.isAuthorized({ id: chatId, username })) continue;
      }
      const state = await this.store.getChatState(chatId);
      if (state.selectedProjectPath && !isSameOrParentPath(this.config.projectsRoot, state.selectedProjectPath)) {
        await this.store.clearSelection(chatId);
        continue;
      }
      if (!state.selectedThreadId) {
        continue;
      }

      const thread = await this.sessions.getThread(state.selectedThreadId);
      if (!thread?.cwd || !isSameOrParentPath(this.config.projectsRoot, thread.cwd)) {
        await this.store.clearSelection(chatId);
        continue;
      }

      await this.startTailer(chatId, thread);
    }
  }

  private async saveTelegramAttachment(message: Message, projectPath: string): Promise<SavedTelegramAttachment> {
    const uploadsDirectory = path.join(projectPath, this.config.uploadsRelativeDir);
    await fs.mkdir(uploadsDirectory, { recursive: true });

    let fileId: string;
    let fileName: string;
    let kind: SavedTelegramAttachment["kind"];

    if (message.document) {
      fileId = message.document.file_id;
      fileName = sanitizeFileName(message.document.file_name || `document-${Date.now()}`);
      kind = "document";
    } else if (message.photo?.length) {
      const photo = message.photo[message.photo.length - 1];
      fileId = photo.file_id;
      fileName = `photo-${Date.now()}.jpg`;
      kind = "photo";
    } else if (message.voice) {
      fileId = message.voice.file_id;
      fileName = `voice-${Date.now()}${extensionForVoiceMimeType(message.voice.mime_type)}`;
      kind = "voice";
    } else {
      throw new Error("Unsupported attachment type.");
    }

    const link = await this.bot.getFileLink(fileId);
    const response = await fetch(link);
    if (!response.ok) {
      throw new Error(`Failed to download Telegram file: HTTP ${response.status}`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const targetPath = path.join(uploadsDirectory, `${timestampForFileName()}-${fileName}`);
    await fs.writeFile(targetPath, buffer);

    return {
      filePath: targetPath,
      kind,
      originalName: fileName
    };
  }

  private async activateCreatedProject(chatId: number, directory: string, messageId?: number): Promise<void> {
    await this.store.setSelectedProject(chatId, directory, true);
    await this.stopTailer(chatId);
    await this.renderMainMenu(chatId, messageId, await this.localized(chatId, "Проект создан", "Project created"));
  }

  private async selectProject(chatId: number, projectKey: string, messageId?: number): Promise<void> {
    const projectPath = await this.resolveProject(chatId, projectKey);
    if (!projectPath) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Проект не найден. Обнови список проектов.", "Project was not found. Refresh the list and try again."));
      return;
    }

    if (this.isBusy(chatId)) return this.panel.open(chatId, "ui:task", messageId);
    await this.store.setSelectedProject(chatId, projectPath);
    await this.stopTailer(chatId);
    await this.renderThreads(chatId, projectKey, 0, messageId);
  }

  private async selectThread(chatId: number, threadId: string): Promise<void> {
    const thread = await this.sessions.getThread(threadId);
    if (!thread?.cwd || !isSameOrParentPath(this.config.projectsRoot, thread.cwd)) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Чат не найден. Обнови список.", "Codex chat not found. Refresh and try again."));
      return;
    }

    if (this.isBusy(chatId)) return this.panel.open(chatId, "ui:task");
    await this.store.setSelectedThread(chatId, thread.id, thread.cwd);
    await this.stopTailer(chatId);
    await this.startTailer(chatId, thread);
    await this.renderMainMenu(chatId);
  }

  private async sendLastReply(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Сначала выбери чат.", "No chat is selected yet."));
      return;
    }

    const thread = await this.sessions.getThread(state.selectedThreadId);
    if (!thread?.cwd || !isSameOrParentPath(this.config.projectsRoot, thread.cwd) || !thread.lastAssistantMessage) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "В выбранном чате пока нет ответа Codex.", "No assistant reply was found for the selected chat."));
      return;
    }

    await this.sendAssistantMessage(chatId, thread.lastAssistantMessage.text, thread.cwd || state.selectedProjectPath);
  }

  private async sendStatus(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const thread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const ipcReady = await this.ipcClient
      .connect()
      .then(() => true)
      .catch(() => false);

    const lines = [
      `<b>${escapeHtml(t(lang, "status"))}</b>`,
      "",
      `Codex Desktop: ${ipcReady ? "🟢" : "⚪"} ${lang === "ru" ? (ipcReady ? "подключён" : "недоступен") : (ipcReady ? "connected" : "unavailable")}`,
      escapeHtml(t(lang, this.isBusy(chatId) ? "card.busy" : "card.ready")),
      "",
      `💬 ${escapeHtml(thread?.title || t(lang, "chat.none"))}`,
      `${t(lang, "notify")}: ${notificationModeLabel(lang, state.notificationMode)}`,
      `${t(lang, "profile")}: ${state.effort ?? profileLabel(lang, state.profileId)}`,
      `Codex · ${escapeHtml(state.model || "default")} · ${state.execution}`
    ];
    await this.sendOrEditMessage(chatId, lines.join("\n"), {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[
        { callback_data: "details", text: t(lang, "details") },
        { callback_data: "menu", text: t(lang, "menu") }
      ]] }
    });
  }

  private async sendWhere(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const thread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;

    const projectPath = thread?.cwd || state.selectedProjectPath;
    const projectName = projectPath ? path.basename(projectPath) || projectPath : t(lang, "project.none");
    await this.sendOrEditMessage(chatId, [
      `<b>${escapeHtml(t(lang, "card.title"))}</b>`, "",
      `📁 <b>${escapeHtml(projectName)}</b>`,
      `💬 ${escapeHtml(thread?.title || t(lang, "chat.none"))}`, "",
      escapeHtml(t(lang, thread ? "card.hint" : projectPath ? "card.new" : "card.choose"))
    ].join("\n"), {
      messageId,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[
        { callback_data: "details", text: t(lang, "details") },
        { callback_data: "menu", text: t(lang, "menu") }
      ]] }
    });
  }

  private async sendDetails(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const thread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const fields = [
      [t(lang, "project"), thread?.cwd || state.selectedProjectPath || "—"],
      ["Thread ID", thread?.id || "—"],
      [t(lang, "transport"), state.execution === "cli" ? "CLI" :
        state.execution === "auto" && thread?.transportKind === "ipc" ? "Desktop IPC → App Server" : "App Server"],
      [lang === "ru" ? "Файл сессии" : "Session file", thread?.sessionFilePath || "—"],
      [lang === "ru" ? "Корень проектов" : "Projects root", this.config.projectsRoot],
      ["Codex home", this.config.codexHome],
      ["Codex CLI", this.config.codexCliPath],
      ["IPC", this.config.codexIpcPipe]
    ];
    const body = fields.map(([label, value]) => `<b>${escapeHtml(label)}</b>\n<code>${escapeHtml(value)}</code>`).join("\n\n");
    await this.sendOrEditMessage(chatId, `<b>${escapeHtml(t(lang, "card.details"))}</b>\n\n${body}`, {
      messageId,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[
        { callback_data: "where", text: t(lang, "back") },
        { callback_data: "menu", text: t(lang, "menu") }
      ]] }
    });
  }

  private async sendUsage(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const current = await withServer(this.config.codexCliPath, this.config.projectsRoot, async server =>
      liveUsage((await server.call("account/rateLimits/read", {}, 8000)).rateLimits),
      this.config.codexWindowsSandbox
    ).catch(() => null);
    const snapshot = current ?? await this.usageReader.getLatestSnapshot();

    if (!snapshot) {
      await this.bot.sendMessage(chatId, t(lang, "balance.none"));
      return;
    }

    const lines = [
      t(lang, "balance.title"),
      snapshot.planType ? t(lang, "balance.plan", { plan: snapshot.planType }) : t(lang, "balance.plan", { plan: t(lang, "usage.plan.unknown") }),
      snapshot.primary
        ? t(lang, "balance.window", {
            label: usageWindowLabel(lang, snapshot.primary.windowMinutes),
            used: roundPercent(snapshot.primary.usedPercent),
            reset: formatResetTime(snapshot.primary.resetsAt, lang)
          })
        : null,
      snapshot.secondary
        ? t(lang, "balance.window", {
            label: usageWindowLabel(lang, snapshot.secondary.windowMinutes),
            used: roundPercent(snapshot.secondary.usedPercent),
            reset: formatResetTime(snapshot.secondary.resetsAt, lang)
          })
        : null,
      t(lang, "balance.updated", { time: formatUpdatedTime(snapshot.capturedAt, lang) })
    ]
      .filter(Boolean)
      .join("\n");

    await this.bot.sendMessage(chatId, lines);
  }

  private async sendAssistantMessage(chatId: number, text: string, projectPath: string | null, title?: string): Promise<void> {
    const display = mapOutsideCodeFences(text, line => replaceCodexFileCitations(line, citation => {
      const filePath = normalizeLocalFileCandidate(citation.filePath);
      return filePath ? path.basename(filePath) : citation.markup;
    }));
    await this.sendLongMessage(chatId, display, title);

    const attachments = await this.resolveOutgoingAttachments(text, projectPath);
    for (const attachment of attachments) {
      await this.sendOutgoingAttachment(chatId, attachment);
    }
  }

  private async resolveOutgoingAttachments(text: string, projectPath: string | null): Promise<OutgoingTelegramAttachment[]> {
    if (!projectPath) {
      return [];
    }

    const result: OutgoingTelegramAttachment[] = [];
    const seen = new Set<string>();
    const realRoot = await fs.realpath(projectPath).catch(() => null);
    if (!realRoot) return [];

    for (const candidate of extractOutgoingFileCandidates(text)) {
      const filePath = normalizeLocalFileCandidate(candidate.filePath);
      if (!filePath || !isSameOrParentPath(projectPath, filePath)) {
        continue;
      }

      try {
        const realFile = await fs.realpath(filePath);
        const key = normalizePath(realFile);
        if (seen.has(key) || !isSameOrParentPath(realRoot, realFile) ||
            [filePath, realFile].some(file => /^\.env(?:\.|$)/i.test(path.basename(file)))) continue;
        if (!(await fs.stat(realFile)).isFile()) continue;
        seen.add(key);
        result.push({ filePath: realFile, kindHint: candidate.kindHint });
      } catch {
        // The referenced file may no longer be present.
      }
    }

    return result;
  }

  private async sendOutgoingAttachment(chatId: number, attachment: OutgoingTelegramAttachment): Promise<void> {
    const kind = resolveOutgoingAttachmentKind(attachment);
    const caption = truncateCaption(path.basename(attachment.filePath));

    try {
      if (kind === "photo") {
        try {
          await this.bot.sendPhoto(chatId, attachment.filePath, { caption });
          return;
        } catch {
          await this.bot.sendDocument(chatId, attachment.filePath, { caption });
          return;
        }
      }

      if (kind === "voice") {
        try {
          await this.bot.sendVoice(chatId, attachment.filePath, { caption });
          return;
        } catch {
          await this.bot.sendDocument(chatId, attachment.filePath, { caption });
          return;
        }
      }

      await this.bot.sendDocument(chatId, attachment.filePath, { caption });
    } catch (error) {
      await this.bot.sendMessage(chatId, `Could not upload ${path.basename(attachment.filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sendLongMessage(chatId: number, text: string, title?: string, markdown = true): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const heading = title || t(state.language, "reply.title");
    const pages = formatReplyPages(text, state.replySize, markdown);
    if (pages.length === 1) {
      await this.bot.sendMessage(chatId, `<b>${escapeHtml(heading)}</b>\n\n${pages[0]}`, {
        parse_mode: "HTML", link_preview_options: { is_disabled: true }
      });
      return;
    }
    const reply = await this.replyPages.save(chatId, heading, pages);
    const view = this.replyPageView(reply, 0, state.language);
    await this.bot.sendMessage(chatId, view.text, view.options);
  }

  private replyPageView(reply: SavedReplyPages, page: number, language: LanguageCode): { text: string; options: SendMessageOptions } {
    const navigation: InlineKeyboardButton[] = [];
    if (page > 0) navigation.push({ callback_data: `reply:${reply.id}:${page - 1}`, text: "←" });
    navigation.push({ callback_data: "noop", text: `${page + 1} / ${reply.pages.length}` });
    if (page + 1 < reply.pages.length) navigation.push({ callback_data: `reply:${reply.id}:${page + 1}`, text: "→" });
    return {
      text: `<b>${escapeHtml(reply.title)} · ${page + 1}/${reply.pages.length}</b>\n\n${reply.pages[page]}`,
      options: {
        parse_mode: "HTML", link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [navigation, [{ callback_data: "reply-menu", text: t(language, "menu") }]] }
      }
    };
  }

  private async handleReplyPage(query: CallbackQuery): Promise<void> {
    if (!query.message) return;
    const chatId = query.message.chat.id;
    const state = await this.store.getChatState(chatId);
    const match = query.data?.match(/^reply:([a-f0-9]{16}):(\d{1,6})$/);
    const reply = match ? await this.replyPages.get(chatId, match[1]) : null;
    const page = match ? Number(match[2]) : -1;
    if (!reply || page < 0 || page >= reply.pages.length) {
      await this.bot.answerCallbackQuery(query.id, { text: t(state.language, "reply.unavailable") });
      return;
    }
    const view = this.replyPageView(reply, page, state.language);
    await this.bot.editMessageText(view.text, {
      ...view.options, chat_id: chatId, message_id: query.message.message_id
    });
    await this.bot.answerCallbackQuery(query.id);
  }

  private async sendOrEditMessage(
    chatId: number,
    text: string,
    options: Omit<SendMessageOptions, "reply_markup"> & {
      messageId?: number;
      reply_markup?: InlineKeyboardMarkup;
    }
  ): Promise<void> {
    if (options.messageId) {
      try {
        await this.bot.editMessageText(text, {
          chat_id: chatId,
          message_id: options.messageId,
          parse_mode: options.parse_mode,
          link_preview_options: options.link_preview_options,
          reply_markup: options.reply_markup
        });
        return;
      } catch {
        // Fall back to sending a fresh message.
      }
    }

    await this.bot.sendMessage(chatId, text, options);
  }

  private async startCliResume(chatId: number, thread: ThreadInfo, prompt: string, imagePaths: string[]): Promise<void> {
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Задача CLI ещё выполняется. Дождись её завершения или нажми «Прервать».", "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt."));
      return;
    }

    const state = await this.store.getChatState(chatId);
    const cwd = thread.cwd || state.selectedProjectPath;
    if (!cwd) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Не удалось найти папку проекта.", "The selected chat has no working directory, so it cannot be resumed."));
      return;
    }

    const run = this.cliBridge.resumeSession({
      cwd,
      images: imagePaths,
      profileId: state.profileId,
      settings: state, model: state.model,
      prompt,
      sessionId: thread.id
    });

    this.activeCliRunsByChatId.set(chatId, {
      started: Date.now(), run,
      threadId: thread.id
    });

    await this.startTailer(chatId, thread);
    void this.watchCliRun(chatId, thread.id, run);
    await this.bot.sendMessage(chatId, `Sent through local Codex CLI: ${thread.title}`);
  }

  private async startNewChat(chatId: number, prompt: string, imagePaths: string[]): Promise<void> {
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Задача CLI ещё выполняется. Дождись её завершения или нажми «Прервать».", "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt."));
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedProjectPath || !isSameOrParentPath(this.config.projectsRoot, state.selectedProjectPath)) {
      await this.bot.sendMessage(chatId, t(state.language, "card.choose"));
      return;
    }

    if (this.interactive.has(chatId)) throw new Error(t(state.language, "card.busy"));
    if (state.execution !== "cli") return this.startInteractive(chatId, { prompt, images: imagePaths }, true);
    const run = this.cliBridge.createSession({
      cwd: state.selectedProjectPath,
      images: imagePaths,
      profileId: state.profileId,
      settings: state, model: state.model,
      prompt
    });

    this.activeCliRunsByChatId.set(chatId, {
      started: Date.now(), run,
      threadId: null
    });

    await this.bot.sendMessage(chatId, `Creating a new Codex chat in ${state.selectedProjectPath}...`);

    try {
      const threadId = await run.threadStarted;
      if (!threadId) {
        throw new Error("Codex CLI did not report a thread id for the new chat.");
      }

      const activeRun = this.activeCliRunsByChatId.get(chatId);
      if (activeRun) {
        activeRun.threadId = threadId;
      }

      await this.sessions.refresh();
      const thread = await this.waitForThread(threadId);
      if (!thread) {
        throw new Error(`The new Codex chat ${threadId} was created, but its session file was not discovered yet.`);
      }

      await this.selectThread(chatId, thread.id);
      void this.watchCliRun(chatId, thread.id, run);
    } catch (error) {
      this.activeCliRunsByChatId.delete(chatId);
      throw error;
    }
  }

  private async startTailer(chatId: number, thread: ThreadInfo): Promise<void> {
    if (!thread.sessionFilePath || !thread.cwd || !isSameOrParentPath(this.config.projectsRoot, thread.cwd) || this.interactive.has(chatId)) {
      return;
    }

    await this.stopTailer(chatId);

    const delivered = this.deliveredFingerprintsByChatId.get(chatId) ?? new Set<string>();
    this.deliveredFingerprintsByChatId.set(chatId, delivered);
    if (thread.lastAssistantMessage) {
      delivered.add(thread.lastAssistantMessage.fingerprint);
    }

    const tailer = new SessionFileTailer({
      filePath: thread.sessionFilePath,
      onAssistantMessage: async (message) => {
        const activeState = await this.store.getChatState(chatId);
        if (activeState.selectedThreadId !== thread.id) {
          return;
        }

        const knownFingerprints = this.deliveredFingerprintsByChatId.get(chatId) ?? new Set<string>();
        if (knownFingerprints.has(message.fingerprint)) {
          return;
        }

        knownFingerprints.add(message.fingerprint);
        this.deliveredFingerprintsByChatId.set(chatId, knownFingerprints);

        if (!shouldMirrorMessage(activeState.notificationMode, message)) {
          return;
        }

        const title = t(activeState.language, message.phase === "commentary" ? "reply.commentary" : "reply.title");
        await this.sendAssistantMessage(chatId, message.text, thread.cwd || activeState.selectedProjectPath, title);
      },
      pollIntervalMs: this.config.pollIntervalMs
    });

    await tailer.start();
    this.tailersByChatId.set(chatId, tailer);
  }

  private async stopTailer(chatId: number): Promise<void> {
    const tailer = this.tailersByChatId.get(chatId);
    if (!tailer) {
      return;
    }

    tailer.stop();
    this.tailersByChatId.delete(chatId);
  }

  private async toggleFavoriteThread(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Сначала выбери чат.", "Select a chat first."));
      return;
    }

    const favorite = await this.store.toggleFavoriteThread(chatId, state.selectedThreadId);
    await this.renderMainMenu(chatId, messageId, favorite ? t(state.language, "chat.starred") : t(state.language, "chat.unstarred"));
  }

  private async togglePinnedProject(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    if (!state.selectedProjectPath) {
      await this.bot.sendMessage(chatId, await this.localized(chatId, "Сначала выбери проект.", "Select a project first."));
      return;
    }

    const pinned = await this.store.togglePinnedProject(chatId, state.selectedProjectPath);
    await this.renderMainMenu(chatId, messageId, pinned ? t(state.language, "projects.pinned") : t(state.language, "projects.unpinned"));
  }

  private async waitForThread(threadId: string, timeoutMs = 15000): Promise<ThreadInfo | null> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const thread = await this.sessions.getThread(threadId);
      if (thread?.cwd && thread.sessionFilePath) {
        return thread;
      }

      await delay(500);
      await this.sessions.refresh();
    }

    return null;
  }

  private async watchCliRun(chatId: number, threadId: string, run: CodexCliRun): Promise<void> {
    try {
      const result = await run.completed;
      await this.sessions.refresh();

      const activeRun = this.activeCliRunsByChatId.get(chatId);
      if (activeRun && activeRun.threadId === threadId) {
        this.activeCliRunsByChatId.delete(chatId);
      }

      if (result.interrupted) {
        return;
      }

      if (result.exitCode !== 0) {
        const detail = result.errorText || `Codex CLI exited with code ${result.exitCode}.`;
        await this.bot.sendMessage(chatId, `Codex CLI error: ${detail}`);
      }
    } catch (error) {
      this.activeCliRunsByChatId.delete(chatId);
      await this.bot.sendMessage(chatId, `Codex CLI failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private getProjectKey(projectPath: string): string {
    const existing = this.projectKeyByPath.get(projectPath);
    if (existing) {
      return existing;
    }

    const key = crypto.createHash("sha1").update(projectPath.toLowerCase()).digest("hex").slice(0, 10);
    this.projectKeyByPath.set(projectPath, key);
    this.pathByProjectKey.set(key, projectPath);
    return key;
  }

  private isAuthorized(from?: User): boolean {
    if (!from) {
      return false;
    }

    if (this.config.allowedTelegramUserId !== null) {
      return from.id === this.config.allowedTelegramUserId;
    }

    if (!from.username) {
      process.stdout.write(
        `[telegram auth] missing username for userId=${from.id}; set ALLOWED_TELEGRAM_USER_ID to allow numeric auth.\n`
      );
      return false;
    }

    if (!this.config.allowedTelegramUsername) {
      return false;
    }

    return (from.username || "").toLowerCase() === this.config.allowedTelegramUsername.toLowerCase();
  }

  private logUnauthorized(from?: User): void {
    process.stdout.write(
      `[telegram auth] unauthorized userId=${from?.id ?? "unknown"} username=${from?.username || "<empty>"}\n`
    );
  }

  private async handleHandlerError(chatId: number | undefined, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    process.stderr.write(`[telegram handler error] ${message}\n`);

    if (!chatId) {
      return;
    }

    try {
      await this.bot.sendMessage(chatId, ("Codex · " + (error instanceof Error ? error.message : String(error))).slice(0, 3900));
    } catch {
      // Ignore secondary Telegram send failures.
    }
  }
}

function buildAttachmentPrompt(
  filePath: string,
  kind: SavedTelegramAttachment["kind"],
  originalName: string,
  caption: string | null,
  voiceTranscription: VoiceTranscriptionResult | null
): string {
  const instruction =
    kind === "photo"
      ? "Use the local image and describe what you see or apply the user's request to it."
      : kind === "voice"
        ? voiceTranscription?.text
          ? "Use the local transcript as the primary content of this Telegram voice message. The original audio file is still available on disk if needed."
          : "This is a Telegram voice message saved as a local audio file. Local transcription did not produce text, so inspect the audio file if needed."
        : "Open the local file directly from disk and use it for the requested task.";

  const lines = [
    caption ? `User note: ${caption}` : "Please inspect the Telegram attachment.",
    `Local file: ${filePath}`,
    `Original file name: ${originalName}`,
    voiceTranscription?.text ? `Local voice transcript: ${voiceTranscription.text}` : null,
    voiceTranscription?.error ? `Local voice transcription error: ${voiceTranscription.error}` : null,
    voiceTranscription ? `Local voice transcription elapsed: ${voiceTranscription.elapsedMs} ms` : null,
    instruction
  ].filter(Boolean);

  return lines.join("\n");
}

function buildProjectsPagerRow(page: number, totalPages: number, language: LanguageCode): InlineKeyboardButton[] {
  const row: InlineKeyboardButton[] = [];

  if (page > 0) {
    row.push({ callback_data: `projects:${page - 1}`, text: language === "ru" ? "< Назад" : "< Prev" });
  }

  row.push({ callback_data: "noop", text: `${page + 1}/${totalPages}` });

  if (page + 1 < totalPages) {
    row.push({ callback_data: `projects:${page + 1}`, text: language === "ru" ? "Далее >" : "Next >" });
  }

  return row;
}

function buildThreadsPagerRow(projectKey: string, page: number, totalPages: number, language: LanguageCode): InlineKeyboardButton[] {
  const row: InlineKeyboardButton[] = [];

  if (page > 0) {
    row.push({ callback_data: `threads:${projectKey}:${page - 1}`, text: language === "ru" ? "< Назад" : "< Prev" });
  }

  row.push({ callback_data: "noop", text: `${page + 1}/${totalPages}` });

  if (page + 1 < totalPages) {
    row.push({ callback_data: `threads:${projectKey}:${page + 1}`, text: language === "ru" ? "Далее >" : "Next >" });
  }

  return row;
}

function clampPage(page: number, totalPages: number): number {
  if (!Number.isFinite(page) || page < 0) {
    return 0;
  }

  return Math.min(page, totalPages - 1);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extensionForVoiceMimeType(mimeType: string | undefined): string {
  if (mimeType?.toLowerCase().includes("mpeg")) {
    return ".mp3";
  }

  return ".ogg";
}

function extractOutgoingFileCandidates(text: string): OutgoingTelegramAttachment[] {
  const candidates: OutgoingTelegramAttachment[] = [];

  mapOutsideCodeFences(text, original => {
    const line = replaceCodexFileCitations(original, citation => {
      if (citation.purpose === "output") {
        candidates.push({ filePath: citation.filePath, kindHint: "auto" });
      }
      return "";
    });
    for (const candidate of extractMarkdownFileCandidates(line)) {
      candidates.push(candidate);
    }

    const explicit = extractExplicitTelegramAttachmentCandidate(line);
    if (explicit) {
      candidates.push(explicit);
      return original;
    }

    const barePath = extractBareLocalFilePathLine(line);
    if (barePath) {
      candidates.push({
        filePath: barePath,
        kindHint: "auto"
      });
    }
    return original;
  });

  return candidates;
}

function extractBareLocalFilePathLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || /[\t\n\r]/.test(trimmed)) {
    return null;
  }

  const cleaned = stripWrapping(trimmed);
  return looksLikeLocalPath(cleaned) ? cleaned : null;
}

function extractExplicitTelegramAttachmentCandidate(line: string): OutgoingTelegramAttachment | null {
  const match = line.match(
    /^\s*(?:telegram|send\s+to\s+telegram|telegram[-_\s]*(image|photo|file|document|voice)|attachment)\s*:\s*(.+?)\s*$/i
  );
  if (!match) {
    return null;
  }

  const rawKind = (match[1] || "").toLowerCase();
  const kindHint =
    rawKind === "image" || rawKind === "photo"
      ? "photo"
      : rawKind === "voice"
        ? "voice"
        : rawKind === "file" || rawKind === "document"
          ? "document"
          : "auto";

  return {
    filePath: match[2],
    kindHint
  };
}

function extractMarkdownFileCandidates(line: string): OutgoingTelegramAttachment[] {
  const result: OutgoingTelegramAttachment[] = [];
  const markdownLinkPattern = /(!?)\[[^\]]*]\(([^)\r\n]+)\)/g;

  for (const match of line.matchAll(markdownLinkPattern)) {
    const target = stripMarkdownLinkTitle(match[2]);
    if (!looksLikeLocalPath(stripWrapping(target))) {
      continue;
    }

    result.push({
      filePath: target,
      kindHint: match[1] === "!" ? "photo" : "auto"
    });
  }

  return result;
}

interface CodexFileCitation {
  filePath: string;
  purpose?: string;
  markup: string;
}

function replaceCodexFileCitations(line: string, replace: (citation: CodexFileCitation) => string): string {
  const syntax = /(`+)[^`\r\n]+\1|(?<!\\):codex-file-citation\{[ \t]*((?:[a-z][\w-]*[ \t]*=[ \t]*"(?:\\.|[^"\\\r\n])*"[ \t]*)+)\}/gi;
  return line.replace(syntax, (markup, codeFence: string | undefined, attributes: string | undefined) => {
    if (codeFence || !attributes) return markup;
    const values = new Map<string, string>();
    for (const match of attributes.matchAll(/([a-z][\w-]*)[ \t]*=[ \t]*"((?:\\.|[^"\\\r\n])*)"/gi)) {
      if (values.has(match[1])) return markup;
      values.set(match[1], match[2].replace(/\\([\\"])/g, "$1"));
    }
    const filePath = values.get("path");
    return filePath ? replace({ filePath, purpose: values.get("purpose"), markup }) : markup;
  });
}

function mapOutsideCodeFences(text: string, map: (line: string) => string): string {
  let fence: string | undefined;
  return text.split(/(\r?\n)/).map((line, index) => {
    if (index % 2 !== 0) return line;
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      return line;
    }
    if (marker) {
      fence = marker[1];
      return line;
    }
    return map(line);
  }).join("");
}

function looksLikeLocalPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value) || /^file:/i.test(value);
}

function normalizeLocalFileCandidate(value: string): string | null {
  let cleaned = stripWrapping(value.trim());
  if (!cleaned) {
    return null;
  }

  if (/^file:/i.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      return null;
    }
  } else {
    try {
      cleaned = decodeURI(cleaned);
    } catch {
      // Keep the original path if it was not URI-encoded.
    }
  }

  if (!looksLikeLocalPath(cleaned) || !path.isAbsolute(cleaned)) {
    return null;
  }

  return path.resolve(cleaned);
}

function resolveOutgoingAttachmentKind(attachment: OutgoingTelegramAttachment): "document" | "photo" | "voice" {
  if (attachment.kindHint === "photo" || attachment.kindHint === "voice" || attachment.kindHint === "document") {
    return attachment.kindHint;
  }

  if (isTelegramPhotoPath(attachment.filePath)) {
    return "photo";
  }

  if (isTelegramVoicePath(attachment.filePath)) {
    return "voice";
  }

  return "document";
}

function isSupportedInputImagePath(filePath: string): boolean {
  return [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(filePath).toLowerCase());
}

function isTelegramPhotoPath(filePath: string): boolean {
  return [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(filePath).toLowerCase());
}

function isTelegramVoicePath(filePath: string): boolean {
  return [".oga", ".ogg", ".opus"].includes(path.extname(filePath).toLowerCase());
}

function stripMarkdownLinkTitle(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("<")) {
    const closing = trimmed.indexOf(">");
    return closing > 0 ? trimmed.slice(0, closing + 1) : trimmed;
  }

  const titledMatch = trimmed.match(/^(.+?)\s+(?:"[^"]*"|'[^']*')$/);
  return titledMatch ? titledMatch[1] : trimmed;
}

function stripWrapping(value: string): string {
  let result = value.trim();
  if (result.startsWith("<") && result.endsWith(">")) {
    result = result.slice(1, -1).trim();
  }

  if (
    (result.startsWith("\"") && result.endsWith("\"")) ||
    (result.startsWith("'") && result.endsWith("'")) ||
    (result.startsWith("`") && result.endsWith("`"))
  ) {
    result = result.slice(1, -1).trim();
  }

  return result;
}

function truncateCaption(value: string, maxLength = 1024): string {
  if (value.length <= maxLength) {
    return value;
  }

  return Array.from(value).slice(0, maxLength - 1).join("").trim() + "…";
}

function normalizeForCompare(value: string | null | undefined): string {
  return (value || "").trim().toLowerCase();
}

function normalizeLanguageCode(value: string): LanguageCode {
  return value === "en" ? "en" : "ru";
}

function normalizeNotificationMode(value: string): NotificationMode {
  return value === "final" || value === "mute" ? value : "all";
}

function normalizeProfileId(value: string): ProfileId {
  return value === "fast" || value === "deep" ? value : "default";
}

function paginate<T>(items: T[], page: number, pageSize: number): T[] {
  const start = page * pageSize;
  return items.slice(start, start + pageSize);
}

function prioritizeProjects<T extends { path: string }>(items: T[], pinnedPaths: Set<string>): T[] {
  const pinned: T[] = [];
  const regular: T[] = [];

  for (const item of items) {
    if (pinnedPaths.has(item.path.toLowerCase())) {
      pinned.push(item);
      continue;
    }

    regular.push(item);
  }

  return [...pinned, ...regular];
}

function sanitizeFileName(fileName: string): string {
  const normalized = fileName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
  return normalized || `file-${Date.now()}`;
}

function roundPercent(value: number): string {
  return String(Math.round(value));
}

function formatResetTime(value: string, language: LanguageCode): string {
  const date = new Date(value);
  const now = new Date();
  const locale = language === "ru" ? "ru-RU" : "en-US";
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  return date.toLocaleString(locale, {
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    month: "2-digit"
  });
}

function formatUpdatedTime(value: string, language: LanguageCode): string {
  const date = new Date(value);
  const locale = language === "ru" ? "ru-RU" : "en-US";
  return date.toLocaleString(locale, {
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    month: "2-digit"
  });
}

function shouldMirrorMessage(mode: NotificationMode, message: AssistantMessage): boolean {
  if (mode === "mute") {
    return false;
  }

  if (mode === "final") {
    return message.phase === "final" || message.phase === "unknown";
  }

  return true;
}

function timestampForFileName(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function truncateLabel(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 3).trim()}...`;
}

import crypto from "node:crypto";
import path from "node:path";
import { AppServer, CatalogEntry, ChatRecord, CodexModel, withServer } from "./app-server";
import { TelegramBotStore } from "./bot-store";
import { AppConfig } from "./config";
import { InteractiveTask, Task, localOptions } from "./interactive";
import { t } from "./i18n";
import { escapeHtml } from "./message-format";
import { isSameOrParentPath } from "./path-utils";
import { createProjectFolder, listProjectFolders, validProjectName } from "./project-folders";
import { InlineKeyboardButton } from "./telegram-api";
import { PendingActionState, PersistedChatState } from "./types";
import { extensions, gitReport, visibleHistory } from "./workspace";

type Rows = InlineKeyboardButton[][];
type State = PersistedChatState;
type Option = { name: string; select: (messageId?: number) => Promise<void> };
interface ChoiceList {
  chatId: number;
  thread: string | null;
  project: string | null;
  title: string;
  back: string;
  entries: Option[];
  pending?: PendingActionState;
}
interface Controls {
  config: AppConfig;
  store: TelegramBotStore;
  screen: (chat: number, messageId: number | undefined, html: string, rows: Rows) => Promise<void>;
  report: (chat: number, title: string, text: string) => Promise<void>;
  task: (chat: number) => InteractiveTask | undefined;
  stopAction: (chat: number, threadId: string | null) => string;
  busy: (chat: number) => boolean;
  start: (chat: number, task: Task) => Promise<void>;
  select: (chat: number, id: string | null) => Promise<void>;
  projectCreated: (chat: number, directory: string, messageId?: number) => Promise<void>;
  home: (chat: number, messageId?: number, notice?: string) => Promise<void>;
}
export function button(data: string, text: string): InlineKeyboardButton {
  return { callback_data: data, text };
}
const b = button;
const MAX_CHOICES = 40;

// Search only opens screens. Actions that change a thread still require their normal confirmation.
const destinations = [
  ["project-name", "Создать новый проект и выбрать папку", "Create a new project and choose a folder"],
  ["library", "Недавние, избранное и поиск", "Recents, favorites and search"],
  ["archive", "Архив и восстановление", "Archive and restore"],
  ["sections", "Разделы чатов", "Chat sections"],
  ["chat", "История и поиск сообщений", "History and message search"],
  ["manage", "Переименовать, ответвить, сжать или архивировать чат", "Rename, fork, compact or archive chat"],
  ["goal", "Цель чата и бюджет токенов", "Goal and token budget"],
  ["task", "Ход работы, изменения и остановка", "Task progress, changes and stop"],
  ["project", "Проект, план и закрепление", "Project, plan and pin"],
  ["git", "Git, коммиты, ветки и изменения", "Git, commits, branches and diff"],
  ["review", "Ревью кода", "Code review"],
  ["engine", "Модель, глубина рассуждения, профиль и скорость", "Model, reasoning, profile and speed"],
  ["access", "Доступ, чтение и правки файлов", "Access, permissions and editing"],
  ["web", "Веб-поиск в интернете", "Web search"],
  ["route", "Режим выполнения, Desktop, App Server и CLI", "Run mode, Desktop, App Server and CLI"],
  ["display", "Язык, уведомления и размер ответа", "Language, notifications and reply size"],
  ["extensions", "Навыки, приложения, плагины, MCP и обработчики", "Skills, apps, plugins, MCP and hooks"],
  ["info", "Лимиты, статус, пути и помощь", "Usage, limits, status, paths and help"]
];

export class ControlPanel {
  private choices = new Map<string, ChoiceList>();
  constructor(private ui: Controls) {}

  private connect<T>(state: State, run: (server: AppServer) => Promise<T>): Promise<T> {
    return withServer(this.ui.config.codexCliPath, state.selectedProjectPath || this.ui.config.projectsRoot, run, this.ui.config.codexWindowsSandbox);
  }

  async chooser(chat: number, state: State, messageId: number | undefined, title: string, back: string, entries: Option[], pending?: PendingActionState) {
    const id = crypto.randomBytes(7).toString("hex");
    this.choices.set(id, { chatId: chat, thread: state.selectedThreadId, project: state.selectedProjectPath, title, back, entries, pending });
    if (this.choices.size > MAX_CHOICES) this.choices.delete(this.choices.keys().next().value!);
    await this.list(chat, state, messageId, id, "p", 0);
  }

  private async list(chat: number, state: State, messageId: number | undefined, id: string, type: string, index: number) {
    const list = this.choices.get(id);
    const ru = state.language === "ru";
    if (!list || list.chatId !== chat || list.thread !== state.selectedThreadId || list.project !== state.selectedProjectPath ||
        (list.pending && (state.pendingAction?.type !== list.pending.type ||
          state.pendingAction.createdAt !== list.pending.createdAt || state.pendingAction.value !== list.pending.value)) ||
        !Number.isSafeInteger(index) || index < 0 || !["p", "s"].includes(type)) {
      return this.ui.home(chat, messageId, ru ? "Открой список заново." : "Reopen this list.");
    }
    const { entries, title, back } = list;
    if (!list.pending && state.pendingAction) await this.ui.store.setPendingAction(chat, null);
    if (type === "s") {
      const entry = entries[index];
      if (!entry) return this.ui.home(chat, messageId);
      this.choices.delete(id);
      return entry.select(messageId);
    }
    const pages = Math.max(1, Math.ceil(entries.length / 5));
    const page = Math.min(index, pages - 1);
    const start = page * 5;
    const prefix = "ui:list:" + id + ":";
    const rows = entries.slice(start, start + 5).map((entry, n) => [
      b(prefix + "s:" + (start + n), Array.from(entry.name.replace(/\s+/g, " ")).slice(0, 55).join(""))
    ]);
    if (pages > 1) {
      const row = [];
      if (page) row.push(b(prefix + "p:" + (page - 1), "←"));
      row.push(b("noop", (page + 1) + " / " + pages));
      if (page + 1 < pages) row.push(b(prefix + "p:" + (page + 1), "→"));
      rows.push(row);
    }
    rows.push([b(back, "‹ " + t(state.language, "back")), b("menu", t(state.language, "menu"))]);
    await this.ui.screen(chat, messageId, "<b>" + escapeHtml(title) + "</b>" +
      (entries.length ? "" : ru ? "\n\nЗдесь пока пусто." : "\n\nNothing here yet."), rows);
  }

  private async projectParents(chat: number, state: State, parent: string, messageId?: number, error?: string): Promise<void> {
    const ru = state.language === "ru";
    const pending = state.pendingAction;
    if (pending?.type !== "project-parent" || !pending.value) return this.open(chat, "ui:project-name", messageId);
    if (this.ui.busy(chat)) return this.open(chat, "ui:task", messageId);
    const name = pending.value;
    const root = path.resolve(this.ui.config.projectsRoot);
    let children: string[];
    try {
      children = await listProjectFolders(root, parent);
    } catch {
      const unavailable = ru ? "Не удалось открыть папку." : "Could not open this folder.";
      if (parent !== root) return this.projectParents(chat, state, root, messageId, unavailable);
      return this.ui.screen(chat, messageId, escapeHtml(unavailable), [[b("projects:0", t(state.language, "back"))]]);
    }
    const here = path.relative(root, parent) || path.basename(root) || root;
    const title = [error, ru ? "Где создать «" + name + "»?" : "Where should “" + name + "” go?", "📁 " + here].filter(Boolean).join("\n");
    const options: Option[] = [
      { name: ru ? "＋ Создать здесь" : "＋ Create here", select: async mid => {
        if (this.ui.busy(chat)) return this.open(chat, "ui:task", mid);
        let directory: string;
        try {
          directory = await createProjectFolder(root, parent, name);
        } catch (failure) {
          const exists = (failure as NodeJS.ErrnoException).code === "EEXIST";
          const message = exists
            ? (ru ? "Такое имя уже занято. Выбери другую папку или измени название." : "That name is taken. Choose another folder or change the name.")
            : (ru ? "Не удалось создать папку. Выбери другую директорию." : "Could not create the folder. Choose a different directory.");
          return this.projectParents(chat, state, parent, mid, message);
        }
        await this.ui.projectCreated(chat, directory, mid);
      } },
      { name: ru ? "Изменить название" : "Change the name", select: mid => this.open(chat, "ui:project-name", mid) }
    ];
    if (parent !== root) {
      options.push({ name: ru ? "↑ На уровень выше" : "↑ Go up one level",
        select: mid => this.projectParents(chat, state, path.dirname(parent), mid) });
    }
    options.push(...children.map(child => ({
      name: "📁 " + child, select: (mid?: number) => this.projectParents(chat, state, path.join(parent, child), mid)
    })));
    return this.chooser(chat, state, messageId, title, "projects:0", options, pending);
  }

  async input(chat: number, state: State, value: string): Promise<void> {
    const pending = state.pendingAction!;
    if (pending.type === "project-parent") {
      return this.projectParents(chat, state, path.resolve(this.ui.config.projectsRoot));
    }
    if (pending.type === "project-name") {
      if (this.ui.busy(chat)) return this.open(chat, "ui:task");
      if (!validProjectName(value)) {
        const description = state.language === "ru"
          ? "Введи допустимое имя папки Windows. До 100 символов, без слешей и точки в конце."
          : "Enter a valid Windows folder name. Use up to 100 characters, with no slashes or trailing dot.";
        return this.ui.screen(chat, undefined, escapeHtml(description), [[b("projects:0", t(state.language, "back"))]]);
      }
      const updated = await this.ui.store.setPendingAction(chat, "project-parent", value);
      return this.projectParents(chat, updated, path.resolve(this.ui.config.projectsRoot));
    }
    await this.ui.store.setPendingAction(chat, null);
    const threadId = state.selectedThreadId;
    const ru = state.language === "ru";
    if (pending.threadId !== threadId || pending.project !== state.selectedProjectPath) {
      return this.ui.home(chat, undefined, ru ? "Контекст изменился. Повтори действие." : "Selection changed. Try again.");
    }
    if (pending.type === "find-action") {
      const words = value.toLowerCase().replace(/ё/g, "е").split(/\s+/);
      const matches = destinations.filter(entry => {
        const text = entry.join(" ").toLowerCase().replace(/ё/g, "е");
        return words.every(word => text.includes(word));
      });
      return this.chooser(chat, state, undefined, matches.length
        ? (ru ? "Найденные разделы" : "Matching menus")
        : (ru ? "Совпадений нет. Все разделы" : "No match. All menus"), "ui:more",
        (matches.length ? matches : destinations).map(([action, russian, english]) => ({
          name: ru ? russian : english, select: mid => this.open(chat, "ui:" + action, mid)
        })));
    }
    if (pending.type === "review") return this.ui.start(chat, { kind: "review", prompt: "", target: { type: "custom", instructions: value } });
    if (pending.type === "plan") return this.ui.start(chat, { kind: "plan", prompt: value });
    if (pending.type === "skill") {
      const skill = await this.connect(state, async server =>
        (await extensions(server, "skills", state.selectedProjectPath!)).find(s => s.path === pending.value));
      if (!skill?.path) throw new Error(ru ? "Навык недоступен." : "Skill unavailable.");
      return this.ui.start(chat, { prompt: value, skill: { name: skill.name, path: skill.path } });
    }
    if (!threadId) return this.ui.home(chat);
    if (pending.type === "find-message") return this.history(chat, state, value);
    await this.connect(state, async server => {
      switch (pending.type) {
        case "rename":
          await server.call("thread/name/set", { threadId, name: value.slice(0, 100) });
          break;
        case "budget": {
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
            throw new Error(ru ? "Укажи целое число в настройках цели." : "Use a whole number in goal settings.");
          }
          await server.call("thread/goal/set", { threadId, tokenBudget: Number(value) || null, origin: "user" });
          break;
        }
        case "goal":
          await server.call("thread/goal/set", { threadId, objective: value, origin: "user" });
          break;
        case "section": {
          const { section } = await server.call("threadSection/create", { name: value.slice(0, 80) });
          await server.call("thread/section/move", { threadId, sectionId: section.id });
          break;
        }
      }
    });
    if (pending.type === "goal" || pending.type === "budget") return this.open(chat, "ui:goal");
    await this.ui.home(chat, undefined, ru ? "Сохранено" : "Saved");
  }

  private async history(chat: number, state: State, query?: string) {
    const ru = state.language === "ru";
    const turns = await this.connect(state, server => server.list<any>("thread/turns/list",
      { threadId: state.selectedThreadId, itemsView: "full", sortDirection: "desc" }));
    const messages = visibleHistory(turns, ru, query);
    await this.ui.report(chat, query ? (ru ? "Поиск в чате" : "Search results") : (ru ? "История · сначала новые" : "History · newest first"),
      messages || (ru ? "Сообщений не найдено." : "No messages found."));
  }

  async open(chat: number, data: string, messageId?: number): Promise<void> {
    const { store } = this.ui;
    const state = await store.getChatState(chat);
    const lang = state.language;
    const ru = lang === "ru";
    const tr = (r: string, e: string) => ru ? r : e;
    const label = (key: string) => t(lang, key);
    const [, action, param, mode, raw] = data.split(":");
    const screen = (title: string, rows: Rows, back = "ui:more", body = "", mid = messageId) => {
      const nav = [b(back, "‹ " + label("back"))];
      if (back !== "menu") nav.push(b("menu", label("menu")));
      return this.ui.screen(chat, mid, "<b>" + escapeHtml(title) + "</b>" + (body ? "\n\n" + escapeHtml(body) : ""), [...rows, nav]);
    };
    const choose = (title: string, back: string, entries: Option[]) => this.chooser(chat, state, messageId, title, back, entries);
    const save = async (patch: Partial<State>, back = "ui:engine", mid = messageId) => {
      await store.updateChatState(chat, current => Object.assign(current, patch));
      await this.open(chat, back, mid);
    };
    const ask = async (kind: PendingActionState["type"], title: string, back: string, value?: string, mid = messageId) => {
      await store.setPendingAction(chat, kind, value);
      await this.ui.screen(chat, mid, "<b>" + escapeHtml(title) + "</b>",
        [[b("ui:cancel:" + back.replace("ui:", ""), tr("Отмена", "Cancel"))]]);
    };
    const threadId = state.selectedThreadId;
    const cwd = state.selectedProjectPath;
    const title = cwd ? path.basename(cwd) || cwd : "";
    const request = <T = any>(method: string, params: Record<string, unknown> = {}) =>
      this.connect(state, server => server.call<T>(method, params));
    const mark = (yes: boolean, text: string) => (yes ? "✓ " : "") + text;
    const task = this.ui.task(chat);
    if (cwd && !isSameOrParentPath(this.ui.config.projectsRoot, cwd)) {
      await store.clearSelection(chat);
      return this.ui.home(chat, messageId, label("card.choose"));
    }
    if (this.ui.busy(chat) && ["fork", "archive", "rename", "move", "compact", "archiveask", "plan", "review", "uncommitted", "custom"].includes(action)) {
      return this.open(chat, "ui:task", messageId);
    }
    if (action === "cancel") {
      await store.setPendingAction(chat, null);
      return this.open(chat, "ui:" + param, messageId);
    }
    if (action === "list") return this.list(chat, state, messageId, param, mode, Number(raw));
    if (state.pendingAction) await store.setPendingAction(chat, null);
    if (action === "project-name") {
      if (this.ui.busy(chat)) return this.open(chat, "ui:task", messageId);
      await store.setPendingAction(chat, "project-name");
      return this.ui.screen(chat, messageId, tr("Напиши название нового проекта.", "Send the name of the new project."),
        [[b("projects:0", tr("Отмена", "Cancel"))]]);
    }
    if (action === "actions") return ask("find-action",
      tr("Что найти? Например, «модель», «Git» или «уведомления».", "What do you need? Try “model”, “Git” or “notifications”."), "ui:more");
    if (action === "more") {
      return screen(tr("Ещё", "More"), [
        [b("ui:library", tr("Библиотека", "Library")), b("ui:chat", tr("Текущий чат", "Current chat"))],
        [b("ui:project", tr("Проект", "Project")), b("settings", label("settings"))],
        [b("ui:info", tr("Статус и помощь", "Status & help")), b("ui:actions", tr("Найти функцию", "Find a feature"))]
      ], "menu");
    }
    if (action === "library") {
      return screen(tr("Библиотека", "Library"), [
        [b("recents", label("recents")), b("favorites", label("favorites"))],
        [b("search", label("search")), b("ui:archive", tr("Архив", "Archive"))],
        [b("ui:sections", tr("Разделы Codex", "Codex sections")), b("refresh", label("refresh"))]
      ]);
    }
    if (action === "info") {
      return screen(tr("Состояние и помощь", "Status & help"), [
        [b("status", label("status")), b("usage", label("balance"))],
        [b("where", label("where")), b("details", label("details"))],
        [b("ui:help", tr("Как пользоваться", "Quick guide")), b("ui:reset", label("panic"))]
      ]);
    }
    if (action === "help") return screen(tr("Как пользоваться", "Quick guide"), [], "ui:info",
      tr("Выбери проект и чат. Пиши обычным текстом или прикрепи файл. В интерактивном режиме следующее сообщение уточнит текущую задачу.\n\nЕщё → Текущий чат — история, цели и управление.\nЕщё → Проект — Git, ревью и навыки.\nНастройки → Codex — модель, глубина и доступ.\n\n/menu · /find · /last · /history · /settings · /stop · /cancel",
         "Pick a project and chat. Send text or attach a file. In interactive mode, follow-up messages steer the current task.\n\nMore → Current chat for history and goals.\nMore → Project for Git, review and skills.\nSettings → Codex for model, effort and access.\n\n/menu · /last · /history · /settings · /stop · /cancel"));
    if (action === "reset") return screen(tr("Сбросить выбор и остановить локальную задачу?", "Clear selection and stop the local task?"),
      [[b("panic", tr("Да, сбросить", "Reset"))]], "ui:info");
    if (action === "settings") return screen(label("settings"), [
      [b("ui:engine", tr("Codex · модель и доступ", "Codex · model & access"))],
      [b("ui:display", tr("Ответы и язык", "Replies & language"))],
      [b("ui:extensions", tr("Инструменты", "Tools")), b("ui:info", label("status"))]
    ], "ui:more", [state.model || tr("Модель по умолчанию", "Default model"),
      state.effort || label("profile." + state.profileId), label("notify.mode." + state.notificationMode)].join(" · "));
    if (action === "display") return screen(tr("Ответы и язык", "Replies & language"), [
      [b("language", label("language")), b("notify", label("notify"))],
      [b("ui:size", tr("Размер страницы", "Page size") + " · " + state.replySize)]
    ], "settings");
    if (action === "size") return screen(tr("Символов на странице", "Characters per page"),
      [[1000, 1800], [2800, 3500]].map(row => row.map(n => b("ui:setsize:" + n, mark(state.replySize === n, String(n))))), "ui:display");
    if (action === "setsize" && ["1000", "1800", "2800", "3500"].includes(param)) return save({ replySize: Number(param) }, "ui:display");
    if (action === "engine") return screen("Codex", [
      [b("ui:models", tr("Модель", "Model")), b("ui:effort", tr("Глубина", "Reasoning"))],
      [b("ui:tier", tr("Скорость", "Speed")), b("profile", label("profile"))],
      [b("ui:access", tr("Доступ к файлам", "File access")), b("ui:web", tr("Веб-поиск", "Web search"))],
      [b("ui:route", tr("Где выполнять задачи", "Run tasks with"))]
    ], "settings", [state.model || tr("Автовыбор модели", "Automatic model"), state.effort || label("profile." + state.profileId),
      state.tier || tr("Обычная скорость", "Standard speed"),
      state.access === "workspace-write" ? tr("Правки проекта", "Edit project") : tr("Только чтение", "Read only"),
      ({ interactive: "App Server", auto: tr("Авто", "Auto"), cli: "CLI" })[state.execution]].join(" · "));
    if (["models", "effort", "tier"].includes(action)) {
      const models = await this.connect(state, server => server.list<CodexModel>("model/list"));
      if (!models.length) return screen(tr("Нет доступных моделей.", "No models available."), [], "ui:engine");
      const model = models.find(m => m.model === state.model) || models.find(m => m.isDefault) || models[0];
      const standard = tr("По умолчанию", "Default");
      if (action === "models") return choose(tr("Модель Codex", "Codex model"), "ui:engine", [null, ...models].map(m => ({
        name: mark((m?.model ?? null) === state.model, m?.displayName || m?.model || standard),
        select: mid => save({ model: m?.model ?? null, effort: null, tier: null, profileId: "default" }, "ui:engine", mid)
      })));
      if (action === "effort") return choose(tr("Глубина рассуждения", "Reasoning effort"), "ui:engine",
        [null, ...model.supportedReasoningEfforts.map(e => e.reasoningEffort)].map(e => ({
          name: mark(state.effort === e, e || standard),
          select: mid => save({ effort: e, profileId: "default" }, "ui:engine", mid)
        })));
      return choose(tr("Скорость обработки", "Processing speed"), "ui:engine", [null, ...(model.serviceTiers || [])].map(tier => ({
        name: mark(state.tier === (tier?.id ?? null), tier?.name || standard),
        select: mid => save({ tier: tier?.id ?? null }, "ui:engine", mid)
      })));
    }
    if (action === "access") return screen(tr("Доступ локальных задач", "Local task access"), [
      [b("ui:read", mark(state.access === "read-only", tr("Только чтение", "Read only")))],
      [b("ui:write", mark(state.access === "workspace-write", tr("Изменения в проекте", "Edit project")))]
    ], "ui:engine", tr("Выбор действует для следующих задач в боте. Открытый Desktop использует собственные настройки.", "Applies to subsequent bot tasks. Desktop uses its own settings."));
    if (action === "write") return screen(tr("Разрешить изменения в выбранных проектах?", "Allow edits in selected projects?"),
      [[b("ui:writeok", tr("Включить правки", "Enable editing"))]], "ui:access",
      tr("Codex сможет создавать и изменять файлы в рабочих папках. Включится интерактивный режим. Настройка сохраняется, пока ты её не изменишь.",
         "Codex can create and edit files in selected workspaces. This enables interactive mode and persists until changed."));
    if (action === "writeok" || action === "read") return save({ access: action === "read" ? "read-only" : "workspace-write", execution: "interactive" });
    if (action === "route") return screen(tr("Где выполнять задачи", "Run tasks with"), [
      [b("ui:run:auto", mark(state.execution === "auto", tr("Авто", "Auto")))],
      [b("ui:run:interactive", mark(state.execution === "interactive", tr("В боте · App Server", "Interactive · App Server")))],
      [b("ui:run:cli", mark(state.execution === "cli", "Codex CLI"))]
    ], "ui:engine", tr("Авто использует открытый чат Desktop с его настройками. Остальные задачи идут через App Server. Для уточнений и запросов на подтверждение выбери «В боте». CLI — запасной режим без диалога о разрешениях.",
      "Auto uses Desktop settings for open Desktop chats and App Server elsewhere. Choose Interactive for steering and approvals. CLI is a noninteractive fallback."));
    if (action === "run" && (param === "auto" || param === "interactive" || param === "cli")) return save({ execution: param });
    if (action === "web") return screen(tr("Веб-поиск", "Web search"), [
      ["default", tr("По умолчанию", "Default")], ["disabled", tr("Выключен", "Off")], ["cached", tr("По индексу", "Cached")], ["live", tr("В реальном времени", "Live")]
    ].map(([value, name]) => [b("ui:setweb:" + value, mark(state.webSearch === value, name))]), "ui:engine");
    if (action === "setweb" && ["default", "disabled", "cached", "live"].includes(param)) return save({ webSearch: param as State["webSearch"] });
    if (action === "extensions") return screen(tr("Инструменты Codex", "Codex tools"), [
      [b("ui:catalog:skills", tr("Навыки", "Skills")), b("ui:catalog:apps", tr("Приложения", "Apps"))],
      [b("ui:catalog:plugins", tr("Плагины", "Plugins")), b("ui:catalog:mcp", "MCP")],
      [b("ui:catalog:hooks", tr("Обработчики", "Hooks"))]
    ], "settings", tr("Выбери навык для задачи. В остальных разделах показано, что подключено на компьютере.", "Choose a skill for a task. Other lists show local integrations."));
    if (action === "catalog") {
      const entries = await this.connect(state, server => extensions(server, param, cwd || this.ui.config.projectsRoot));
      if (param !== "skills") {
        return this.ui.report(chat, param === "mcp" ? "MCP" : param, entries.map(e => [e.name, e.description].filter(Boolean).join("\n")).join("\n\n") || tr("Пока пусто.", "No entries."));
      }
      return choose(tr("Навыки", "Skills"), "ui:extensions", entries.map(skill => ({
        name: skill.name,
        select: mid => cwd ? ask("skill", skill.name + "\n\n" + (skill.description || "").slice(0, 900) + "\n\n" + tr("Напиши задачу для навыка.", "Send the task for this skill."), "ui:extensions", skill.path, mid)
          : this.ui.home(chat, mid, label("card.choose"))
      })));
    }
    const sources = ["cli", "exec", "appServer", "vscode"];
    const listThreads = async (archive: boolean, sectionId?: string, mid = messageId) => {
      const threads = await this.connect(state, server => server.list<ChatRecord>("thread/list",
        { archived: archive, sourceKinds: sources, sectionId, sortKey: "updated_at" }));
      await this.chooser(chat, state, mid, archive ? tr("Восстановить из архива", "Restore from archive") : label("chats"),
        archive ? "ui:library" : "ui:sections",
        threads.filter(thread => isSameOrParentPath(this.ui.config.projectsRoot, thread.cwd)).map(thread => ({
          name: thread.name || thread.preview || thread.id.slice(0, 8),
          select: async () => {
            if (this.ui.busy(chat)) return this.open(chat, "ui:task");
            if (archive) await request("thread/unarchive", { threadId: thread.id });
            await this.ui.select(chat, thread.id);
          }
        })));
    };
    if (action === "archive") return listThreads(true);
    if (action === "sections" || action === "move") {
      const sections = await this.connect(state, server => server.list<CatalogEntry>("threadSection/list"));
      if (action === "sections") return choose(tr("Разделы Codex", "Codex sections"), "ui:library",
        sections.map(s => ({ name: s.name, select: mid => listThreads(false, s.id, mid) })));
      if (!threadId) return this.ui.home(chat, messageId);
      return choose(tr("Переместить чат", "Move chat"), "ui:manage", [
        { name: tr("＋ Новый раздел", "＋ New section"), select: mid => ask("section", tr("Напиши название раздела.", "Send a section name."), "ui:manage", undefined, mid) },
        ...[...sections, { id: null, name: tr("Убрать из раздела", "Remove from section") }].map(s => ({
          name: s.name, select: async (mid?: number) => {
            await request("thread/section/move", { threadId, sectionId: s.id });
            await this.ui.home(chat, mid, tr("Раздел изменён", "Section updated"));
          }
        }))
      ]);
    }
    if (action === "task") {
      const running = this.ui.busy(chat);
      return screen(tr("Выполнение", "Task"), [
        ...(task ? [[b("ui:task", label("refresh")), b("ui:taskdiff", tr("Изменения", "Changes"))]] : []),
        ...(running || threadId ? [[b(this.ui.stopAction(chat, threadId), label("interrupt"))]] : [])
      ], "ui:chat", task ? [Math.round((Date.now() - task.started) / 1000) + " s", task.activity, task.plan].filter(Boolean).join("\n\n").slice(0, 3300)
        : running ? label("card.busy") : tr("Локальная задача не запущена. Открытый чат Desktop можно прервать отдельно.", "No local task. Desktop turns can be interrupted separately."));
    }
    if (action === "taskdiff") return this.ui.report(chat, tr("Изменения задачи", "Task changes"), task?.diff || tr("Изменений пока нет.", "No changes yet."));
    if (!cwd) return screen(label("card.choose"), [[b("projects:0", label("projects"))]]);
    if (action === "project") return screen("📁 " + title, [
      [b("ui:git", "Git"), b("ui:review", tr("Ревью", "Review"))],
      [b("ui:plan", tr("Составить план", "Plan a task")), b("ui:catalog:skills", tr("Навыки", "Skills"))],
      [b("pinproj", label(state.pinnedProjectPaths.includes(cwd) ? "unpin.project" : "pin.project"))]
    ]);
    if (action === "git") return screen("Git · " + title, [
      [b("ui:gitview:status", label("status")), b("ui:gitview:history", tr("Коммиты", "Commits"))],
      [b("ui:gitview:changes", tr("Сводка", "Summary")), b("ui:gitview:diff", tr("Изменения", "Diff"))],
      [b("ui:gitview:branches", tr("Ветки", "Branches")), b("ui:gitview:worktrees", "Worktrees")]
    ], "ui:project");
    if (action === "gitview") {
      const report = await gitReport(cwd, param).catch(() => tr("Не удалось прочитать Git. Проверь репозиторий или выбери сводку для большого diff.", "Could not read Git. Check the repository or try Summary for a large diff."));
      return this.ui.report(chat, "Git · " + param, report || tr("Изменений нет.", "No changes."));
    }
    if (action === "plan") return ask("plan", tr("Опиши задачу для плана без изменения файлов.", "Describe a task to plan without editing files."), "ui:project");
    if (action === "review") return screen(tr("Ревью", "Review"), [
      [b("ui:uncommitted", tr("Проверить незакоммиченные правки", "Review uncommitted changes"))],
      [b("ui:reviewbranch", tr("Сравнить с веткой", "Base branch")), b("ui:reviewcommit", tr("Коммит", "Commit"))],
      [b("ui:custom", tr("Задать вопрос для ревью", "Custom review"))]
    ], "ui:project", tr("Ревью запускается в текущем чате или создаёт новый, если выбран только проект.", "Review runs in the selected chat or starts a new one if only a project is selected."));
    if (action === "reviewbranch" || action === "reviewcommit") {
      const branch = action === "reviewbranch";
      const result = await gitReport(cwd, branch ? "reviewBranches" : "reviewCommits");
      return choose(branch ? tr("Базовая ветка", "Base branch") : tr("Выбери коммит", "Choose commit"), "ui:review",
        result.split(/\r?\n/).filter(Boolean).map(line => {
          const [sha, ...title] = line.split(" ");
          const target: Task["target"] = branch ? { type: "baseBranch", branch: line } : { type: "commit", sha, title: title.join(" ") };
          return {
            name: branch ? line : sha.slice(0, 8) + " · " + title.join(" "),
            select: () => this.ui.start(chat, { kind: "review", prompt: "", target })
          };
        }));
    }
    if (action === "uncommitted") return this.ui.start(chat, { kind: "review", prompt: "" });
    if (action === "custom") return ask("review", tr("Что проверить в коде?", "What should Codex review?"), "ui:review");
    if (!threadId) return screen(label("chat.none"), [[b("newchat", label("new.chat")), b("ui:library", tr("Библиотека", "Library"))]]);
    if (action === "chat") return screen(tr("Текущий чат", "Current chat"), [
      [b("last", label("last.reply")), b("ui:history", tr("История", "History"))],
      [b("ui:find", tr("Найти сообщение", "Find message")), b("ui:goal", tr("Цель", "Goal"))],
      [b("ui:manage", tr("Управление", "Manage")), b("ui:task", tr("Выполнение", "Task"))]
    ]);
    if (action === "manage") return screen(tr("Управление чатом", "Manage chat"), [
      [b("ui:rename", tr("Переименовать", "Rename")), b("ui:fork", tr("Ответвить", "Fork"))],
      [b("ui:move", tr("В раздел", "Move to section")), b("favthread", label(state.favoriteThreadIds.includes(threadId) ? "unstar.chat" : "star.chat"))],
      [b("ui:compact", tr("Сжать контекст", "Compact context")), b("ui:archiveask", tr("В архив", "Archive"))]
    ], "ui:chat");
    if (action === "history") return this.history(chat, state);
    if (action === "find") return ask("find-message", tr("Введи текст для поиска в чате.", "Send the text to find in this chat."), "ui:chat");
    if (action === "rename") return ask("rename", tr("Напиши новое название чата.", "Send the new chat name."), "ui:manage");
    if (action === "fork") {
      const result = await request("thread/fork", { threadId, excludeTurns: true, ...localOptions(state) });
      return this.ui.select(chat, result.thread.id);
    }
    if (action === "goal") {
      const { goal } = await request("thread/goal/get", { threadId });
      return screen(tr("Цель чата", "Thread goal"), [
        [b("ui:setgoal", goal ? tr("Изменить цель", "Change goal") : tr("Задать цель", "Set goal"))],
        ...(goal ? [[b("ui:budget", tr("Бюджет токенов", "Token budget"))], [b("ui:goalstatus:" + (goal.status === "active" ? "paused" : "active") + ":" + threadId,
          goal.status === "active" ? tr("Пауза", "Pause") : tr("Возобновить", "Resume")),
          b("ui:goalstatus:complete:" + threadId, tr("Завершить", "Complete"))]] : [])
      ], "ui:chat", goal ? [goal.objective.slice(0, 3000), goal.status + " · " + goal.tokensUsed + (goal.tokenBudget ? " / " + goal.tokenBudget : "") + " " + tr("токенов", "tokens")].join("\n\n")
        : tr("Цель не задана.", "No goal yet."));
    }
    if (action === "budget") return ask("budget", tr("Введи лимит токенов для цели. 0 снимает лимит.", "Send the token budget for the goal. 0 removes the limit."), "ui:goal");
    if (action === "setgoal") return ask("goal", tr("Опиши цель этого чата.", "Describe this chat’s objective."), "ui:goal");
    if (action === "goalstatus" && mode === threadId && ["paused", "active", "complete"].includes(param)) {
      await request("thread/goal/set", { threadId, status: param, origin: "user" });
      return this.open(chat, "ui:goal", messageId);
    }
    if (action === "archiveask" || action === "compact") {
      const archiving = action === "archiveask";
      const { thread } = await request("thread/read", { threadId });
      return screen(archiving ? tr("Архивировать этот чат?", "Archive this chat?") : tr("Сжать историю контекста?", "Compact the context?"),
        [[b("ui:confirm:" + (archiving ? "archive" : "compact") + ":" + threadId, tr("Подтвердить", "Confirm"))]],
        "ui:manage", (thread.name || thread.preview || threadId).slice(0, 160) + "\n\n" +
          (archiving ? tr("Связанные дочерние чаты тоже могут попасть в архив.", "Child threads may also be archived.")
            : tr("Codex заменит раннюю часть контекста кратким изложением.", "Codex will summarize earlier context.")));
    }
    if (action === "confirm" && mode === threadId && !this.ui.busy(chat)) {
      if (param === "compact") return this.ui.start(chat, { kind: "compact", prompt: "" });
      if (param === "archive") {
        await request("thread/archive", { threadId });
        return this.ui.select(chat, null);
      }
    }
    await this.ui.home(chat, messageId, tr("Действие устарело или чат занят.", "Action expired or chat busy."));
  }
}

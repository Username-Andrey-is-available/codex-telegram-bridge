import crypto from "node:crypto";
import { AppServer } from "./app-server";
import { PersistedChatState } from "./types";
import { InlineKeyboardButton } from "./telegram-api";

type Params = Record<string, any>;
type Prompt = { prompt: string; images?: string[]; skill?: { name: string; path: string } };
export type Task = Prompt & { kind?: "plan" | "review" | "compact"; target?: Record<string, string | null> };
export interface TaskCallbacks {
  selected: (id: string) => Promise<void>;
  message: (text: string, commentary: boolean) => Promise<void>;
  notice: (text: string, rows?: InlineKeyboardButton[][]) => Promise<void>;
  finished: () => Promise<void>;
}
export function localOptions(state: PersistedChatState) {
  return {
    model: state.model ?? undefined, serviceTier: state.tier ?? undefined,
    sandbox: state.access, approvalPolicy: "on-request", approvalsReviewer: "user",
    config: state.webSearch === "default" ? undefined : { web_search: state.webSearch }
  };
}

function inputs(task: Prompt) {
  return [
    { type: "text", text: task.prompt, text_elements: [] },
    ...(task.images || []).map(path => ({ type: "localImage", path })),
    ...(task.skill ? [{ type: "skill", ...task.skill }] : [])
  ];
}

export class InteractiveTask {
  private threadId: string | null = null;
  private turnId?: string;
  private ended = false;
  private stream = Promise.resolve();
  private question?: { key: string; choices: string[]; free: boolean; finish: (value: string | null) => void };
  private readonly russian: boolean;
  private readonly changes = new Map<string, string>();
  readonly started = Date.now();
  plan = "";
  diff = "";
  activity = "";
  get waitingForText(): boolean { return this.question?.free === true; }
  get activeThread(): string | null { return this.threadId; }

  constructor(private server: AppServer, private state: PersistedChatState, private callbacks: TaskCallbacks) {
    this.russian = state.language === "ru";
    server.onDisconnect = err => this.end(err.message);
    server.onRequest = (method, params) => this.request(method, params);
    server.onEvent = (method, params) => this.event(method, params);
  }

  private tr(ru: string, en: string) { return this.russian ? ru : en; }

  async start(cwd: string, threadId: string | null, task: Task): Promise<void> {
    if (this.ended) return;
    const options = localOptions(this.state);
    if (task.kind === "plan" || task.kind === "review") options.sandbox = "read-only";
    try {
      await this.server.open();
      const session = await this.server.call(threadId ? "thread/resume" : "thread/start", {
        ...options, cwd, ...(threadId ? { threadId, excludeTurns: true } : {})
      });
      if (this.ended) return;
      if (session.thread.status?.type === "active") throw new Error(this.tr("В чате уже идёт задача.", "This chat is busy."));
      this.threadId = session.thread.id;
      const id = session.thread.id;
      await this.callbacks.selected(id);
      if (this.ended) return;
      let result;
      if (task.kind === "compact") {
        result = await this.server.call("thread/compact/start", { threadId: id });
      } else if (task.kind === "review") {
        result = await this.server.call("review/start", { threadId: id, delivery: "inline", target: task.target || { type: "uncommittedChanges" } });
      } else {
        const effort = this.state.effort || ({ default: undefined, fast: "low", deep: "xhigh" })[this.state.profileId];
        const collaborationMode = task.kind === "plan" ? {
          mode: "plan", settings: {
            model: session.model, reasoning_effort: effort ?? session.reasoningEffort ?? null, developer_instructions: null
          }
        } : undefined;
        result = await this.server.call("turn/start", { threadId: id, input: inputs(task), effort, collaborationMode });
      }
      this.turnId = result.turn?.id ?? this.turnId;
    } catch (error) {
      if (this.ended) return;
      this.end();
      throw error;
    }
  }

  async steer(task: Prompt): Promise<void> {
    if (!this.threadId || !this.turnId || this.ended || this.question) {
      throw new Error(this.tr("Дождись запуска или ответь на текущий вопрос.", "Wait for startup or answer the pending question."));
    }
    await this.server.call("turn/steer", { threadId: this.threadId, expectedTurnId: this.turnId, input: inputs(task) });
  }

  async stop(): Promise<void> {
    this.question?.finish(null);
    if (this.ended) return;
    if (!this.turnId || !this.threadId) { this.end(this.tr("Задача остановлена.", "Task interrupted.")); return; }
    await this.server.call("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
  }

  answer(key: string, index: number): boolean {
    const question = this.question;
    if (!question || key !== question.key || !Number.isInteger(index) || index < 0 || index >= question.choices.length) return false;
    question.finish(question.choices[index]);
    return true;
  }

  answerText(text: string): boolean {
    if (!this.question?.free) return false;
    this.question.finish(text);
    return true;
  }

  private async ask(text: string, choices: string[], free: boolean): Promise<string | null> {
    if (this.ended || this.question) return null;
    const key = crypto.randomBytes(10).toString("hex");
    const rows = choices.map((choice, index) => [{ text: choice.slice(0, 60), callback_data: "answer:" + key + ":" + index }]);
    return new Promise(resolve => {
      const finish = (value: string | null) => {
        if (this.question?.key !== key) return;
        clearTimeout(timer);
        this.question = undefined;
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 10 * 60 * 1000);
      this.question = { key, choices, free, finish };
      void this.callbacks.notice(text, rows).catch(() => finish(null));
    });
  }

  private async request(method: string, params: Params) {
    if (this.ended || !this.threadId || params.threadId !== this.threadId || (this.turnId && params.turnId !== this.turnId)) throw new Error("Inactive request");
    if (method === "item/tool/requestUserInput") {
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of params.questions) {
        if (q.isSecret) continue;
        const options = q.options ?? [];
        const body = [q.question, ...options.map((o: Params) => o.label + " — " + o.description),
          this.tr("Выбери вариант или напиши ответ.", "Choose an option or type an answer.")].join("\n\n");
        const response = await this.ask(body.slice(0, 4000), options.map((o: Params) => o.label), true);
        if (!response) break;
        answers[q.id] = { answers: [response] };
      }
      return { answers };
    }
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const file = method.includes("fileChange");
      const action = file ? this.changes.get(params.itemId) : params.command;
      const body = [this.tr("Разрешить действие один раз?", "Allow this action once?"),
        params.reason, params.cwd, action].filter(Boolean).join("\n\n");
      if (!action || body.length > 3900 || params.grantRoot || params.networkApprovalContext || params.additionalPermissions) {
        await this.callbacks.notice(this.tr("Запрос нельзя показать полностью. Действие отклонено.", "The full request cannot be displayed. Action declined."));
        return { decision: "decline" };
      }
      const yes = this.tr("Разрешить один раз", "Allow once");
      const result = await this.ask(body, [yes, this.tr("Отклонить", "Decline")], false);
      return { decision: result === yes ? "accept" : "decline" };
    }
    if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
    throw new Error("Unsupported server request");
  }

  private enqueue(send: () => Promise<void>): void {
    this.stream = this.stream.then(send).catch(() => { console.error("[telegram] task update failed"); });
  }

  private event(method: string, params: Params): void {
    if (this.ended || !this.threadId || params.threadId !== this.threadId) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (turnId && this.turnId && turnId !== this.turnId) return;
    if (method === "turn/started") this.turnId = turnId;
    if (method === "turn/plan/updated") {
      this.plan = params.plan.map((s: Params) => (s.status === "completed" ? "✓ " : s.status === "inProgress" ? "→ " : "· ") + s.step).join("\n");
    }
    if (method === "turn/diff/updated") this.diff = params.diff;
    const item = params.item;
    if (method === "item/started" && item) {
      this.activity = item.type;
      if (item.type === "fileChange") this.changes.set(item.id, (item.changes ?? []).map((c: Params) =>
        [c.kind?.type, c.path, c.kind?.move_path, c.diff].filter(Boolean).join("\n")).join("\n"));
    }
    if (method === "item/completed" && item) {
      if (item.type === "plan" && item.text) this.enqueue(() => this.callbacks.message(item.text, false));
      if (item.type === "agentMessage" && item.text) this.enqueue(() => this.callbacks.message(item.text, item.phase === "commentary"));
      if (item.type === "exitedReviewMode" && item.review) this.enqueue(() => this.callbacks.message(item.review, false));
      if (item.type === "contextCompaction") this.enqueue(() => this.callbacks.notice(this.tr("Контекст сжат.", "Context compacted.")));
    }
    if (method === "turn/completed") {
      const turn = params.turn;
      this.end(turn.status === "failed" ? turn.error?.message || this.tr("Ошибка Codex.", "Codex failed.") :
        turn.status === "interrupted" ? this.tr("Задача остановлена.", "Task interrupted.") : undefined);
    }
  }

  private end(reason?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.question?.finish(null);
    this.server.close();
    if (reason) this.enqueue(() => this.callbacks.notice(reason.slice(0, 3700)));
    this.enqueue(() => this.callbacks.finished());
  }
}

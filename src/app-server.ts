import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { WindowsSandbox } from "./config";

type Params = Record<string, any>;
type Frame = { id?: number | string; result?: any; error?: { message: string }; method?: string; params?: Params };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

export interface CodexModel {
  model: string;
  displayName: string;
  isDefault: boolean;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  serviceTiers: { id: string; name: string }[];
}
export interface CatalogEntry { id: string; name: string; description?: string; path?: string }
export interface ChatRecord { id: string; cwd: string; name: string | null; preview: string; model?: string; reasoningEffort?: string }

// Split off the Telegram environment before starting Codex or a project tool.
export function childEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(BOT_TOKEN|ALLOWED_TELEGRAM_.+|TELEGRAM_BOT_TOKEN)$/i.test(key)) delete env[key];
  }
  return env;
}

export function windowsSandboxArgs(sandbox?: WindowsSandbox): string[] {
  return sandbox ? ["-c", "windows.sandbox=" + JSON.stringify(sandbox)] : [];
}

/** One private stdio connection. Never exposes a listening port or an arbitrary RPC endpoint. */
export class AppServer {
  private child?: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private closed = false;
  onEvent?: (method: string, params: Params) => void;
  onRequest?: (method: string, params: Params) => Promise<unknown>;
  onDisconnect?: (error: Error) => void;

  constructor(
    private readonly executable: string,
    private readonly cwd: string,
    private readonly windowsSandbox?: WindowsSandbox
  ) {}

  async open(): Promise<void> {
    const child = spawn(this.executable, [...windowsSandboxArgs(this.windowsSandbox), "app-server", "--listen", "stdio://"], {
      cwd: this.cwd, windowsHide: true, env: childEnvironment(), stdio: "pipe"
    });
    this.child = child;
    child.stderr.resume();
    child.stdin.on("error", err => this.close(err));
    child.once("error", err => this.close(err));
    child.once("exit", () => this.close(new Error("Codex App Server disconnected.")));
    createInterface({ input: child.stdout }).on("line", line => {
      let frame: Frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (!frame.method && typeof frame.id === "number") {
        const pending = this.pending.get(frame.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(frame.id);
        if (frame.error) pending.reject(new Error(frame.error.message));
        else pending.resolve(frame.result);
      } else if (frame.method && frame.id != null) {
        void this.respond(frame.id, frame.method, frame.params || {});
      } else if (frame.method) {
        this.onEvent?.(frame.method, frame.params || {});
      }
    });
    try {
      await this.call("initialize", { clientInfo: { name: "telegram_bridge", version: "1.1.0", title: "Telegram Bridge" },
        capabilities: { experimentalApi: true } });
      this.send({ method: "initialized" });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private send(frame: Frame): void {
    if (!this.closed && this.child?.stdin.writable) this.child.stdin.write(JSON.stringify(frame) + "\n");
  }

  private async respond(id: number | string, method: string, params: Params): Promise<void> {
    try {
      if (!this.onRequest) throw new Error();
      const result = await this.onRequest(method, params);
      this.send({ id, result });
    } catch {
      this.send({ id, error: { code: -32601, message: "Request not supported by this client." } } as Frame);
    }
  }

  call<T = any>(method: string, params: Params = {}, timeout = 30000): Promise<T> {
    if (!this.child || this.closed) return Promise.reject(new Error("Codex App Server offline."));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex timed out (" + method + ")."));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  async list<T>(method: string, params: Params = {}): Promise<T[]> {
    const all: T[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: T[]; nextCursor?: string | null } = await this.call(method, { ...params, cursor, limit: 50 });
      all.push(...page.data);
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return all;
  }

  close(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error || new Error("Codex connection closed."));
    }
    this.pending.clear();
    const child = this.child;
    if (child) {
      child.stdin.end();
      const timer = setTimeout(() => { if (child.exitCode == null) child.kill(); }, 1800);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    }
    if (error) this.onDisconnect?.(error);
  }
}

export async function withServer<T>(
  executable: string, cwd: string, run: (server: AppServer) => Promise<T>, windowsSandbox?: WindowsSandbox
): Promise<T> {
  const server = new AppServer(executable, cwd, windowsSandbox);
  try {
    await server.open();
    return await run(server);
  } finally { server.close(); }
}

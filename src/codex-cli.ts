import { spawn } from "node:child_process";
import { childEnvironment, windowsSandboxArgs } from "./app-server";
import type { WindowsSandbox } from "./config";
import { PersistedChatState } from "./types";

export interface CodexCliPromptOptions {
  cwd: string;
  images?: string[];
  settings?: PersistedChatState;
  model?: string | null;
  profileId?: "default" | "fast" | "deep";
  prompt: string;
  sessionId?: string;
}

export interface CodexCliRunResult {
  errorText: string | null;
  exitCode: number | null;
  interrupted: boolean;
  lastAssistantText: string | null;
  signal: NodeJS.Signals | null;
  threadId: string | null;
}

export interface CodexCliRun {
  completed: Promise<CodexCliRunResult>;
  interrupt: () => void;
  threadStarted: Promise<string | null>;
}

interface ParsedJsonEvent {
  item?: {
    text?: string;
    type?: string;
  };
  text?: string;
  thread_id?: string;
  type?: string;
}

export class CodexCliBridge {
  constructor(private readonly codexCliPath: string, private readonly windowsSandbox?: WindowsSandbox) {}

  createSession(options: CodexCliPromptOptions): CodexCliRun {
    const args = ["exec", "--sandbox", options.settings?.access ?? "read-only", ...this.buildArgs(options, true), "--", options.prompt];
    return this.spawnRun(args, null, options.cwd);
  }

  resumeSession(options: CodexCliPromptOptions): CodexCliRun {
    if (!options.sessionId) {
      throw new Error("sessionId is required to resume a Codex session.");
    }

    const args = ["exec", "--sandbox", options.settings?.access ?? "read-only", "resume", ...this.buildArgs(options, false), "--", options.sessionId, options.prompt];
    return this.spawnRun(args, options.sessionId, options.cwd);
  }

  private buildArgs(options: CodexCliPromptOptions, includeCdFlag: boolean): string[] {
    const args = ["--skip-git-repo-check", "--json"];

    if (includeCdFlag) {
      args.push("-C", options.cwd);
    }

    if (options.model) {
      args.push("-m", options.model);
    }

    if (options.settings?.tier) args.push("-c", "service_tier=" + JSON.stringify(options.settings.tier));
    if (options.settings && options.settings.webSearch !== "default") {
      args.push("-c", "web_search=" + JSON.stringify(options.settings.webSearch));
    }
    const reasoningEffort = options.settings?.effort || profileToReasoning(options.profileId);
    if (reasoningEffort) {
      args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
    }

    for (const imagePath of options.images ?? []) {
      args.push("-i", imagePath);
    }

    return args;
  }

  private spawnRun(args: string[], knownThreadId: string | null, cwd: string): CodexCliRun {
    let processHandle: ReturnType<typeof spawn> | null = null;
    let interrupted = false;
    let parsedThreadId = knownThreadId;
    let lastAssistantText: string | null = null;
    let bufferedStdout = "";
    let stderrBuffer = "";
    let resolveThreadStarted!: (threadId: string | null) => void;
    let rejectThreadStarted!: (error: Error) => void;
    let threadStartedSettled = false;

    const threadStarted = new Promise<string | null>((resolve, reject) => {
      resolveThreadStarted = resolve;
      rejectThreadStarted = reject;
    });

    const settleThreadStarted = (value: string | null, error?: Error): void => {
      if (threadStartedSettled) {
        return;
      }

      threadStartedSettled = true;

      if (error) {
        rejectThreadStarted(error);
        return;
      }

      resolveThreadStarted(value);
    };

    const completed = new Promise<CodexCliRunResult>((resolve, reject) => {
      try {
        const child = spawn(this.codexCliPath, [...windowsSandboxArgs(this.windowsSandbox), ...args], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: childEnvironment()
        });
        processHandle = child;

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");

        child.stdout.on("data", (chunk: string) => {
          bufferedStdout += chunk;
          const lines = bufferedStdout.split(/\r?\n/);
          bufferedStdout = lines.pop() ?? "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) {
              continue;
            }

            let event: ParsedJsonEvent;
            try {
              event = JSON.parse(trimmed) as ParsedJsonEvent;
            } catch {
              continue;
            }

            if (event.type === "thread.started" && event.thread_id) {
              parsedThreadId = event.thread_id;
              settleThreadStarted(parsedThreadId);
            }

            if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) {
              lastAssistantText = event.item.text.trim();
            }

            if (event.type === "item.completed" && event.text) {
              lastAssistantText = event.text.trim();
            }
          }
        });

        child.stderr.on("data", (chunk: string) => {
          stderrBuffer += chunk;
        });

        child.once("error", (error) => {
          const asError = error instanceof Error ? error : new Error(String(error));
          settleThreadStarted(null, asError);
          reject(asError);
        });

        child.once("close", (exitCode, signal) => {
          settleThreadStarted(parsedThreadId);
          resolve({
            errorText: stderrBuffer.trim() || null,
            exitCode,
            interrupted,
            lastAssistantText,
            signal,
            threadId: parsedThreadId
          });
        });
      } catch (error) {
        const asError = error instanceof Error ? error : new Error(String(error));
        settleThreadStarted(null, asError);
        reject(asError);
      }
    });

    return {
      completed,
      interrupt: () => {
        interrupted = true;
        processHandle?.kill();
      },
      threadStarted
    };
  }
}

function profileToReasoning(profileId: CodexCliPromptOptions["profileId"]): string | null {
  switch (profileId) {
    case "fast":
      return "low";
    case "deep":
      return "xhigh";
    default:
      return null;
  }
}

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AppServer, CatalogEntry, childEnvironment } from "./app-server";

const execute = promisify(execFile);

export async function gitReport(cwd: string, view: string): Promise<string> {
  const commands: Record<string, string[]> = {
    status: ["status", "--short", "--branch"],
    history: ["log", "-20", "--date=short", "--format=%h  %ad  %s"],
    branches: ["branch", "--no-color", "--list"],
    reviewBranches: ["branch", "--no-color", "--list", "--format=%(refname:short)"],
    reviewCommits: ["log", "-40", "--format=%H %s"],
    worktrees: ["worktree", "list"],
    changes: ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--stat", "HEAD"],
    diff: ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD"]
  };
  if (!Object.hasOwn(commands, view)) throw new Error("Unknown Git view.");
  const args = ["--no-pager", "--no-optional-locks", "-c", "core.quotepath=false", ...commands[view], "--"];
  // The worktree subcommand does not accept a pathspec.
  if (view === "worktrees") args.pop();
  const result = await execute("git", args, { cwd, windowsHide: true, timeout: 15000,
    env: { ...childEnvironment(), GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 1024 * 1024 });
  return result.stdout.trimEnd();
}

export async function extensions(server: AppServer, group: string, cwd: string): Promise<CatalogEntry[]> {
  const flag = (enabled: boolean) => enabled ? "✓ " : "○ ";
  switch (group) {
    case "skills": {
      const result = await server.call("skills/list", { cwds: [cwd] });
      return result.data.flatMap((entry: any) => entry.skills).filter((skill: any) => skill.enabled)
        .map((skill: any) => ({ id: skill.name, name: skill.name, path: skill.path, description: skill.description }));
    }
    case "plugins": {
      const result = await server.call("plugin/installed", { cwds: [cwd] });
      return result.marketplaces.flatMap((m: any) => m.plugins).filter((p: any) => p.installed)
        .map((p: any) => ({ id: p.id, name: flag(p.enabled) + (p.interface?.displayName || p.name), description: p.interface?.shortDescription }));
    }
    case "apps": {
      const { apps } = await server.call("app/installed");
      return apps.map((a: any) => ({ id: a.id, name: flag(a.callable) + (a.runtimeName || a.id) }));
    }
    case "mcp": {
      const servers = await server.list<any>("mcpServerStatus/list");
      return servers.map(s => ({ id: s.name, name: s.name, description: Object.keys(s.tools || {}).join(", ") }));
    }
    case "hooks": {
      const result = await server.call("hooks/list", { cwds: [cwd] });
      return result.data.flatMap((d: any) => d.hooks).map((h: any) => ({
        id: h.key, name: flag(h.enabled) + h.eventName, description: [h.handlerType, h.pluginId, h.statusMessage].filter(Boolean).join(" · ")
      }));
    }
    default: throw new Error("Unknown catalog.");
  }
}

export function visibleHistory(turns: any[], russian: boolean, search?: string): string {
  const messages: string[] = [];
  for (const turn of turns) {
    for (const item of turn.items) {
      let text = "";
      let role = "";
      if (item.type === "userMessage") {
        role = russian ? "Вы" : "You";
        text = item.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
      } else if (item.type === "agentMessage" || item.type === "plan") {
        role = "Codex";
        text = item.text;
      }
      if (!text || (search && !text.toLowerCase().includes(search.toLowerCase()))) continue;
      messages.push(role + "\n" + text);
    }
  }
  return messages.join("\n\n────────\n\n");
}

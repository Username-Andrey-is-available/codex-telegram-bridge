export type AssistantMessagePhase = "commentary" | "final" | "unknown";

export interface AssistantMessage {
  fingerprint: string;
  phase: AssistantMessagePhase;
  text: string;
  timestamp: string;
}

export type ThreadTransportKind = "ipc" | "cli";

export interface ThreadInfo {
  cwd: string | null;
  firstUserMessage: string | null;
  id: string;
  isIndexed: boolean;
  lastAssistantMessage: AssistantMessage | null;
  lastUserMessage: string | null;
  sessionFilePath: string | null;
  source: string | null;
  title: string;
  transportKind: ThreadTransportKind;
  updatedAt: string;
}

export interface ProjectInfo {
  latestThreadUpdatedAt: string | null;
  name: string;
  path: string;
  source: "codex" | "filesystem";
  threadCount: number;
}

export type NotificationMode = "all" | "final" | "mute";

export type ProfileId = "default" | "fast" | "deep";
export type LanguageCode = "ru" | "en";

export interface PendingActionState {
  createdAt: string;
  type: "new-chat" | "search" | "rename" | "goal" | "section" | "plan" | "skill" | "review" | "find-message" | "find-action" | "budget" | "project-name" | "project-parent";
  threadId?: string | null;
  project?: string | null;
  value?: string;
}

export interface PersistedChatState {
  execution: "auto" | "interactive" | "cli";
  access: "read-only" | "workspace-write";
  model: string | null;
  effort: string | null;
  tier: string | null;
  webSearch: "default" | "disabled" | "cached" | "live";
  replySize: number;
  favoriteThreadIds: string[];
  createdProjectPaths: string[];
  language: LanguageCode;
  notificationMode: NotificationMode;
  pendingAction: PendingActionState | null;
  pinnedProjectPaths: string[];
  profileId: ProfileId;
  recentProjectPaths: string[];
  recentThreadIds: string[];
  selectedProjectPath: string | null;
  selectedThreadId: string | null;
}

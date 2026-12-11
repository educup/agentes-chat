import type { ApiClient, CodeSession, CodeTerminals } from "@agenteschat/client";
import { ADA_ID } from "./fake-api";

/** A code session as its own read gives it (ADR 0215), ready, on no computer, with nothing changed yet. */
export const codeSession = (over: Partial<CodeSession> = {}): CodeSession => ({
  id: "0193f1a2-7b3c-7d4e-8f90-1a2b3c4d5e6f",
  channelId: "ch-code-1",
  rootId: "m-code-root-1",
  title: "Review the sign-in",
  repo: "acme/recipes",
  branch: "agentes/ada/sign-in-1a2b",
  baseBranch: "main",
  baseFrom: "remote",
  agentId: ADA_ID,
  machineId: null,
  worktree: { state: "ready", error: null, errorCode: null },
  local: false,
  pr: null,
  stat: { files: 0, added: 0, removed: 0, at: null },
  plan: null,
  work: "idle",
  createdBy: "u-walter",
  createdAt: "2026-12-01T09:00:00Z",
  lastAt: "2026-12-01T10:00:00Z",
  conversations: [
    { rootId: "m-code-root-1", n: 1, createdBy: "u-walter", createdAt: "2026-12-01T09:00:00Z", work: "idle" },
  ],
  writer: null,
  devices: [],
  savesOnClose: false,
  ...over,
});

/** A session's terminals as its computer lists them. */
export const codeTerminals = (over: Partial<CodeTerminals> = {}): CodeTerminals => ({
  supported: true,
  open: 0,
  max: 3,
  computer: { open: 0, max: 10 },
  terminals: [],
  ...over,
});

/**
 * The fake API with these code sessions to read (`get`), and what each other session call asks recorded in `calls`:
 * the fake API itself fakes none.
 */
export function withCodeSessions(api: ApiClient, sessions: CodeSession[], terminals?: () => CodeTerminals) {
  const calls: { method: string; args: unknown[] }[] = [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  api.code.get = async (_orgId, sessionId) => {
    const s = byId.get(sessionId);
    if (!s) throw new Error(`no session ${sessionId}`);
    return structuredClone(s);
  };
  if (terminals)
    api.code.terminals = async (...args) => {
      calls.push({ method: "terminals", args });
      return terminals();
    };
  api.code.endTerminal = async (...args) => {
    calls.push({ method: "endTerminal", args });
  };
  api.code.renameConversation = async (...args) => {
    calls.push({ method: "renameConversation", args });
  };
  api.code.closeConversation = async (...args) => {
    calls.push({ method: "closeConversation", args });
  };
  api.code.reopenConversation = async (...args) => {
    calls.push({ method: "reopenConversation", args });
  };
  return { calls, sessions: byId };
}

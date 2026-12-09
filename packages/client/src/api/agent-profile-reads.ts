import { useAgentBrowserSettings } from "../browser";
import { useAgentAccess, useAgentForYou, useForgetAgentWork, useMemoryAboutMe } from "./queries";

/** Which of an agent's private reads its profile asks for (the phone's `profileReads`, ADR 0283 §2, §9). */
export interface AgentProfileReads {
  /** What it may use. */
  access: boolean;
  /** Other people's personal connections it holds, for who may take them off it. */
  othersAccess: boolean;
  /** Its browser's settings. */
  browser: boolean;
  /** What it did for the reader. */
  forYou: boolean;
  /** What it keeps about the reader. */
  aboutMe: boolean;
  /** Drop what the cache held of its work (`agentWorkKeys`). */
  forget: boolean;
}

/**
 * Every private read of an agent's profile in one place, each only where `reads` allows it, and the purge: a screen
 * that asks through this asks nothing private of someone else's personal agent (ADR 0283 §9).
 */
export function useAgentProfileReads(orgId: string, agentId: string, reads: AgentProfileReads) {
  useForgetAgentWork(orgId, agentId, reads.forget);
  return {
    access: useAgentAccess(orgId, agentId, reads.access),
    othersAccess: useAgentAccess(orgId, agentId, reads.othersAccess, { others: true }),
    browser: useAgentBrowserSettings(orgId, agentId, reads.browser),
    forYou: useAgentForYou(orgId, agentId, reads.forYou),
    aboutMe: useMemoryAboutMe(orgId, agentId, reads.aboutMe),
  };
}

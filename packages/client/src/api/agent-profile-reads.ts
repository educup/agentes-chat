import { useAgentBrowserSettings } from "../browser";
import {
  useAgentAccess,
  useAgentForYou,
  useAgentMail,
  useAgentPerformance,
  useComputer,
  useForgetAgentWork,
  useMailAccounts,
  useMemoryAboutMe,
} from "./queries";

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
  /** Its computer, for who decides for it. */
  computer: boolean;
  /** Its last seven days against its usual week, for who decides for it. */
  performance: boolean;
  /** The mailboxes it may read, and its access to each. */
  mailboxes: boolean;
  /** Drop what the cache held of its work (`agentWorkKeys`). */
  forget: boolean;
}

/**
 * Every private read of an agent's profile in one place, each only where `reads` allows it, and the purge: a screen
 * that asks through this asks nothing private of someone else's personal agent (ADR 0283 §9).
 */
export function useAgentProfileReads(orgId: string, agentId: string, reads: AgentProfileReads) {
  useForgetAgentWork(orgId, agentId, reads.forget);
  const mailAccounts = useMailAccounts(orgId, reads.mailboxes, { others: true });
  return {
    access: useAgentAccess(orgId, agentId, reads.access),
    othersAccess: useAgentAccess(orgId, agentId, reads.othersAccess, { others: true }),
    browser: useAgentBrowserSettings(orgId, agentId, reads.browser),
    forYou: useAgentForYou(orgId, agentId, reads.forYou),
    aboutMe: useMemoryAboutMe(orgId, agentId, reads.aboutMe),
    computer: useComputer(orgId, agentId, reads.computer),
    performance: useAgentPerformance(orgId, agentId, reads.performance),
    mailAccounts,
    agentMail: useAgentMail(orgId, agentId, reads.mailboxes && (mailAccounts.data?.length ?? 0) > 0),
  };
}

/**
 * An agent's computer on a screen of its own reached by its address (its tool servers), behind the profile's guard
 * (`profileReads`): asked for only where `reads.computer` allows it, its cached answer ignored where it doesn't (a
 * disabled query still hands back what the cache held), and the agent's work purged as on its profile.
 */
export function useAgentComputerRead(
  orgId: string,
  agentId: string,
  reads: Pick<AgentProfileReads, "computer" | "forget">,
) {
  useForgetAgentWork(orgId, agentId, reads.forget);
  const computer = useComputer(orgId, agentId, reads.computer);
  return {
    data: reads.computer ? computer.data : undefined,
    isLoading: reads.computer && computer.isLoading,
  };
}

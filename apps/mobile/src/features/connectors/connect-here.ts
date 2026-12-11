import { createContext, useContext } from "react";

/**
 * Where a connect flow was opened from, when that changes how it ends (ADR 0264, addendum of 2026-11-27), as the web's
 * `connect-here`: the first run's agent step connects apps for one agent before the workspace may work. The routine an
 * app brings (ADR 0242) is then made for that agent and its first run waits (the first delivery stands for it, once the
 * workspace has a plan and an AI); no toast, the agent's row says it.
 */
export interface ConnectHere {
  /** The agent a routine an app brings is made for. */
  agentId?: string;
  /** The routine's first run waits for the first delivery. */
  firstRunLater?: boolean;
  /**
   * Where the screen that asks what connecting can't assume (a key, a server's question) opens: the first run's own,
   * which keeps its workspace and its agent. Elsewhere, the connectors' (`openConnectForm`).
   */
  openForm?: (params: Record<string, string | undefined>) => void;
}

export const ConnectHereContext = createContext<ConnectHere>({});

export const useConnectHere = () => useContext(ConnectHereContext);

import type { ApiClient } from "@agenteschat/client";
import { useApi } from "@agenteschat/client";
import { createContext, useContext } from "react";
import { useOrgIfAny } from "@/components/org-context";

/**
 * Where the connect-AI steps (`AddAccount`, `EndpointForm`) run outside a signed-in workspace: a page opened from the
 * outside chat, whose calls carry its own session and reach only its one computer and its own key. Absent: the app's
 * own routes, in the workspace's context.
 */
export interface SignInHost {
  orgId: string;
  machines: Pick<
    ApiClient["machines"],
    "beginAccountLogin" | "cancelAccountLogin" | "sendAccountCode" | "accountLogin"
  >;
  /** "Outro provedor": its models read and the endpoint saved. */
  agents: Pick<ApiClient["agents"], "addCredential" | "endpointModels">;
  /** The computer's system, read here in place of the workspace's list of computers. */
  os: string | null;
}

export const SignInHostContext = createContext<SignInHost | null>(null);

/** The sign-in's workspace and calls: the host's when there is one, else the app's own. */
export function useSignInCalls() {
  const host = useContext(SignInHostContext);
  const org = useOrgIfAny();
  const api = useApi();
  return { host, orgId: host?.orgId ?? org?.org.id ?? "", machines: host?.machines ?? api.machines, api };
}

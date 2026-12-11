import { keys, useApi, useMachines } from "@agenteschat/client";
import { accountInLine } from "@agenteschat/client/lib/ai-accounts";
import { computerNameOf, WORKSPACE_COMPUTER_KIND } from "@agenteschat/client/lib/computer";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { computerKind, computerState } from "@agenteschat/client/lib/machines";
import { kindOf, type PlanChoice, planLabel, planMark } from "@agenteschat/client/lib/no-ai";
import { isPlanId } from "@agenteschat/client/lib/plans";
import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedFooter, ProviderLogo, SkeletonList } from "@/ui";
import { router } from "@/ui/navigation";
import { useDirectory, useMeId } from "../shared/hooks";
import { changesAgentAi } from "../shared/owner";
import { agentKeyHref } from "./brain-flow";
import { PlanSteps, usePlanGates } from "./ConnectAiSteps";
import { AgentScene } from "./ConnectScene";
import { CoverStep } from "./CoverStep";
import { answerOnce } from "./connect-flow";
import { keyChecker, PLAN_POLL_MS, pollsPlan } from "./logic";
import { Note, PlanHoldNote, usePlanHold } from "./parts";

/**
 * An agent's own sign-in to a plan (ADR 0032, addendum of 2026-12-10), the web's "Quem pensa" sign-in on the phone:
 * pushed from the agent's "Add account", or over "Thinks with" from one of its rows (`again`: that login signed out;
 * `email`: one more login of an account other agents think with). The night with the agent, the computer the account
 * goes on and the AI's mark over the step's title and one line (for whom, where); then the plan's steps on the agent's
 * computer (`PlanSteps`: why it waits, else its sign-in, with no account of that plan offered first). Once in, the
 * agent thinks with it and the screens over "Thinks with" go (`back`), which says it there with "Undo". No step count,
 * no agent to pick, no last page. `from`: the message a notice opened it for, answered once the agent can think.
 */
export function AgentSignInScreen({
  agentId,
  plan,
  again,
  email,
  from,
  back = 1,
}: {
  agentId: string;
  plan: PlanChoice;
  again?: string;
  email?: string;
  from?: string;
  back?: number;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const { orgId, org } = useOrg();
  const hold = usePlanHold(orgId, org);
  const dir = useDirectory();
  const meId = useMeId();
  const agent = dir.agentById.get(agentId);
  const name = agent?.name ?? "";
  const g = agentGrammar(name);
  const allowed = changesAgentAi(dir.memberById, meId, agent);
  // While the plan waits (the computer getting ready, its CLI being checked) it is asked again, as Connect's page.
  const [polls, setPolls] = useState(false);
  const gates = usePlanGates(orgId, allowed ? agentId : undefined, polls ? PLAN_POLL_MS : false);
  const gate = gates.gateOf(plan);
  const asks = allowed && pollsPlan(gate, gates.edition);
  useEffect(() => setPolls(asks), [asks]);
  // It waited for the computer here: once ready, the steps say so.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (gate.state === "preparing") setWaited(true);
  }, [gate.state]);
  const view = gates.view;
  const cloud = gates.edition === "cloud";
  const machine = useMachines(orgId, !cloud).data?.find((m) => m.id === view?.computer?.machineId);
  const computer = computerNameOf(t, org?.name ?? "", view?.computer?.name ?? "", isPersonal(org));
  // The login signed in again: the one asked for, else the agent's own when it is signed out.
  const againLogin = view?.accounts.find((a) => a.id === (again ?? view.account) && a.status === "signed_out");
  const signsAgain = again !== undefined || againLogin !== undefined;
  const brand = planLabel(t, plan);
  const coding = isPlanId(plan);
  const title = signsAgain
    ? t("agentPage.work.brain.add.againTitle", { brand })
    : coding
      ? t("agentPage.work.brain.add.titlePlan", { plan: brand })
      : t(`agentPage.work.brain.add.title.${kindOf(plan)}`);
  const line = againLogin
    ? t("agentPage.work.brain.add.againNote", { ...g, account: accountInLine(t, againLogin) })
    : t("mobile.ai.forAgent", { ...g, computer });
  // Done: the agent thinks with it now. Back on "Thinks with", which says so with "Undo"; a notice's message is
  // answered once (the list under it answers it too, `answerOnce` keeps it to one).
  const finish = () => {
    void qc.invalidateQueries({ queryKey: keys.aiStatus(orgId) });
    if (from) answerOnce(from, (id) => api.chat.answerNow(orgId, id));
    router.dismiss(back);
  };
  return (
    <CoverStep
      scene={(y, height) => (
        <AgentScene
          y={y}
          height={height}
          agentId={agentId}
          computer={
            cloud
              ? { kind: WORKSPACE_COMPUTER_KIND, state: "online" }
              : machine
                ? { kind: computerKind(machine.os), state: computerState(machine) }
                : null
          }
          mark={<ProviderLogo id={planMark(plan)} size="sm" />}
        />
      )}
      title={title}
      line={line}
      fields
    >
      {!allowed ? (
        <Note icon="lock" inset>
          {t("agentPage.lock.admins")}
        </Note>
      ) : hold ? (
        <PlanHoldNote org={org} inset />
      ) : !view && !gates.failed ? (
        <SkeletonList rows={3} />
      ) : (
        <>
          <PlanSteps
            choice={plan}
            gates={gates}
            agentId={agentId}
            agentName={name}
            waited={waited}
            move={{}}
            repliesRow={null}
            {...(plan === "claude" && email ? { email } : {})}
            {...(again ? { login: { choice: plan, from: again, again, email: againLogin?.email ?? null } } : {})}
            fresh={!signsAgain && !email}
            // Who manages keys, never for a personal agent (ADR 0283 §8): no "use a key" without it.
            mayAddKey={keyChecker(org, (id) => dir.agentById.get(id), agentId)()}
            onKey={() => router.push(agentKeyHref(agentId, { from, back: back + 1 }) as never)}
            // Computers live in the app: no site opens for one.
            onComputer={() => router.push("/computer-setup" as never)}
            onDone={finish}
          />
          <GroupedFooter>
            {coding
              ? t("agentPage.work.brain.add.footKey", { computer })
              : t("agentPage.work.brain.add.footSignIn", { brand })}
          </GroupedFooter>
        </>
      )}
    </CoverStep>
  );
}

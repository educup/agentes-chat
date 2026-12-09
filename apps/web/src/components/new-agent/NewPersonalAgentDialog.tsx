import { keys, useAllAgents, useCreateAgent, useMembers } from "@agenteschat/client";
import type { AiChoice } from "@agenteschat/client/lib/ai-choice";
import { errorText } from "@agenteschat/client/lib/errors";
import { handleForName, handleProblemText, takenHandles } from "@agenteschat/client/lib/new-agent";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  Locked,
  OptionList,
  randomAppearance,
} from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AiChoicePicker } from "@/components/ai/AiChoice";
import { useConnectAi } from "@/components/connect-ai-context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { useNewAgentBrain } from "./useNewAgentBrain";

/** The one picker's target: a personal agent still being made (ADR 0283 §8, its owner's plans or the workspace's key). */
const NEW_PERSONAL = { kind: "newAgent", personal: true } as const;

type For = "personal" | "workspace";

/**
 * "Novo agente" for a team's member (ADR 0283 §12): first "Para mim" or "Para o workspace" (shown with
 * `create_agents`); "Para mim" asks a name, its @ (checked here in the person's own namespace, then by the server) and
 * who thinks for it, and makes the person's own agent, which talks only to them. "Para o workspace" is today's dialog
 * (`onWorkspace`). `workspace` false: only "Para mim", straight to its form.
 */
export function NewPersonalAgentDialog({
  workspace,
  onWorkspace,
  onClose,
}: {
  workspace: boolean;
  onWorkspace: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const agents = useAllAgents(org.id);
  const members = useMembers(org.id);
  const create = useCreateAgent(org.id);
  const connectAi = useConnectAi();
  const toast = useToast();
  const [choice, setChoice] = useState<For>("personal");
  const [step, setStep] = useState<"choose" | "form">(workspace ? "choose" : "form");
  const [name, setName] = useState("");
  const [typed, setTyped] = useState<string | null>(null);
  const [aiPick, setAiPick] = useState<AiChoice | null>(null);
  const [look] = useState(() => randomAppearance());
  const brain = useNewAgentBrain(undefined, aiPick);
  const handle = typed ?? handleForName(name);
  // The person's own namespace: the shared handles, the everyone words and their other personal agents' (ADR 0283 §3).
  const taken = useMemo(
    () => takenHandles(agents.data ?? [], members.data ?? [], undefined, me.user.id),
    [agents.data, members.data, me.user.id],
  );
  const handleError = name.trim() || typed !== null ? handleProblemText(t, handle, taken) : null;
  const pending = create.isPending;

  const submit = async () => {
    if (!name.trim() || handleError || pending) return;
    try {
      // Its key is never a named workspace key: the workspace's default when admins lend it, else its owner's plan.
      const { credentialId: _named, ...input } = brain.input;
      const agent = await create.mutateAsync({
        name: name.trim(),
        handle,
        scope: "personal",
        appearance: look,
        ...input,
      });
      await brain.apply(agent.id).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: keys.aiStatus(org.id) });
      onClose();
      void navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId: org.id, agentId: agent.id } });
    } catch (error) {
      toast.show(t("newAgentCard.failed", { reason: errorText(t, error) }), "error");
    }
  };

  if (step === "choose")
    return (
      <Dialog
        open
        onOpenChange={(open) => !open && onClose()}
        title={t("shell.createAgent")}
        closeLabel={t("common.close")}
        size="sm"
      >
        <DialogBody>
          <OptionList<For>
            aria-label={t("shell.createAgent")}
            layout="cards"
            value={choice}
            onValueChange={setChoice}
            options={[
              {
                value: "personal",
                title: t("personalAgents.new.forMe"),
                description: t("personalAgents.new.forMeHint"),
              },
              {
                value: "workspace",
                title: t("personalAgents.new.forTeam"),
                description: t("personalAgents.new.forTeamHint"),
              },
            ]}
          />
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            onClick={() => (choice === "workspace" ? onWorkspace() : setStep("form"))}
          >
            {t("common.continue")}
          </Button>
        </DialogFooter>
      </Dialog>
    );

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !pending && onClose()}
      title={t("personalAgents.new.forMe")}
      description={t("personalAgents.new.forMeHint")}
      closeLabel={t("common.close")}
      size="sm"
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Locked when={pending}>
          <DialogBody>
            <Field label={t("agentPage.fields.name")} id="personal-agent-name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={80}
                autoComplete="off"
                autoFocus
              />
            </Field>
            <Field label={t("agentPage.fields.handle")} id="personal-agent-handle" error={handleError ?? undefined}>
              <Input
                value={handle}
                onChange={(e) => setTyped(e.target.value.toLowerCase())}
                maxLength={32}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field label={t("aiHub.whoThinks")} id="personal-agent-ai" group>
              <AiChoicePicker
                orgId={org.id}
                target={NEW_PERSONAL}
                value={brain.choice}
                onChange={setAiPick}
                disabled={pending}
                {...(connectAi ? { onAdd: () => connectAi.open({ forNewAgent: true }) } : {})}
              />
            </Field>
          </DialogBody>
        </Locked>
        <DialogFooter>
          {workspace ? (
            <Button type="button" onClick={() => setStep("choose")} disabled={pending}>
              {t("common.back")}
            </Button>
          ) : (
            <Button type="button" onClick={onClose}>
              {t("common.cancel")}
            </Button>
          )}
          <Button type="submit" variant="primary" loading={pending} disabled={!name.trim() || !!handleError}>
            {t("shell.createAgent")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

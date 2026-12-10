import type { SecretRequest, SecretToVaultInput } from "@agenteschat/client";
import { Checkbox } from "@agenteschat/ui";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import "./vault.css";

/*
 * "Save to the Vault" on a secret request's card (ADR 0144): a site's password becomes a login, a variable a key, after
 * the value went to the computer. One line, checked by default, naming the agent that asked: it is the one that will use
 * it, so the card asks nothing more (ADR 0273). It is kept as the person's own, for that agent, with the username the
 * agent gave; sharing it with the team or with other agents, or fixing the username, is done on the Vault afterwards.
 * Never for a file or a verification code.
 */

/** Whether a request's value can go to the Vault: a site's password or a variable, never a file or a code. */
export const savesToVault = (r: Pick<SecretRequest, "target" | "codeDigits">) =>
  !r.codeDigits && (r.target.kind === "site" || r.target.kind === "env");

/**
 * What the card keeps in the Vault once the value was delivered: the person's own, for the agent that asked. No username
 * in it, so a site's login keeps the request's own (ADR 0144 §6).
 */
export const vaultSaveInput = (r: Pick<SecretRequest, "agentId">, value: string): SecretToVaultInput => ({
  value,
  scope: "personal",
  allAgents: false,
  agentIds: [r.agentId],
});

export function VaultSaveLine({
  request,
  checked,
  onCheckedChange,
  disabled,
}: {
  request: Pick<SecretRequest, "agentId">;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const id = useId();
  const name = dir.agentName(request.agentId) ?? t("channel.unknownAgent");
  return (
    <div className="vlt-save">
      <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
      <label className="vlt-save__label" htmlFor={id}>
        {t("vault.card.saveFor", { agent: name })}
      </label>
    </div>
  );
}

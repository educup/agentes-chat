import { useAgentImage } from "@agenteschat/client";
import { Button } from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { ImageCropDialog } from "@/components/ProfilePhoto";
import { lookOf } from "@/lib/look";

/**
 * An agent's own image (ADR 0282), beside its drawn look: "Use an image" opens the square crop (PNG, so a logo keeps
 * its transparent background); with one, "Change image", and the dialog's "Use the drawing" goes back to the drawn
 * look. For who may change its look; the image saves at once, apart from the page's save bar.
 */
export function AgentImageButton({ agent }: { agent: { id: string; name: string; appearance?: unknown } }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const [open, setOpen] = useState(false);
  const { set, remove } = useAgentImage(org.id, agent.id);
  const image = lookOf(agent)?.image;
  return (
    <>
      <Button size="sm" icon="image" onClick={() => setOpen(true)}>
        {image ? t("agentImage.change") : t("agentImage.use")}
      </Button>
      <ImageCropDialog
        open={open}
        onClose={() => setOpen(false)}
        title={t("agentImage.title", { name: agent.name })}
        help={t("agentImage.help")}
        placeholder={<AgentAvatar agent={agent} name={agent.name} size="lg" />}
        hasImage={Boolean(image)}
        removeLabel={t("agentImage.remove")}
        format="image/png"
        save={(picture) => set.mutateAsync(picture)}
        remove={() => remove.mutateAsync()}
        onSaved={() => undefined}
        onRemoved={() => undefined}
      />
    </>
  );
}

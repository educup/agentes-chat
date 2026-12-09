import { instanceQuery, keys, useApi } from "@agenteschat/client";
import { takesAgentImages } from "@agenteschat/client/lib/server";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as ImagePicker from "expo-image-picker";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui";
import { PHOTO_MAX_BASE64, photoContentType } from "../me/logic";
import { chooseAction } from "../settings/parts";
import { useOrgId } from "../shared/hooks";
import { agentImageRefusal, agentLook } from "../shared/logic";
import { successHaptic } from "../shared/parts";

/**
 * An agent's own image (ADR 0282), the web's "Use an image": the system's sheet (the gallery, the camera, "Use the
 * drawing" when it has one), cropped square by the system, then the upload, which saves on its own apart from the
 * page's Salvar. For who may change its look. A server from before agents had images (its `GET /api/instance` says
 * an `api` under `AGENT_IMAGES_API`) gets no sheet: the row is faint and says so before anything is picked.
 */
export function useAgentImage(agent: { id: string; name: string; appearance?: unknown } | undefined) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const orgId = useOrgId();
  const [uploading, setUploading] = useState(false);
  const image = agentLook(agent).image;
  const supported = takesAgentImages(useQuery(instanceQuery(api)).data);
  const saved = () => {
    void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
    successHaptic();
  };

  const upload = async (from: "library" | "camera") => {
    if (!agent) return;
    const options: ImagePicker.ImagePickerOptions = {
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.7,
      base64: true,
    };
    if (from === "camera") {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        toast({ title: t("mobile.me.account.noCamera"), icon: "camera" });
        return;
      }
    }
    const res =
      from === "camera"
        ? await ImagePicker.launchCameraAsync(options)
        : await ImagePicker.launchImageLibraryAsync(options);
    const a = res.canceled ? null : res.assets[0];
    if (!a?.base64) return;
    if (a.base64.length > PHOTO_MAX_BASE64) {
      toast({ title: t("mobile.agentImage.tooBig"), icon: "x" });
      return;
    }
    setUploading(true);
    try {
      await api.agents.setImage(orgId, agent.id, {
        imageBase64: a.base64,
        contentType: photoContentType(a.mimeType, a.fileName, a.base64),
      });
      saved();
    } catch (error) {
      toast({ title: t(`mobile.agentImage.${agentImageRefusal(error)}`), icon: "x" });
    } finally {
      setUploading(false);
    }
  };

  const remove = async () => {
    if (!agent) return;
    try {
      await api.agents.removeImage(orgId, agent.id);
      saved();
    } catch (error) {
      const why = agentImageRefusal(error);
      toast({ title: t(why === "unsupported" ? "mobile.agentImage.unsupported" : "mobile.app.failed"), icon: "x" });
    }
  };

  const choose = () =>
    !supported
      ? toast({ title: t("mobile.agentImage.unsupported"), icon: "x" })
      : // The library and the camera open once the sheet is gone (`showActionSheet`), never under it.
        chooseAction(
          t("mobile.agentImage.sheet", { name: agent?.name ?? "" }),
          [
            { icon: "photos", label: t("mobile.me.account.fromLibrary"), onPress: () => void upload("library") },
            { icon: "camera", label: t("mobile.me.account.fromCamera"), onPress: () => void upload("camera") },
            ...(image
              ? [
                  {
                    icon: "agent" as const,
                    label: t("mobile.agentImage.useDrawing"),
                    onPress: () => void remove(),
                  },
                ]
              : []),
          ],
          t("mobile.common.cancel"),
        );

  return { image, choose, uploading, supported };
}

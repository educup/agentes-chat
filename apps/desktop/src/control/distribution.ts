import { EDUCUP_SERVER } from "@agenteschat/client/lib/fork-privacy";
import { CLOUD_SERVER } from "@agenteschat/client/lib/server";

import { brand } from "@agenteschat/i18n/brand";

const educup = import.meta.env.MODE === "educup";

export const DEFAULT_SERVER = educup ? EDUCUP_SERVER : CLOUD_SERVER;
export const EDUCUP_RELEASES = educup ? `${brand.sourceUrl}/releases` : null;

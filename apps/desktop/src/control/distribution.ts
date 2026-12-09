import { CLOUD_SERVER } from "@agenteschat/client/lib/server";

const educup = import.meta.env.MODE === "educup";

export const DEFAULT_SERVER = educup ? "https://chat.educup.io" : CLOUD_SERVER;
export const EDUCUP_RELEASES = educup ? "https://github.com/educup/agentes-chat/releases" : null;

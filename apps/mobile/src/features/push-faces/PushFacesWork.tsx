import { useEffect, useMemo } from "react";
import { useSessionCookie } from "@/lib/auth";
import { pushPermission } from "@/lib/push";
import { AfterLaunch } from "../launch/after-launch";
import { useDirectory, useMeId } from "../shared/hooks";
import { agentLook } from "../shared/logic";

/**
 * The faces the app's pushes show in place of its icon (ADR 0071, addendum of 2026-12-10): the workspace's agents and
 * people, saved where the phone reads them when a push arrives, while notifications are allowed. A leaf of its own:
 * the directory's changes redraw nothing else. It starts once the app is in view (`AfterLaunch`).
 */
export function PushFacesWork() {
  return (
    <AfterLaunch>
      <PushFacesWriter />
    </AfterLaunch>
  );
}

/** Required where it starts, not imported: drawing the faces (Skia, the agents' engine) is nothing a launch needs. */
const faces = () => require("./faces") as typeof import("./faces");

function PushFacesWriter() {
  const dir = useDirectory();
  const meId = useMeId();
  // People's photos are read with the session: wait for its cookie.
  const cookie = useSessionCookie();
  const agents = useMemo(
    () => Array.from(dir.agentById.values(), (agent) => ({ id: agent.id, look: agentLook(agent) })),
    [dir.agentById],
  );
  const people = useMemo(
    () =>
      Array.from(dir.memberById.values())
        .filter((m) => m.userId !== meId)
        .map((m) => ({ id: m.userId, photo: m.avatarUrl ?? m.image ?? null })),
    [dir.memberById, meId],
  );
  const ready = !dir.loading && cookie !== undefined;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void (async () => {
      if ((await pushPermission()) !== "granted" || !live) return;
      await faces().writePushFaces({ agents, people });
    })();
    return () => {
      live = false;
    };
  }, [ready, agents, people]);
  return null;
}

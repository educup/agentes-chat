import type { Agent, CodeSessionDevice, PhoneDevice } from "@agenteschat/client";
import { type ComputerSurface, surfaceOf } from "@agenteschat/client/lib/agent-computer";
import { statusPill } from "@agenteschat/client/lib/devices";
import { errorText } from "@agenteschat/client/lib/errors";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { Button, cx, PixelSpinner } from "@agenteschat/ui";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Cover, stepText } from "@/components/browser/BrowserCard";
import { ComputerStage } from "@/components/computer/ComputerDialog";
import { Stage } from "@/components/computer/covers";
import { useAgentComputer } from "@/components/computer/facts";
import type { KeptPicture } from "@/components/computer/head";
import { OpenedComputerContext } from "@/components/computer/open";
import { PHONE_SHAPE, PhoneLive } from "@/components/devices/PhoneLive";
import { colorOf } from "@/components/Sky";
import { useToast } from "@/lib/toast";
import { CodeScreenSky } from "./CodeSky";
import { useInView, useScreenHeld } from "./in-view";
import { computerSummary, screenAlt } from "./summaries";
import "./code-screen.css";

/*
 * The overview's screens (ADR 0215 §4; the phones, §18): the session's computer and each of its phones, each in a
 * section of its own. A screen streams only while its section is open and in view (`useInView`, rooted at the
 * overview's scroller), and keeps streaming while this person controls it or has it in full screen (`useScreenHeld`).
 * The agents' sky stands behind every stage. The worktree's server runs on the session's computer, on a port only the
 * agent reaches, so its screen is the preview.
 */

/** A phone's frame before its first picture: a common phone's shape. */
const PHONE_FRAME = { "--dv-ratio": PHONE_SHAPE.width / PHONE_SHAPE.height } as CSSProperties;

/**
 * The session's computer, as its computer dialog shows it (live, "Take control", full screen; a Mac's browser page),
 * with the section's header as its head: its live line in `sub`, its buttons in `acts`. While the agent works on
 * another computer than the session's (`elsewhere`), a cover says so and nothing streams: that screen isn't the
 * session's.
 */
export function ComputerScreenBody({
  agent,
  root,
  sub,
  acts,
  altId,
  elsewhere,
  computer,
}: {
  agent: Agent;
  /** The overview's scroller: out of its view, the screen stops streaming. */
  root: Element | null;
  sub: HTMLElement | null;
  acts: HTMLElement | null;
  /** The id of the hidden line that describes the screen. */
  altId: string;
  elsewhere: boolean;
  /** The session's computer, by name. */
  computer: string;
}) {
  const { t } = useTranslation();
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const [full, setFull] = useState(false);
  const held = useScreenHeld(body, full);
  const shown = useInView(body, root, { hold: held });
  return (
    <div className="code-sbody" ref={setBody}>
      <div className="code-ssky" aria-hidden="true">
        <CodeScreenSky />
      </div>
      {elsewhere ? (
        <div className="code-sstage">
          <div className="cmp-body">
            <Stage>
              <Cover
                color={colorOf(agent)}
                icon="computer"
                text={t("codeSessions.screen.elsewhere", { computer })}
                help={t("codeSessions.screen.elsewhereText", { ...agentGrammar(agent.name), computer })}
              />
            </Stage>
          </div>
        </div>
      ) : (
        shown && (
          <AgentScreen
            agent={agent}
            sub={sub}
            acts={acts}
            full={full}
            setFull={setFull}
            altId={altId}
            computer={computer}
          />
        )
      )}
    </div>
  );
}

/** The agent's computer through the computer dialog's own stage, mounted only while it may stream. */
function AgentScreen({
  agent,
  sub,
  acts,
  full,
  setFull,
  altId,
  computer,
}: {
  agent: Agent;
  sub: HTMLElement | null;
  acts: HTMLElement | null;
  full: boolean;
  setFull: (full: boolean) => void;
  altId: string;
  computer: string;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [poll, setPoll] = useState<number | false>(5_000);
  const view = useAgentComputer(agent, { poll, runs: true, wake: true });
  const surface: ComputerSurface | null = view.facts ? surfaceOf(view.facts) : null;
  // A live screen streams by itself; anything else (a page, a cover) is asked again now and then.
  useEffect(() => setPoll(surface === "screen" ? false : 5_000), [surface]);
  // Gone (out of view, folded, the agent on another computer), it leaves full screen: back, it opens in its section.
  useEffect(() => () => setFull(false), [setFull]);
  const picture = useRef<KeptPicture | null>(null);
  // Its state word and the run's last step on it, for whoever can't see the screen.
  const state = computerSummary(
    t,
    {
      status: view.desktop,
      working: view.facts?.working === true,
      agentName: agent.name,
      controller: null,
      elsewhere: false,
    },
    { tight: true },
  )?.text;
  const last = view.steps[view.steps.length - 1];
  return (
    <OpenedComputerContext.Provider value={agent.id}>
      <div className={cx("code-sstage", full && "is-full")}>
        {full && (
          <Button
            size="sm"
            variant="ghost"
            icon="shrink"
            iconOnly
            className="code-sstage__exit"
            aria-label={t("codeSessions.screen.exitFull")}
            onClick={() => setFull(false)}
          />
        )}
        <ComputerStage
          agent={agent}
          view={view}
          surface={surface}
          slots={{
            sub,
            actions: acts,
            full,
            setFull,
            // A refusal the stage says (the browser busy) is a toast here: the overview has no line of its own for it.
            say: (text) => toast.show(text, "error"),
            picture,
            notice: "hint",
          }}
          onLeave={() => setFull(false)}
        />
      </div>
      {state && (
        <p id={altId} className="ac-visually-hidden">
          {screenAlt(t, computer, state, last ? stepText(t, last, last.screen) : null)}
        </p>
      )}
    </OpenedComputerContext.Provider>
  );
}

/**
 * One of the session's phones (ADR 0215 §18): its live screen, watched by this person's own permission or by the
 * session's (`device.watch`), with control only for whoever may take it, its buttons in the section's header (`acts`).
 * A phone this person can't watch here says why; one their devices list doesn't have says the same, under no name; a
 * list that couldn't be read says that instead.
 */
export function PhoneScreenBody({
  device,
  found,
  loading,
  failed,
  sessionId,
  root,
  acts,
  altId,
}: {
  device: CodeSessionDevice;
  /** The phone as this person's devices list has it, with the computer it is on; null when it doesn't. */
  found: { phone: PhoneDevice; host: string } | null;
  /** That list is still being read. */
  loading: boolean;
  /** Why that list couldn't be read; null once it was. */
  failed: Error | null;
  sessionId: string;
  root: Element | null;
  acts: HTMLElement | null;
  altId: string;
}) {
  const { t } = useTranslation();
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const held = useScreenHeld(body);
  const shown = useInView(body, root, { hold: held });
  // Without the phone: its list still being read, that list not read, or a phone this person can't see.
  const why = loading ? t("devices.screen.opening") : failed ? errorText(t, failed) : t("devices.screen.forbidden");
  return (
    <div className="code-sbody code-pbody" ref={setBody}>
      <div className="code-ssky" aria-hidden="true">
        <CodeScreenSky />
      </div>
      {found ? (
        <>
          {shown && (
            <PhoneLive
              phone={found.phone}
              host={found.host}
              watch={device.watch}
              sessionId={sessionId}
              slots={{ actions: acts }}
            />
          )}
          <p id={altId} className="ac-visually-hidden">
            {screenAlt(t, found.phone.name, statusPill(t, found.phone.status))}
          </p>
        </>
      ) : (
        <div className="dv-screen">
          <div className="dv-screen__frame" style={PHONE_FRAME}>
            <div className="dv-screen__cover" role="status">
              {loading && <PixelSpinner size={24} />}
              <strong>{why}</strong>
              {!loading && !failed && (
                <span>{t("devices.screen.forbiddenText", { name: t("codeSessions.screen.thisPhone") })}</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

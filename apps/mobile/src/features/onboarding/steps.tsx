import type { ConnectorDef, WorkspaceMode } from "@agenteschat/client";
import { FIRST_AREAS, type FirstArea } from "@agenteschat/client/lib/first-areas";
import { Canvas, ClipOp, createPicture, PaintStyle, Picture, Skia } from "@shopify/react-native-skia";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Image, PixelRatio, Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { agentFrame } from "@/agent/AgentAvatar";
import type { AgentLookInput } from "@/agent/looks";
import { PixelOrbit } from "@/agent/PixelOrbit";
import { type AgentMode, STILL_T, seedOf } from "@/agent/poses";
import { replay } from "@/agent/skia-ctx";
import type { PhotoSource } from "@/lib/photo";
import { NIGHT_GROUND, NightSky, Sky } from "@/sky/Sky";
import {
  AgentAvatar,
  Button,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  Icon,
  type IconName,
  LineIcon,
  Locked,
  OptionTile,
  Text,
  useTheme,
} from "@/ui";
import { AuthField } from "@/ui/auth/AuthField";
import { CENTER } from "@/ui/auth/AuthScaffold";
import { ConnectorIcon } from "../connectors/ConnectorIcon";
import { agentLook } from "../shared/logic";
import { PURPOSES } from "./logic";
import { PURPOSE_PAD, PurposeStrip } from "./PurposeScene";

/*
 * The first run's steps on the phone (ADR 0162, the web's rail of ADR 0264's addendum) as views: what each step shows,
 * from its data, and what each press asks for. Nothing here reads the server: the flow (`OnboardingFlow`) gives them
 * their data, and the preview screens the same views with stand-in data. Each goes in `AuthScaffold`, whose title and
 * line ask the step's question; a step's one action is docked at the bottom (`StepAction`), over the keyboard when
 * one is up.
 */

/** An agent as a step draws it. */
export interface StepAgent {
  id: string;
  name: string;
  look: AgentLookInput;
}

/** An area's agent as the steps draw it (its look from the areas' list). */
export const areaAgent = (area: FirstArea): StepAgent => ({
  id: `area-${area}`,
  name: FIRST_AREAS[area].name,
  look: agentLook({ appearance: FIRST_AREAS[area].look }),
});

/** Each area's icon on the plan's band (the web's `AREA_ICON`, in the phone's own icons). */
export const AREA_ICON: Record<FirstArea, IconName> = {
  support: "mail",
  sales: "chart",
  finance: "wallet",
  marketing: "comment",
  day: "calendar",
  tech: "code",
  life: "checks",
  freelance: "wallet",
  study: "book",
  travel: "globe",
  home: "home",
  health: "bolt",
};

/**
 * A step's one action, the full width: in the footer (docked at the bottom, over the keyboard when one is up), or
 * `spaced` right under the answer, a step of the rhythm clear of it.
 */
export function StepAction({
  label,
  onPress,
  loading = false,
  disabled = false,
  spaced = false,
  note,
}: {
  label: string;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
  spaced?: boolean;
  note?: ReactNode;
}) {
  return (
    <>
      <View style={[styles.action, spaced && styles.spaced]}>
        <Button variant="primary" wide label={label} loading={loading} disabled={disabled} onPress={onPress} />
      </View>
      {note}
    </>
  );
}

/** A step's small note under its action or its list, centered. */
export function StepNote({ children }: { children: string }) {
  return (
    <Text variant="footnote" tone="faint" style={CENTER}>
      {children}
    </Text>
  );
}

// ── What the workspace is for ───────────────────────────────────────────────

/**
 * The first question (ADR 0159), the approved B: two tiles one over the other, each a wide strip of who it brings over
 * its words; the chosen one sunk with its check. Back on it once the workspace exists, its answer stands.
 */
export function PurposeView({
  purpose,
  onPick,
  you,
  answered,
}: {
  purpose: WorkspaceMode | null;
  onPick: (mode: WorkspaceMode) => void;
  you: { name: string; photo: PhotoSource | null };
  answered: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Locked when={answered} readable style={styles.tiles}>
      {PURPOSES.map((mode) => {
        const on = purpose === mode;
        const title = t(`onboarding.purpose.${mode}`);
        const text = t(`onboarding.purpose.${mode}Text`);
        return (
          <OptionTile
            key={mode}
            pressed={on}
            label={`${title}. ${text}`}
            style={styles.tile}
            onPress={() => onPick(mode)}
          >
            <PurposeStrip kind={mode} chosen={on} you={you} />
            <View style={styles.words}>
              <Text variant="subhead" tone="ink" style={styles.bold}>
                {title}
              </Text>
              <Text variant="small" tone="muted">
                {text}
              </Text>
            </View>
          </OptionTile>
        );
      })}
    </Locked>
  );
}

// ── The workspace's name ────────────────────────────────────────────────────

/**
 * The logo's square beside the name's field, as tall as the field. On Android in the tonal fill of the buttons (the
 * sunken gray barely showed on the white page).
 */
const LOGO = 52;
const LOGO_FILL = Platform.OS === "android" ? "tonal" : "sunken";

/**
 * The workspace's name: its logo's square (a photo picked, or the camera's icon), the field (the keyboard's blue key
 * goes on), the time zone in one line with the way to change it, and where the name came from.
 */
export function NameView({
  name,
  onName,
  onSubmit,
  placeholderSelected,
  logo,
  onLogo,
  zone,
  onZone,
  hint,
  pending,
  autoFocus = true,
}: {
  name: string;
  onName: (value: string) => void;
  onSubmit: () => void;
  /** The name came suggested: its focus selects it, so one keystroke replaces it. */
  placeholderSelected: boolean;
  logo: string | null;
  onLogo: () => void;
  /** The zone as people read it ("Horário Padrão de Brasília"); none: no line. */
  zone: string | null;
  onZone: () => void;
  /** Under it: where the name came from, or who sees it. */
  hint: string | null;
  pending: boolean;
  autoFocus?: boolean;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  return (
    <>
      <Locked when={pending} keepKeyboard style={styles.nameRow}>
        <Pressable
          onPress={onLogo}
          accessibilityRole="button"
          accessibilityLabel={t(logo ? "onboarding.workspace.logoChange" : "onboarding.workspace.logoPick")}
          style={({ pressed }) => [styles.logo, { backgroundColor: c[LOGO_FILL] }, pressed && styles.pressed]}
        >
          {logo ? (
            <Image source={{ uri: logo }} style={styles.logoImage} />
          ) : (
            <LineIcon name="camera" size={20} color={c.muted} />
          )}
        </Pressable>
        <View style={styles.grow}>
          <AuthField
            // Mounted again once the suggestion lands, so its focus selects it (`selectTextOnFocus`).
            key={placeholderSelected ? "suggested" : "empty"}
            value={name}
            onChangeText={onName}
            placeholder={t("onboarding.workspace.namePlaceholder")}
            accessibilityLabel={t("onboarding.workspace.name")}
            autoCapitalize="words"
            autoCorrect={false}
            returnKeyType="go"
            enablesReturnKeyAutomatically
            onSubmitEditing={onSubmit}
            selectTextOnFocus={placeholderSelected}
            autoFocus={autoFocus}
          />
        </View>
      </Locked>
      {zone ? (
        <Pressable
          onPress={onZone}
          disabled={pending}
          accessibilityRole="button"
          accessibilityLabel={`${t("onboarding.workspace.zone", { zone })}. ${t("mobile.onb.zoneChange")}`}
          accessibilityHint={t("mobile.onb.zoneTitle")}
          hitSlop={12}
          style={({ pressed }) => [styles.zone, pressed && styles.pressed]}
        >
          <Text variant="footnote" tone="muted" numberOfLines={1} style={styles.shrink}>
            {t("onboarding.workspace.zone", { zone })}
          </Text>
          <Icon name="chev" size={14} color={c.muted} />
        </Pressable>
      ) : null}
      {hint ? <StepNote>{hint}</StepNote> : null}
    </>
  );
}

// ── The first agent's work ──────────────────────────────────────────────────

/** The faces on the work step's sky: the areas' agents, never the right hand. */
const CREW_FACE = 52;
const CREW_GAP = 8;

/** The work step's sky: every area's agent, side by side, at work while one is being made. */
export function AreaCrew({ areas, working }: { areas: readonly FirstArea[]; working: FirstArea | null }) {
  const { width } = useWindowDimensions();
  // As many as fit the screen's width less its margins, never past their own size.
  const fit = Math.floor((width - 32 - CREW_GAP * (areas.length - 1)) / areas.length);
  const size = Math.min(CREW_FACE, fit);
  return (
    <View style={styles.crew} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {areas.map((a) => {
        const agent = areaAgent(a);
        const mode: AgentMode = working === a ? "run" : "idle";
        return <AgentAvatar key={a} agent={{ ...agent.look, id: agent.id }} size={size} framed mode={mode} />;
      })}
    </View>
  );
}

/**
 * What the first agent will do (ADR 0264's addendum): first "Ask your AI" (the person's AI suggests it, or agents
 * come from another app), then the areas, each its agent's face, its title and line, and "Other" for an agent the
 * person makes. One tap goes on.
 */
export function AreaView({
  areas,
  onAsk,
  onArea,
  onOther,
  busy,
  askMarks,
}: {
  areas: readonly FirstArea[];
  onAsk: () => void;
  onArea: (area: FirstArea) => void;
  onOther: () => void;
  busy: boolean;
  /** The marks of the AIs it asks, at the end of its row. */
  askMarks: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Locked when={busy} style={styles.lists}>
      <GroupedList>
        <GroupedRow
          leading={<AgentAvatar agent={APP_AGENT} size={36} framed live={false} />}
          label={t("onboarding.areas.ask")}
          sub={t("onboarding.areas.askLine")}
          subLines={2}
          valueLeading={askMarks}
          chevron
          onPress={onAsk}
        />
      </GroupedList>
      <View>
        <GroupedHeader>{t("mobile.onb.orPick")}</GroupedHeader>
        <GroupedList>
          {areas.map((a) => {
            const agent = areaAgent(a);
            return (
              <GroupedRow
                key={a}
                leading={<AgentAvatar agent={{ ...agent.look, id: agent.id }} size={36} framed live={false} />}
                label={t(`onboarding.areas.list.${a}.title`)}
                sub={t(`onboarding.areas.list.${a}.line`)}
                subLines={2}
                chevron
                onPress={() => onArea(a)}
              />
            );
          })}
          <GroupedRow
            icon="plus"
            label={t("onboarding.areas.other")}
            sub={t("onboarding.areas.otherLine")}
            subLines={2}
            chevron
            onPress={onOther}
          />
        </GroupedList>
      </View>
    </Locked>
  );
}

/** The app's own agent, the one that asks the person's AI. */
const APP_AGENT: AgentLookInput = { color: "sky", eyes: "round", id: "agentes" };

// ── Meeting the first agent ─────────────────────────────────────────────────

/** The wall behind the agent met: other agents' faces, faint, past every edge of the band. */
const WALL_FACE = 36;
const WALL_GAP = 12;
const WALL_ROWS = 4;
/** The wall's first row, under the band's top. */
const WALL_TOP = 8;
const WALL_LOOKS: readonly AgentLookInput[] = [
  { color: "sky", eyes: "round", accessory: "cap" },
  { color: "rose", eyes: "happy", accessory: "flower" },
  { color: "amber", eyes: "wide", accessory: "beanie" },
  { color: "green", eyes: "dots", accessory: "antenna" },
  { color: "indigo", eyes: "round", accessory: "hat" },
  { color: "teal", eyes: "happy", accessory: "scarf" },
  { color: "violet", eyes: "wide", accessory: "bow" },
];

/** The wall's rows of faces, as wide as the screen and one more (every other row starts half a face in). */
function wallRows(width: number) {
  const columns = Math.ceil(width / (WALL_FACE + WALL_GAP)) + 1;
  return Array.from({ length: WALL_ROWS }, (_, row) => ({
    shifted: row % 2 === 1,
    faces: Array.from({ length: columns }, (_, col) => ({
      id: `wall-${row}-${col}`,
      look: WALL_LOOKS[(row * 3 + col) % WALL_LOOKS.length] ?? FALLBACK_LOOK,
    })),
  }));
}
const FALLBACK_LOOK: AgentLookInput = { color: "sky", eyes: "round" };

/**
 * The whole wall as one picture: each face's still frame in its tile (its sky, the tile's corner, the hairline around
 * it, as a framed `AgentAvatar` draws one), where its row puts it. One canvas for every face: a canvas each was forty
 * GPU surfaces on Android, and a push onto this step stalled behind them.
 */
function wallPicture(width: number, height: number, dark: boolean, line: string) {
  const step = WALL_FACE + WALL_GAP;
  const corner = WALL_FACE * 0.3;
  const px = PixelRatio.get();
  const edge = Skia.Paint();
  edge.setStyle(PaintStyle.Stroke);
  edge.setStrokeWidth(StyleSheet.hairlineWidth);
  edge.setColor(Skia.Color(line));
  edge.setAntiAlias(true);
  return createPicture(
    (canvas) => {
      wallRows(width).forEach((row, r) => {
        row.faces.forEach((face, c) => {
          const x = c * step - (row.shifted ? step / 2 : 0);
          const y = WALL_TOP + r * step;
          const tile = Skia.RRectXY(Skia.XYWHRect(x, y, WALL_FACE, WALL_FACE), corner, corner);
          canvas.save();
          canvas.clipRRect(tile, ClipOp.Intersect, true);
          canvas.translate(x, y);
          const frame = agentFrame(
            face.look,
            WALL_FACE,
            "idle",
            STILL_T,
            seedOf(face.id),
            true,
            { dark },
            undefined,
            dark,
            {
              px,
            },
          );
          replay(canvas, frame);
          canvas.restore();
          canvas.drawRRect(tile, edge);
        });
      });
    },
    { width, height },
  );
}

/**
 * The band of the agent's step: the agent's own sky with a wall of faint faces behind it, as the web's `Meet` (its
 * portrait), still frames (nothing moves behind the one agent that lives).
 */
export function MeetScene({ color }: { color: AgentLookInput["color"] }) {
  const { width } = useWindowDimensions();
  const { scheme, colors } = useTheme();
  const dark = scheme === "dark";
  const height = WALL_TOP + WALL_ROWS * (WALL_FACE + WALL_GAP);
  const wall = useMemo(() => wallPicture(width, height, dark, colors.line), [width, height, dark, colors.line]);
  return (
    <View style={StyleSheet.absoluteFill}>
      <Sky color={color} depth={0.9} fade={0.7} style={StyleSheet.absoluteFill} />
      <View style={styles.wall}>
        <Canvas style={{ width, height }}>
          <Picture picture={wall} />
        </Canvas>
      </View>
    </View>
  );
}

/** The agent met, large, on its band's edge. */
export function MeetHero({ agent, mode }: { agent: StepAgent; mode: AgentMode }) {
  return <AgentAvatar agent={{ ...agent.look, id: agent.id }} size={112} mode={mode} name={agent.name} />;
}

/** An app the first agent works in, as its row shows it. */
export interface StepApp {
  id: string;
  label: string;
  def: Pick<ConnectorDef, "iconUrl" | "brandColor"> | null;
  /** Connected here: its account, and when the routine it brought runs. */
  connected: { account: string; when: string | null } | null;
}

/**
 * Meeting the first agent: what it does (the title and line, the scaffold's), then the apps it works in, each with
 * Connect or "✓ Connected" and its account. "Other" asks the agent's name and what it does first. Continue never waits
 * for an app: the apps can come later.
 */
export function AgentView({
  label,
  apps,
  onConnect,
  connecting,
  custom,
  busy,
  agentColor,
}: {
  /** The agent's color: its work on a row (an app being connected) turns in it. */
  agentColor: AgentLookInput["color"];
  /** Over the apps: where this agent's work happens ("Onde os clientes escrevem"). */
  label: string;
  apps: readonly StepApp[];
  onConnect: (app: StepApp) => void;
  /** The app being connected now. */
  connecting: string | null;
  /** "Other", before its agent is made: its name and what it does. */
  custom: {
    name: string;
    does: string;
    onName: (v: string) => void;
    onDoes: (v: string) => void;
    /** The name's field takes the keyboard as the step opens (not in a picture of it). */
    autoFocus?: boolean;
  } | null;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const waiting = custom !== null && (custom.name.trim() === "" || custom.does.trim() === "");
  return (
    <Locked when={busy} style={styles.lists}>
      {custom ? (
        <View style={styles.form}>
          <AuthField
            value={custom.name}
            onChangeText={custom.onName}
            placeholder={t("onboarding.meet.name")}
            accessibilityLabel={t("onboarding.meet.name")}
            autoCapitalize="words"
            maxLength={60}
            returnKeyType="next"
            autoFocus={custom.autoFocus ?? true}
          />
          <AuthField
            value={custom.does}
            onChangeText={custom.onDoes}
            placeholder={t("onboarding.meet.does")}
            accessibilityLabel={t("onboarding.meet.does")}
            multiline
            minHeight={88}
            maxLength={500}
          />
        </View>
      ) : null}
      {apps.length > 0 ? (
        <View>
          <GroupedHeader>{custom ? t("onboarding.meet.appsUsed") : label}</GroupedHeader>
          <GroupedList>
            {apps.map((app) => {
              const on = app.connected;
              return (
                <GroupedRow
                  key={app.id}
                  leading={<ConnectorIcon def={app.def} label={app.label} size={30} />}
                  label={app.label}
                  {...(on
                    ? {
                        sub: on.when
                          ? t("onboarding.meet.account", { account: on.account, when: on.when })
                          : on.account,
                        value: t("onboarding.meet.connected"),
                        valueTone: "ok" as const,
                        valueLeading: <Icon name="check" size={16} color={c.ok} />,
                      }
                    : connecting === app.id
                      ? { value: "", valueLeading: <PixelOrbit color={agentColor} size={16} /> }
                      : waiting
                        ? {}
                        : { action: { label: t("onboarding.meet.connect"), onPress: () => onConnect(app) } })}
                />
              );
            })}
          </GroupedList>
        </View>
      ) : null}
    </Locked>
  );
}

// ── The plan ────────────────────────────────────────────────────────────────

/** The ink over the night band, in both themes. */
export const NIGHT_INK = "#ffffff";
/** The marks on the night band, beside the sleeping agent. */
const BAND_MARK = 32;

/** The plan step's band: the team's night (`NightSky`). */
export function NightScene() {
  return <NightSky fade={1} style={[StyleSheet.absoluteFill, { backgroundColor: NIGHT_GROUND }]} />;
}

/**
 * On the night band's edge: the first agent asleep among the places the next ones can take (the web's plan band, ADR
 * 0264), joined by dotted lines.
 */
export function NightCrew({ agent, places }: { agent: StepAgent; places: readonly FirstArea[] }) {
  const half = Math.ceil(places.length / 2);
  const mark = (a: FirstArea) => (
    <View key={a} style={styles.bandMark}>
      <Icon name={AREA_ICON[a]} size={16} color={NIGHT_INK} />
    </View>
  );
  return (
    <View style={styles.night} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {places.slice(0, half).map(mark)}
      <AgentAvatar agent={{ ...agent.look, id: agent.id }} size={72} mode="sleep" ground="dark" />
      {places.slice(half).map(mark)}
    </View>
  );
}

/**
 * The plan, in words only where the app can't take it (App Store 3.1.1): the first agent with its apps, asleep until
 * the plan, and the way into the workspace. The scaffold says who the team starts with and what they deliver today.
 */
export function PlanView({
  agent,
  agentTitle,
  appsLine,
  sleepLine,
}: {
  agent: StepAgent;
  /** "Iara, do atendimento". */
  agentTitle: string;
  /** "Gmail conectado", or that the apps come later. */
  appsLine: string;
  /** Why it sleeps: a plan. */
  sleepLine: string;
}) {
  const { t } = useTranslation();
  return (
    <GroupedList>
      <GroupedRow
        leading={<AgentAvatar agent={{ ...agent.look, id: agent.id }} size={36} framed live={false} />}
        label={agentTitle}
        sub={appsLine}
      />
      <GroupedRow icon="moon" label={t("mobile.onb.sleeping")} sub={sleepLine} subLines={0} />
    </GroupedList>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  bold: { fontWeight: "600" },
  pressed: { opacity: 0.6 },
  // The step's action at the bottom, the full width.
  action: { alignSelf: "stretch" },
  spaced: { marginTop: 8 },
  tiles: { gap: 12 },
  // The strip edge to edge inside the tile's padding; the words under it on the tile's own margin.
  tile: { padding: PURPOSE_PAD },
  words: { paddingHorizontal: 8, paddingTop: 12, paddingBottom: 4, gap: 4 },
  nameRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  logo: {
    width: LOGO,
    height: LOGO,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  logoImage: { width: LOGO, height: LOGO },
  zone: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingTop: 8,
    maxWidth: "100%",
  },
  crew: { flexDirection: "row", alignItems: "flex-end", justifyContent: "center", gap: CREW_GAP },
  lists: { gap: 24 },
  form: { gap: 8 },
  wall: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: 0.22,
    overflow: "hidden",
  },
  night: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 },
  bandMark: {
    width: BAND_MARK,
    height: BAND_MARK,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255, 255, 255, 0.14)",
  },
});

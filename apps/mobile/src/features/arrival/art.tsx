import { agentGrammar } from "@agenteschat/client/lib/grammar";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, View } from "react-native";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { AgentAvatar, Count, Icon, PixelOrbit, Text, useTheme } from "@/ui";
import type { PermissionKind } from "./logic";
import { type ArrivalAgent, ArtCard, Bubble, TextBar } from "./parts";

/*
 * The welcome's pictures (ADR 0264's addendum), drawn from the app's own parts on the sky: someone standing on the sky's
 * edge, and small copies of what the page talks about (a voice message, a photo, a map, a channel list, a wiki page,
 * a memory, the lock screen). Pure drawings: hidden from screen readers by the frame that holds them, the page's words
 * say it all. Sample words are never real data (the web's `arrival.welcome.*` and `mobile.arrival.tour.*`).
 */

/** The figure standing on the edge of a page's sky. */
const STANDING = 72;
/** A face in a small row of a picture. */
const FACE = 24;

/** Words in a picture: the sample's language, the app's sizes. */
export interface TourWords {
  org: string;
  first: string;
  personal: boolean;
  lead: ArrivalAgent;
  hand: ArrivalAgent;
}

/* ---------- the system's questions ---------- */

/** The picture over a permission page: an agent, and what the question is for beside it. */
export function PermissionArt({ kind, agent }: { kind: PermissionKind; agent: ArrivalAgent }) {
  return (
    <View style={styles.stand}>
      {kind === "mic" ? <VoiceNote /> : kind === "photos" ? <Photos /> : <MapTile />}
      <AgentAvatar agent={agent.look} size={STANDING} framed={false} />
    </View>
  );
}

/** The wave's bars, each with a name of its own for its key. */
const WAVE = [6, 12, 18, 10, 16, 22, 12, 8, 16, 10, 6].map((h, n) => ({ id: `bar-${n}`, h }));

/** A voice message as the conversation shows it: the play button and its wave. */
function VoiceNote() {
  const { colors } = useTheme();
  const bars = WAVE;
  return (
    <ArtCard style={[styles.voice, styles.rightUp]}>
      <View style={[styles.play, { backgroundColor: colors.agent }]}>
        <Icon name="play" size={16} color={colors.onAgent} />
      </View>
      <View style={styles.wave}>
        {bars.map((bar) => (
          <View key={bar.id} style={[styles.waveBar, { height: bar.h, backgroundColor: colors.agent }]} />
        ))}
      </View>
    </ArtCard>
  );
}

/** A photo in the library: a hill and a sun, in the theme's own colors. */
function Picture({ size, tilt }: { size: number; tilt: number }) {
  const { colors } = useTheme();
  return (
    <ArtCard
      style={[
        styles.picture,
        { width: size, height: size * 0.78, borderColor: colors.raised, transform: [{ rotate: `${tilt}deg` }] },
      ]}
    >
      <Svg width="100%" height="100%" viewBox="0 0 100 78" preserveAspectRatio="xMidYMid slice">
        <Rect x={0} y={0} width={100} height={78} fill={colors.agentSoft} />
        <Circle cx={74} cy={22} r={8} fill={colors.warn} opacity={0.8} />
        <Path d="M0 60 C 20 40, 40 44, 56 56 S 86 50, 100 44 L 100 78 L 0 78 Z" fill={colors.ok} opacity={0.55} />
        <Path d="M0 70 C 24 58, 52 62, 100 66 L 100 78 L 0 78 Z" fill={colors.ok} opacity={0.85} />
      </Svg>
    </ArtCard>
  );
}

function Photos() {
  return (
    <>
      <View style={[styles.float, styles.leftUp]}>
        <Picture size={88} tilt={-8} />
      </View>
      <View style={[styles.float, styles.rightUp]}>
        <Picture size={84} tilt={6} />
      </View>
      <View style={[styles.float, styles.rightLow]}>
        <Picture size={64} tilt={-4} />
      </View>
    </>
  );
}

/** A corner of a map with the place's pin, as an agent's location request shows it. */
function MapTile() {
  const { colors } = useTheme();
  return (
    <View style={[styles.float, styles.rightUp]}>
      <ArtCard style={styles.map}>
        <Svg width="100%" height="100%" viewBox="0 0 100 84">
          <Rect x={0} y={0} width={100} height={84} fill={colors.raised} />
          <Rect x={62} y={48} width={30} height={26} rx={4} fill={colors.ok} opacity={0.3} />
          <Path d="M-4 58 L 104 34" stroke={colors.line2} strokeWidth={8} />
          <Path d="M38 -4 L 52 88" stroke={colors.line2} strokeWidth={6} />
        </Svg>
        <View style={styles.pin}>
          <Icon name="pin" size={28} color={colors.agent} />
        </View>
      </ArtCard>
    </View>
  );
}

/* ---------- the tour ---------- */

/**
 * 1 · The right hand says hello, the first agent beside it: its words just over the two, on the speaker's side, so a
 * taller sky (a pager's pages are as tall as its tallest) never lifts them away from it.
 */
export function HelloArt({ words }: { words: TourWords }) {
  const { t } = useTranslation();
  const who = { first: words.first, ...agentGrammar(words.hand.name) };
  return (
    <View style={styles.stand}>
      <Bubble
        text={words.first ? t("arrival.welcome.hello.say", who) : t("arrival.welcome.hello.sayNoName", who)}
        style={styles.bubbleLeft}
      />
      <View style={styles.pair}>
        <AgentAvatar agent={words.hand.look} size={88} framed={false} name={words.hand.name} />
        <AgentAvatar agent={words.lead.look} size={56} framed={false} name={words.lead.name} />
      </View>
    </View>
  );
}

/** 2 · An agent's computer: its live line where the phone shows it, and its screen live. */
export function ComputerArt({ words }: { words: TourWords }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <View style={styles.column}>
      <View style={[styles.island, { backgroundColor: colors.ink }]}>
        <AgentAvatar agent={words.lead.look} size={FACE} live={false} />
        <View style={styles.grow}>
          <Text variant="footnote" style={[styles.semibold, { color: colors.bg }]} numberOfLines={1}>
            {words.lead.name}
          </Text>
          <Text variant="caption" style={{ color: colors.faint }} numberOfLines={1}>
            {t("mobile.arrival.tour.doing")}
          </Text>
        </View>
        <PixelOrbit size={12} color={words.lead.look.color} />
      </View>
      <ArtCard style={styles.screen}>
        <View style={styles.screenTop}>
          <View style={[styles.liveDot, { backgroundColor: colors.danger }]} />
          <Text variant="caption" tone="muted">
            {t("mobile.arrival.tour.live")}
          </Text>
        </View>
        <View style={styles.lines}>
          <TextBar width="70%" strong />
          <TextBar width="88%" />
          <View style={[styles.lit, { backgroundColor: colors.agentSoft }]}>
            <TextBar width="56%" strong />
          </View>
          <TextBar width="64%" />
        </View>
        <View style={styles.screenFace}>
          <AgentAvatar agent={words.lead.look} size={FACE} live={false} />
        </View>
      </ArtCard>
    </View>
  );
}

/** 3 · The channels, each about one thing, the agents answering in them. */
export function ChannelsArt({ words, times }: { words: TourWords; times: [string, string, string, string] }) {
  const { t } = useTranslation();
  const list = words.personal ? "arrival.welcome.channels.listPersonal" : "arrival.welcome.channels.list";
  const lines = words.personal ? "mobile.arrival.tour.linesPersonal" : "mobile.arrival.tour.lines";
  const answer = words.personal ? "arrival.welcome.channels.answerPersonal" : "arrival.welcome.channels.answer";
  const rows = (["a", "b", "c", "d"] as const).map((k, i) => ({
    key: k,
    name: t(`${list}.${k}`),
    line: k === "b" ? `${words.lead.name}: ${t(answer)}` : t(`${lines}.${k}`),
    time: times[i] ?? "",
    unread: k === "b" ? 2 : 0,
  }));
  return (
    <ArtCard style={styles.list}>
      {rows.map((row, i) => (
        <ArtRow key={row.key} first={i === 0}>
          <Icon name="hash" size={20} />
          <View style={styles.grow}>
            <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
              {row.name}
            </Text>
            <Text variant="caption" tone="muted" numberOfLines={1}>
              {row.line}
            </Text>
          </View>
          <View style={styles.end}>
            <Text variant="caption" tone="faint">
              {row.time}
            </Text>
            {row.unread ? <Count value={row.unread} inverted /> : null}
          </View>
        </ArtRow>
      ))}
    </ArtCard>
  );
}

/** 4 · The wiki: three pages, the front one with what an agent wrote today. */
export function WikiArt({ words }: { words: TourWords }) {
  const { t } = useTranslation();
  const pages = words.personal ? "arrival.welcome.wiki.pagesPersonal" : "arrival.welcome.wiki.pages";
  const wrote = words.personal ? "mobile.arrival.tour.wrotePersonal" : "mobile.arrival.tour.wrote";
  return (
    <View style={styles.pages}>
      <ArtCard style={[styles.page, styles.pageLeft]}>
        <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
          {t(`${pages}.left`, { org: words.org })}
        </Text>
      </ArtCard>
      <ArtCard style={[styles.page, styles.pageRight]}>
        <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
          {t(`${pages}.right`, { org: words.org })}
        </Text>
      </ArtCard>
      <ArtCard style={[styles.page, styles.pageFront]}>
        <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
          {t(`${pages}.front`, { org: words.org })}
        </Text>
        <View style={styles.lines}>
          <TextBar width="92%" />
          <TextBar width="80%" />
          <TextBar width="86%" />
        </View>
        <View style={styles.note}>
          <AgentAvatar agent={words.lead.look} size={16} live={false} />
          <Text variant="caption" tone="muted" style={styles.grow} numberOfLines={2}>
            {t(wrote, { name: words.lead.name })}
          </Text>
        </View>
      </ArtCard>
    </View>
  );
}

/** 5 · What the agents keep from each conversation, and who kept it when. */
export function MemoryArt({ words }: { words: TourWords }) {
  const { t } = useTranslation();
  const notes = words.personal ? "arrival.welcome.memory.notesPersonal" : "arrival.welcome.memory.notes";
  const rows = [
    { key: "a", by: words.hand, when: "savedToday" },
    { key: "b", by: words.lead, when: "savedToday" },
    { key: "c", by: words.hand, when: "savedYesterday" },
    { key: "d", by: words.lead, when: "savedMonday" },
  ] as const;
  return (
    <ArtCard style={styles.list}>
      {rows.map((row, i) => (
        <ArtRow key={row.key} first={i === 0}>
          <AgentAvatar agent={row.by.look} size={28} live={false} />
          <View style={styles.grow}>
            <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
              {t(`${notes}.${row.key}`, { org: words.org, first: words.first })}
            </Text>
            <Text variant="caption" tone="muted" numberOfLines={1}>
              {t(`mobile.arrival.tour.${row.when}`, { name: row.by.name })}
            </Text>
          </View>
        </ArtRow>
      ))}
    </ArtCard>
  );
}

/** 6 · The lock screen: a routine's summary at 9, and an agent asking for an ok, with its two buttons. */
export function LockArt({
  words,
  date,
  clock,
  nine,
}: {
  words: TourWords;
  /** Today, as the lock screen says it ("quarta-feira, 10 de dezembro"). */
  date: string;
  /** The lock screen's clock. */
  clock: string;
  /** When the routine ran. */
  nine: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const routine = words.personal ? "arrival.welcome.routines.routinePersonal" : "arrival.welcome.routines.routine";
  const routineText = words.personal
    ? "arrival.welcome.routines.routineTextPersonal"
    : "arrival.welcome.routines.routineText";
  const ask = words.personal ? "arrival.welcome.routines.askPersonal" : "arrival.welcome.routines.ask";
  return (
    <View style={styles.column}>
      <View style={styles.clock}>
        <Text variant="footnote" tone="ink2">
          {date}
        </Text>
        <Text style={[styles.time, { color: colors.ink }]}>{clock}</Text>
      </View>
      <ArtCard style={styles.notice}>
        <AgentAvatar agent={words.hand.look} size={28} live={false} />
        <View style={styles.grow}>
          <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
            {t(routine)}
          </Text>
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {t(routineText)}
          </Text>
        </View>
        <Text variant="caption" tone="faint">
          {nine}
        </Text>
      </ArtCard>
      <ArtCard style={styles.notice}>
        <AgentAvatar agent={words.lead.look} size={28} live={false} />
        <View style={styles.grow}>
          <Text variant="footnote" style={styles.semibold} numberOfLines={1}>
            {t("arrival.welcome.routines.asks", { name: words.lead.name })}
          </Text>
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {t(ask)}
          </Text>
          <View style={styles.choices}>
            <View style={[styles.choice, { backgroundColor: colors.sunken }]}>
              <Text variant="caption" style={styles.semibold}>
                {t("arrival.welcome.routines.approve")}
              </Text>
            </View>
            <View style={[styles.choice, { backgroundColor: colors.sunken }]}>
              <Text variant="caption" style={styles.semibold}>
                {t("arrival.welcome.routines.refuse")}
              </Text>
            </View>
          </View>
        </View>
        <Text variant="caption" tone="faint">
          {t("mobile.arrival.tour.now")}
        </Text>
      </ArtCard>
    </View>
  );
}

/** 7 · Everyone ready: the right hand and the first agent, happy. */
export function ReadyArt({ words }: { words: TourWords }) {
  return (
    <View style={styles.pair}>
      <AgentAvatar agent={words.hand.look} size={80} framed={false} expression="happy" name={words.hand.name} />
      <AgentAvatar agent={words.lead.look} size={56} framed={false} expression="happy" name={words.lead.name} />
    </View>
  );
}

/** A row of a picture's list: a hairline over every row but the first. */
function ArtRow({ first, children }: { first: boolean; children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View
      style={[styles.row, !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.separator }]}
    >
      {children}
    </View>
  );
}

const ANDROID = Platform.OS === "android";

const styles = StyleSheet.create({
  // The figures stand at the bottom of the art, on the sky's edge; what floats around them is placed by hand.
  stand: { width: "100%", height: "100%", alignItems: "center", justifyContent: "flex-end" },
  column: { width: "100%", alignItems: "center", gap: 12, paddingHorizontal: 24 },
  pair: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  float: { position: "absolute" },
  leftUp: { left: "8%", top: "18%" },
  rightUp: { position: "absolute", right: "8%", top: "12%" },
  rightLow: { right: "16%", top: "52%" },
  bubbleLeft: { alignSelf: "flex-start", marginLeft: 24, marginBottom: 12 },
  voice: { flexDirection: "row", alignItems: "center", gap: 8, padding: 8, paddingRight: 12, borderRadius: 24 },
  play: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  wave: { flexDirection: "row", alignItems: "center", gap: 4 },
  waveBar: { width: 3, borderRadius: 2 },
  // A printed photo's white edge.
  picture: { borderRadius: 12, borderWidth: 4 },
  map: { width: 112, height: 96, borderRadius: 16 },
  pin: { position: "absolute", left: 36, top: 16 },
  island: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 24,
    width: 248,
  },
  grow: { flex: 1, minWidth: 0 },
  semibold: { fontWeight: "600" },
  screen: { width: 248, padding: 12, gap: 8 },
  screenTop: { flexDirection: "row", alignItems: "center", gap: 4 },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
  lines: { gap: 8 },
  lit: { paddingVertical: 4, paddingHorizontal: 4, marginHorizontal: -4, borderRadius: 4 },
  screenFace: { position: "absolute", right: 12, bottom: 12 },
  list: { width: 296, maxWidth: "88%" },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 8 },
  end: { alignItems: "flex-end", gap: 4 },
  pages: { width: 296, height: 176, maxWidth: "88%" },
  page: { position: "absolute", padding: 12, gap: 8 },
  pageLeft: { left: 0, top: 16, width: 136, height: 128, transform: [{ rotate: "-6deg" }] },
  pageRight: { right: 0, top: 4, width: 144, height: 128, transform: [{ rotate: "5deg" }] },
  pageFront: { left: 40, right: 40, top: 32, bottom: 0 },
  note: { flexDirection: "row", alignItems: "flex-start", gap: 4, marginTop: 4 },
  clock: { alignItems: "center" },
  time: { fontSize: 56, lineHeight: 64, fontWeight: ANDROID ? "400" : "600", letterSpacing: -1 },
  notice: {
    width: 296,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    padding: 12,
  },
  choices: { flexDirection: "row", gap: 8, marginTop: 8 },
  choice: { flex: 1, alignItems: "center", paddingVertical: 4, borderRadius: 8 },
});

import { createContext, type ReactNode, useContext } from "react";
import type { ViewStyle } from "react-native";
import { corners, RADIUS } from "@/ui/radius";

/**
 * A card under someone else's words in a conversation of bubbles: it is a bubble of the same message, so it takes the
 * bubble's fill (and its light edge over a background) instead of the raised surface and its shadow (`useSurface`),
 * the one gap under the part above it as every part of the message. Null elsewhere (a conversation of lines, my own row, Atividade, Início).
 */
export interface BubblePart {
  fill: string;
  /** The bubble's face over its fill (`bubbleFace`), so the card lies in the same light as the words above it. */
  face?: string;
  edge: ViewStyle | null;
}
export const BubblePartContext = createContext<BubblePart | null>(null);
export const useBubblePart = () => useContext(BubblePartContext);

/**
 * A conversation's one shape, for every bubble and every card in a message (its tools, what it changed, a request, a
 * file, its work, a proposal): the bubbles' 18 on three corners and the top left cut (6), on the side the words come
 * from (my bubbles mirror it, top right). The same wherever it stands in a run: no corner squares off to join the
 * next one.
 */
export const MESSAGE_CARD_CORNERS = corners(RADIUS.sm, RADIUS.xl, RADIUS.xl, RADIUS.xl);

/** A card in a bubble group: the conversation's one shape, as the bubbles above it. */
export const BUBBLE_PART_CORNERS = MESSAGE_CARD_CORNERS;

/** Someone else's bubble: the conversation's one shape. */
export const THEIR_BUBBLE_CORNERS = MESSAGE_CARD_CORNERS;

/** My bubble, on the right: the same shape mirrored, its top right cut. */
export const MY_BUBBLE_CORNERS = corners(RADIUS.xl, RADIUS.sm, RADIUS.xl, RADIUS.xl);

/**
 * A message in bubbles with no words whose one card is a request (an approval, a question, a secret): its name (`who`)
 * leads the card's first line. Null elsewhere.
 */
export interface BubbleHead {
  /** The message's name line. */
  who: ReactNode;
}
export const BubbleHeadContext = createContext<BubbleHead | null>(null);
export const useBubbleHead = () => useContext(BubbleHeadContext);

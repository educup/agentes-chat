import { ValidationError } from "./errors";
import type { JudgeQuestion } from "./judge";

export const VERCEL_DECISIONS_URL = "https://ai-gateway.vercel.sh";
export const JEV_MAX_FALLBACKS = 8;

export interface JevGatewaySettings {
  model: string;
  fallbacks: string[];
}

export interface JevDecisionModel {
  id: string;
  name: string;
  images: boolean;
}

export const DECISION_MODEL_ID = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i;
const HOUR = 60 * 60_000;

export const jevGatewayCheckUnavailable = () =>
  new ValidationError("Couldn't verify the gateway key. Try again.", "jev_gateway_check_unavailable");

export const jevCatalogUnavailable = () =>
  new ValidationError("The decision model list is unavailable. Try again shortly.", "jev_models_unavailable");

export const jevModelRefused = () =>
  new ValidationError("The gateway could not run the selected decision model.", "jev_model_refused");

export const jevModelInvalid = () =>
  new ValidationError("Choose distinct decision models from the gateway's list.", "jev_model_invalid");

/** The public list identifies native evaluation models and their input modalities in the same response. */
function decisionModelsOf(value: unknown): JevDecisionModel[] {
  const list = (value as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) return [];
  const models = new Map<string, JevDecisionModel>();
  for (const entry of list.slice(0, 2000)) {
    const row = entry as { id?: unknown; name?: unknown; type?: unknown; modalities?: { input?: unknown } } | null;
    if (
      row?.type !== "evaluation" ||
      typeof row.id !== "string" ||
      row.id.length > 160 ||
      !DECISION_MODEL_ID.test(row.id)
    )
      continue;
    const name = typeof row.name === "string" ? row.name.trim().slice(0, 100) : "";
    models.set(row.id, {
      id: row.id,
      name: name || row.id,
      images: Array.isArray(row.modalities?.input) && row.modalities.input.includes("image"),
    });
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** On demand, shared by the settings form and decision calls. A failed refresh keeps the last good list. */
export function createJevDecisionCatalog(read: typeof fetch, now: () => number) {
  let models: JevDecisionModel[] = [];
  let next = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | undefined;
  return async (waitForFirst = true) => {
    if (now() >= next && !reading) {
      reading = (async () => {
        try {
          const response = await read(`${VERCEL_DECISIONS_URL}/v1/models`, {
            signal: AbortSignal.timeout(3000),
            redirect: "error",
            verbose: false,
          });
          if (!response.ok) throw jevCatalogUnavailable();
          const latest = decisionModelsOf(await response.json());
          if (latest.length === 0) throw jevCatalogUnavailable();
          models = latest;
          next = now() + HOUR;
        } catch {
          next = now() + 60_000;
        }
      })().finally(() => {
        reading = undefined;
      });
    }
    // Live decisions use a cached list or fall through immediately while the first refresh runs.
    if (models.length === 0 && waitForFirst) await reading;
    if (models.length === 0) throw jevCatalogUnavailable();
    return models;
  };
}

type DecisionAnswer = Record<string, unknown>;
const record = (value: unknown): value is DecisionAnswer =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function probabilitiesOf(value: unknown, choices: ReadonlySet<string>): value is DecisionAnswer {
  if (!record(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, probability]) => choices.has(key) && inRange(probability, 0, 1));
}

/** Check the fields that the router and judge use before either can interpret missing numbers as zero. */
export function gatewayAnswersOf(questions: Record<string, JudgeQuestion>, answers: unknown) {
  if (!record(answers)) return null;
  const picked: DecisionAnswer[] = [];
  for (const [id, question] of Object.entries(questions)) {
    const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
    if (!record(answer)) return null;
    if (answer.type !== "refusal" && !matchesQuestion(question, answer)) return null;
    picked.push(answer);
  }
  return picked;
}

function matchesQuestion(question: JudgeQuestion, answer: DecisionAnswer) {
  if (answer.type !== undefined && answer.type !== question.type) return false;
  if (answer.confidence !== undefined && !inRange(answer.confidence, 0, 1)) return false;
  switch (question.type) {
    case "noul":
      return inRange(answer.noul, 0, 1);
    case "choice": {
      const choices = new Set(Object.keys(question.criteria));
      return (
        typeof answer.choice === "string" &&
        choices.has(answer.choice) &&
        probabilitiesOf(answer.probabilities, choices) &&
        Object.hasOwn(answer.probabilities, answer.choice)
      );
    }
    case "score": {
      const levels = new Set(question.criteria.map((_, index) => String(index)));
      return inRange(answer.score, 0, levels.size - 1) && probabilitiesOf(answer.probabilities, levels);
    }
    case "box": {
      const box = answer.box;
      return (
        record(box) &&
        inRange(box.top, 0, 1) &&
        inRange(box.left, 0, 1) &&
        inRange(box.bottom, box.top, 1) &&
        inRange(box.right, box.left, 1)
      );
    }
  }
}

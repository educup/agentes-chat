import { ValidationError } from "./errors";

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
  return async () => {
    if (now() >= next && !reading) {
      reading = (async () => {
        try {
          const response = await read(`${VERCEL_DECISIONS_URL}/v1/models`, {
            signal: AbortSignal.timeout(3000),
            redirect: "error",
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
    // An expired list can serve calls while a background refresh is underway.
    if (models.length === 0) await reading;
    if (models.length === 0) throw jevCatalogUnavailable();
    return models;
  };
}

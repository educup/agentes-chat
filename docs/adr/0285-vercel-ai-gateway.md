# 0285. Vercel AI Gateway for models and decisions

- Status: Partially accepted. Decisions through the gateway and the Jev settings form are accepted (phases 1d and 2c). The model provider, system tasks and shared provider key stay proposed.
- Date: 2026-12-09
- Extends: ADR 0007 (credentials), ADR 0028 (calibrated judgments), ADR 0073 (the installation's Jev key), ADR 0074 (router chain), ADR 0087 (model lists), ADR 0146 (workspace endpoints), ADR 0174 (multiple APIs on one provider)

## Context

A self-hosted installation can run decisions through TypeSafe or OpenRouter. Vercel AI Gateway also serves dedicated decision models, including Jev, behind the same System One protocol. Its language models use other APIs, with different credentials, usage accounting and model capabilities in agentes.chat.

## Decision

### 1–4. Language models and system tasks (proposed)

A `vercel` provider would list language models under `vercel:<creator>/<model>`, use the Anthropic Messages or OpenAI Chat Completions adapter, and carry routing options with its workspace credential. The provider catalog would supply context windows, modalities, capabilities and prices. Workspace system tasks would pick models from that catalog when there is a gateway key. Custom endpoint routing is a separate change.

Requests must omit Custom Reporting. This includes reporting and attribution headers that the gateway charges for, as well as reporting fields such as `user` and `tags`.

### 5. Decisions through the gateway (accepted)

- **Connection and permissions.** Vercel AI Gateway is a third route in the installation owner's Jev card on web and phone. It uses `POST https://ai-gateway.vercel.sh/typesafe/v1/systemone` and retains the keyed System One questions and answers. The saved gateway key has the same scope and encryption as the current Jev key. The existing `TYPESAFE_API_KEY` precedence still governs an installation with that variable set.
- **Catalog and selection.** The server reads the public `GET /v1/models` endpoint and retains native `evaluation` entries. This supplies canonical slugs and advertised image support together. The list is cached for an hour, refreshed on demand and retried after a minute if the refresh fails. Settings can wait for the first fetch. Live calls start a cold refresh in the background and fall through immediately, keeping the router's decision timeout independent of catalog latency. Owners pick a primary model and up to eight distinct ordered execution fallbacks, or an empty list. All choices are checked against the catalog. `providerOptions.gateway.models` carries the ordered fallbacks. `only` lists the makers of the eligible chain.
- **Storage.** The existing Jev record holds a versioned sealed value with the gateway key, primary model and fallbacks. Old plaintext key values still open using the same envelope. A model-only edit checks the existing key and uses a conditional update so it cannot restore a key that was concurrently removed or replaced. A timeout, rate limit, outage or malformed probe returns a retryable error and preserves the saved configuration. An explicit credit refusal still saves the key and displays the out-of-credit state. Rechecking a saved key uses the same probe policy and surfaces a retryable failure on both cards without changing its health. Phase 2b can resolve a workspace provider credential at the connection boundary instead of storing a second key. That work must define who can choose a workspace credential for installation-wide use.
- **Requests.** The gateway transport builds its own headers and request from an allowlist. This excludes Custom Reporting fields and headers, arbitrary provider options, and reasoning effort. Both fetches explicitly disable Bun's verbose request logging so debug output cannot disclose the Bearer key. It sends images only to the eligible image-capable part of the chain. Box calls are limited to image-capable TypeSafe models until forwarding is verified for other makers. If the selected chain has no compatible model, the caller uses its existing no-answer path.
- **Judgments and failures.** Dedicated decision models are the only configurable options. A successful HTTP response must contain valid values for every requested question type. Choice and Score need nonempty probability maps. Each Choice needs a probability for the selected choice, and zero probabilities and fractional scores are valid. Every explicitly reported answering model must be part of the eligible chain, including on uncalibrated and vision requests. Calibrated requests also discard zero-confidence judgments. Malformed answers fall through as provider failures. Gateway health follows the HTTP status and structured error codes, so only explicit authentication or credit refusals can put the key in those states. Model and request restrictions use the existing fallback path without affecting key health.
- **Usage.** The judge and router record the gateway provider and the answering model. The Jev cards on web and phone show the same localized monthly decision count and cost. A reported cost of zero is preserved. If gateway cost is missing, usage records zero rather than applying TypeSafe's price to an unrelated model.
- **Rollout.** The implementation stands on its own and can be reconciled with [upstream PR #1955](https://github.com/agentes-chat/agentes-chat/pull/1955) if that PR lands. Tests use a fake gateway, including the probe and both live decision consumers. Live compatibility and latency for gateway vision remain to be verified.

## Alternatives considered

- Translating to the OpenAI-compatible Decisions API would require mapping named questions and answers plus checking image and box support independently. Keep the existing System One shape while that surface meets these needs.
- Confidence-triggered fallbacks can make a second paid decision after a successful response. This phase uses ordered fallbacks for execution errors.
- Language-model fallbacks can return decisions without calibrated confidence. The catalog selection is limited to evaluation models.

## References

[Vercel TypeSafe-compatible API](https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe) · [Model fallbacks](https://vercel.com/docs/ai-gateway/models-and-providers/model-fallbacks) · [Decision fallbacks](https://vercel.com/docs/ai-gateway/models-and-providers/decision-fallbacks)

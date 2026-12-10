# 0146. A workspace's own model endpoint ("Outro provedor")

- Status: Accepted (built). Amended 2026-12-07: §7 (models that read pictures).
- Date: 2026-11-04
- Extends: ADR 0007 (provider keys sealed per org), 0012 (budget reservations), 0087 (OpenRouter's Chat Completions adapter)
- Code: providers `custom.ts` (`createCustomProvider`, `listEndpointModels`, `parseEndpointModels`), `catalog.ts` (`custom` in `PROVIDERS`, `customModelId`, `parseCustomModel`, `setCustomModels`, `customModelOf`, `ModelInfo.unpriced` and `endpoint`), `openrouter.ts` (`compatible`), `types.ts` (`StreamOptions.endpoint`); engine `endpoints.ts` (`endpointAddress`, `cleanEndpointModels`, `loadEndpointModels`, `listEndpoint`, `checkEndpoint`, `updateEndpointModels`, `allowsPrivateEndpoints`, `endpointOrgsOf`, `pickerEndpoint`), `credentials.ts` (`createCredential` with `endpoint`, `modelInfoFor` and `pickerModels` by organization), `gateway.ts` (the model's own credential, `OrgCall.tools`), `agents.ts`; db `schema/agents.ts` (`StoredEndpoint` in `provider_credentials.options`, no migration); config `MODEL_ENDPOINTS_PRIVATE`; server `routes/app/agents.ts` (`POST …/credentials` with `endpoint` and `checks`, `POST …/credentials/endpoint-models`, `PUT …/credentials/{id}/models`, endpoint models on `GET /models`), `credential-view.ts`, `management.ts`, `start.ts`; client `lib/endpoints.ts`, `lib/providers.ts` (`modelChoices` by endpoint); web `components/ai/EndpointForm.tsx`, `ConnectAiSteps.tsx` (`KeyPanel`), `ConnectAi.tsx`, `pages/SettingsPage.tsx`, `pages/agent/SettingsTab.tsx`; phone `features/ai/EndpointForm.tsx`, `ConnectAiSteps.tsx`, `features/agents/AgentProfileScreen.tsx`

## Context

A workspace uses gateways that speak OpenAI's or Anthropic's API at another address (OpenGateway, LiteLLM) and model APIs the catalog doesn't carry. Self-hosters run their own models next to the server (Ollama, vLLM, LM Studio). Each catalog provider is a code change (a `PROVIDERS` entry and prices); these are addresses an admin types.

## Decision

### 1. An endpoint is a credential of provider `custom`

"Outro provedor (compatível com OpenAI ou Claude)" under Chave de API (Connect AI and Settings › Chaves de IA) adds a `provider_credentials` row of provider `custom`. Its key is sealed like every provider key (envelope encryption, never returned, ADR 0007); a server that takes no key gets the word `none`, which the SDKs require, and the row shows no key hint. Its `options.endpoint` holds what isn't secret: the API style (`openai`: Chat Completions, `anthropic`: Messages), the base address as that API's SDK takes it (`…/v1`, `…/anthropic`; a pasted `/chat/completions` or `/v1/messages` is left out), and the chosen models, each with optional prices and its last test. Only `manage_credentials` adds, lists or changes one. The JSON column already exists, so no migration.

Extra headers were left out: the key goes as each API sends it (`Authorization: Bearer`, `x-api-key`). A header-only gateway is the case to add them for, sealed like the key.

### 2. Models: listed, chosen, tested

Before saving, `POST …/credentials/endpoint-models` reads the endpoint's list with the key, which isn't stored (`GET {base}/models`, or `{base}/v1/models` for Anthropic's; `{ data: [{ id }] }` or Ollama's `{ models }`, ten seconds, 2 MB, at most 500 ids that look like one). When there is no list the reason shows and the admin types ids. At most 30 models are kept.

Saving runs one call per model through the Model Gateway (`kind = summary`, so tokens and cost are recorded with `org_id`), asking it to call a `report_status` tool: `ok` when it calls it, `no_tools` when it only answers (agents work through tools, so the admin is told), `failed` with the server's words (masked like every provider error). `PUT …/credentials/{id}/models` changes the models and prices and tests them again; each model keeps its last result.

### 3. Model ids carry their credential

An endpoint's model is `custom:<credentialId>:<model>`. The credential in the id keeps two workspaces' models apart, and a gateway's `claude-sonnet-5-5` from the catalog's (it is never priced at the catalog's prices: the adapter answers with the full id). The gateway takes the key named in the id, whatever the agent's key setting, and decrypts it org-scoped, so another workspace's id finds nothing. The models live in memory per organization (`setCustomModels`), refreshed from the rows read like other credential rows (30 s cache, dropped on any key change), so synchronous lookups (`modelInfo`, context windows, cost) work everywhere; `modelInfoFor` and the pickers ask by organization. `GET /models` adds the models of the signed-in person's workspaces with `endpoint: { credentialId, name }`; the pickers group them under the endpoint's name and show only the current workspace's. For workspace routing and other background tasks, a model is eligible only under §8.

*Amendment (2026-11-14):* Automático on an endpoint key (the agent's own, or the workspace's default or newest when that is an endpoint's) runs one of that endpoint's own models for every tier: the first whose last test was `ok`, then one never tested, then `no_tools`, then `failed` (`endpointModelId`). Connecting the key on Automático pins the same model, and changing the key clears its models' tests.

### 4. Calls reuse the catalog's adapters

`createCustomProvider` is registered once as `custom` and each call names its endpoint (`StreamOptions.endpoint`): Anthropic's adapter in its compatible mode (pictures per §7, no top-level caching, no fallbacks, structured output as a tool), or the Chat Completions adapter OpenRouter uses in a `compatible` mode (the endpoint's address, no OpenRouter attribution, routing, reasoning or cache markers, `stream_options.include_usage`, the server's error words kept, a cost it reports ignored). No new SDK.

### 5. Prices and budgets

Prices are optional, per model, in US$ per million tokens (input and output; cache read and write default to the input's). With prices, calls are reserved and recorded like any other. Without, the model is `unpriced`: its calls cost 0 and are recorded with their tokens, so its reservation is 0 and money never limits it. Budget checks still run on known costs: an agent whose budget priced calls used up stops on an unpriced model too. The agent's budget (web and phone) says its model has no price, so the budget can't count what it spends.

### 6. Where it may connect

On agentes.chat Cloud the address must be https and every address its host resolves to public (`assertPublicHttpsUrl` when saved or listed), and every call goes through `publicHttpsFetch` (the guarded fetch, checked again at connect time, pinned to the checked address so DNS rebinding can't move it, no redirects). A self-hosted server allows private addresses and http by default, for an Ollama next to it; `MODEL_ENDPOINTS_PRIVATE` sets it either way (unset: allowed except on the Cloud and with `ALLOW_SIGNUP=true`, where strangers' workspaces would reach the server's network). The SDKs' timeouts stop at the response's headers and a server may ignore the output cap, so each exchange with an endpoint is bounded on its own (`boundedFetch`): 20 minutes and 32 MB, the streamed body included. An endpoint model removed while a call runs keeps its prices in memory for that call's cost (`modelInfo`), while only the workspace's current models may be called (`customModelOf`).

### 7. Models that read pictures

*Amendment (2026-12-07):* an endpoint's model may read pictures (Venice, a vision model on vLLM or Ollama, a gateway in front of GPT or Gemini), and until now each call left a tool result's pictures out of it, with a note telling the agent its AI reads text only. Most model lists don't say what a model reads (OpenAI's, vLLM's, Ollama's), so the admin says it: each chosen model has a "Reads images" box, stored as `images: true` or `images: false` on the model in `options.endpoint` (no migration) and carried into its `ModelInfo` (`infoOf`). Where the list does say it (OpenRouter's `architecture.input_modalities`, which other gateways copy, Venice's `model_spec.capabilities.supportsVision`, a flat `supports_vision`), the box starts ticked (`parseEndpointModels`); the admin can still change it.

A model so marked gets a tool result's pictures through either API: on Chat Completions (`compatible.images`) as `image_url` parts with `data:` addresses in one `user` message after the turn's `tool` messages, which take text only; on Anthropic's in its compatible mode (`compat.pictures`) as image blocks in the tool result. PDFs still go as their text, with the note where none was read. A model marked by mistake gets the endpoint's refusal in its own words, as any failed call does (§4), and the admin clears the box.

An explicit off choice prevents pictures from reaching either API. An unset choice on an older model preserves its prior behavior until an admin changes it.

### 8. Workspace background tasks

An admin may allow a saved endpoint to handle workspace background tasks. The switch explains that routing and background tasks can send conversation history to the endpoint and incur charges on that key. A key saved for an individual agent has no such permission. Among authorized endpoints, prefer the workspace's default when eligible, else the newest eligible endpoint. Use the first model in the configured order that passed the current version of the structured-output test. An explicit router or summary model follows the same rule. The structured-output test uses the same forced response tool as those tasks, with a synthetic prompt and a verified result. Older agent connection tests do not count. AI status explains how to enable or test an endpoint when background tasks lack a usable model.

An endpoint background call shares its deadline across model discovery and inference. Routing retains its eight-second deadline and other endpoint background calls have at most thirty seconds. Two endpoint failures within a minute pause further calls to that endpoint for a minute.

Workspace endpoint selection and dispatch require verifiable source IDs for background prompts. Direct conversation sources, missing references and notes with no identifiable origin take the existing provider fallback or skip the call. The check covers message and run sources, notes recalled by a run, and stored note evidence even when an older note has no channel attached. The gateway budgets the newest conversation history first and gives earlier context the remaining space, keeping each prompt's enclosing tags.

An explicit request to draft or rewrite a skill still uses the selected agent's endpoint when it has no workspace model. It sends the skill and the person's instructions for that request.

The permission covers the saved configuration, including the order of the models. A change to the models, protocol or address on a saved endpoint clears permission and every background-task probe even when the edit requests permission. A subsequent opt-in on the saved configuration runs new probes.

## Consequences

- Telemetry counts endpoint models as `other`; their names never leave the server.

## Addendum (2026-12-04): each model's context window

Every endpoint model read as `DEFAULT_CONTEXT_WINDOW` (200k): `infoOf` set no window. A gateway's `cc/claude-opus-5-5` was trimmed at 200k though the model takes 1M, an agent's context limit could not raise it (the smaller one wins), and the output cap followed it down (a quarter of the window); a local 32k model went the other way, past its real window. Each endpoint model now has a window, the first of:

1. **Typed or listed.** `StoredEndpoint.models[].contextWindow` (1,024 to 10M tokens, `ENDPOINT_WINDOW_MIN`/`MAX`, checked in `cleanEndpointModels`), in the credential's options JSON, so no migration. The admin types it beside the model's prices (web and phone: `200k`, `1M` or a number); an empty field sends the window the endpoint's list named, which `parseEndpointModels` reads from `context_length`, `context_window`, `max_model_len`, `max_context_length`, `inputTokenLimit`, `max_input_tokens` or `top_provider.context_length`.
2. **The catalog's, by name.** `catalogWindowOf`: the id's last path segment, without a `[…]` suffix or a date, in any case, matched to a first-party catalog row (never a reseller's copy, never a long list's). Prices still never come from the catalog (§3); a window is only how much the model reads.
3. Else the default, as before.

The field shows the window used when empty (its placeholder), so the admin sees what will apply before typing anything.

Endpoint calls reserve three quarters of the model window for input, including windows smaller than the normal output floor. Create and edit requests report invalid windows with the same localized error.

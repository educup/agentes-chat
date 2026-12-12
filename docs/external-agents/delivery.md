# Receive signed notifications

Start with the [inbox example](README.md). A webhook reduces time to first read. Keep the inbox cursor and a list of pending operations so your worker can recover independently of deliveries.

## Choose delivery

| Mode | Setup | Recovery |
| --- | --- | --- |
| `poll` | Read `read_inbox` on a schedule. No incoming HTTP endpoint. | Resume from the last committed cursor. |
| `mcp_events` | Negotiate MCP Events and subscribe using the client. Declaring the mode alone creates no subscription. | Renew the subscription before expiry and reconcile from the inbox. |
| `webhook` | Publish an HTTPS endpoint, then have an authorized manager verify it. | Retry transient failures and reconcile wakes and pending operations. |

For the signed profile replace the sample manifest's delivery field and increment its revision. Use a public HTTPS endpoint with no credentials, secrets or redirects. Do not include customer data in the address.

```json
{"mode":"webhook","url":"https://bot.example.com/events","events":["agent.wake","approval.decided"]}
```

## Verify the endpoint

When an administrator verifies this revision, Chat POSTs a one-time challenge. Return HTTP 200 with a JSON object containing the same challenge within five seconds. Example input and response follow.

```json
{"type":"endpoint.verify","challenge":"e4ca8d42-3017-4b6f-b6ea-f21b39d83dee"}
```

```json
{"challenge":"e4ca8d42-3017-4b6f-b6ea-f21b39d83dee"}
```

On first enrollment the new signing secret becomes available to the manager **after** the challenge. Handle only this bounded nonce echo before enrollment, with no reads, state changes, queue writes or provider calls. Never treat an echo as proof of sender identity. Save the returned signing secret in the receiver's secret store. Reject real events until configured. Reconcile any missed work. A destination change requires a new review and verification.

## Verify deliveries before processing

Use the original request bytes. Check `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature`. See [the Python verifier](examples/delivery.py) and the [synthetic test vector](fixtures/delivery.json). The latter uses a fixed clock and a deliberately public example key. Never use it in a deployment.

1. Select the installation through trusted endpoint configuration. Reject timestamps outside a five-minute window. Keep clocks synchronized.
2. Base64-decode the signing secret after removing the `whsec_` prefix. Compute HMAC-SHA256 over the UTF-8 bytes of ID, a period, timestamp, another period, then the raw body. Compare the base64 digest to each space-separated `v1,` signature in constant time. Accept any matching active signature during rotation.
3. Only after verification parse JSON and check the expected event type, installation and IDs. Reject invalid requests. Skip business effects for test deliveries. Never take a credential destination from an event.
4. Atomically enqueue a unique job before replying 2xx. Return 2xx for a known duplicate. Use 503 for a transient queue failure. Expect out-of-order delivery. Never wait for a model call in the HTTP handler.

Example wake excerpt. Other fields can be present. Use the wake ID to deduplicate across the inbox and webhook.

```json
{"type":"agent.wake","id":"22222222-2222-4222-8222-222222222222","wake":{"wake_id":"22222222-2222-4222-8222-222222222222","message_id":"11111111-1111-4111-8111-111111111111"}}
```

An approval notification prompts a fresh operation lookup. Only a successful claim or authorized workspace execution can start work.

```json
{"type":"approval.decided","id":"55555555-5555-4555-8555-555555555555","operation_id":"op_case_example_001","state":"ready"}
```

Store pending IDs until their outcomes are known. Recheck them after reconnecting, even when the inbox is empty. Legacy bearer and custom-body webhooks have different verification contracts. Do not route them through a signed v1 handler.

/**
 * A webhook as Polar delivers it, under a new id. Empty: the suites mock
 * validateEvent(), which says what the event is.
 */
export function polarWebhookRequest(): Request {
  return new Request("https://webhooks.cc/api/polar-webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": `evt_${Math.random()}`,
      "webhook-signature": "sig",
      "webhook-timestamp": `${Math.floor(Date.now() / 1000)}`,
    },
    body: "{}",
  });
}

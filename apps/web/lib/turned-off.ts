/**
 * What a client is told about an endpoint staff turned off (migration 00114):
 * the API's 409 message. The dashboard's notice (turned-off-notice.tsx)
 * says the same with the address as a link; change them together.
 */
export const TURNED_OFF_ERROR =
  "This endpoint was turned off by webhooks.cc, so it captures and delivers nothing. If it is yours, write to support@webhooks.cc.";

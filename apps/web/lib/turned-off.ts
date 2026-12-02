/**
 * What a client is told about an endpoint staff turned off (migration 00114):
 * the API's 409 message, and the dashboard's notice. Kept free of server
 * imports so the dashboard can show the same words.
 */
export const TURNED_OFF_ERROR =
  "This endpoint was turned off by webhooks.cc, so it captures and delivers nothing. If it is yours, write to support@webhooks.cc.";

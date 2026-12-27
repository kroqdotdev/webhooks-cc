# Tunnels and previews

Three ways to connect the outside world to a local app. All need `whk`
installed and signed in (`whk auth login`, or a connection saved by
`whk sandbox connect`).

| Need                                                  | Use                        |
| ----------------------------------------------------- | -------------------------- |
| Real webhooks and emails delivered to a local handler | `whk tunnel <port>`        |
| The sender must get the local app's own answer        | `whk tunnel <port> --live` |
| A person opens the site in a browser                  | `whk share <port>`         |

## `whk tunnel <port>`

Creates an endpoint (or uses `--endpoint <slug>`), prints its URL and email
address, and forwards each capture to `localhost:<port>` (a path may follow,
`3000/api/webhooks`). The sender gets the mock response or a plain 200 at
once; the local app gets the request right after. Emails are posted as
webhooks.cc's JSON, or in a provider's shape with `--email-format`
(`postmark`, `sendgrid`, `mailgun`, `cloudmailin`); `--email-path` sends
them to their own path. `-H` adds headers (Authorization and Cookie from
the sender are dropped). `-e` deletes the endpoint on exit. With `--json`
each delivery is an NDJSON line with the request `id` and the app's
`status`.

`whk tunnel` delivers one capture at a time, in capture order. For a slow
handler, `--concurrency N` (up to 100) delivers up to N at once, but then
order is not kept. Ctrl+C or SIGTERM ends the tunnel at once; a delivery
still running is printed as `forwarded` with `success: false`, though the
app may have handled it. Captures still queued behind it are not
printed; list them with `whk requests list <slug>`. A `skipped`
event with `reason: "too_large"` names a capture too large for the live
stream; read it with `whk requests get <id>`.

Run it in the background, have the person point the provider at the URL,
and read deliveries with `get_request` or `whk requests get <id>`.

## `--live`

For Slack slash commands, Twilio replies, verification handshakes and OAuth
callbacks: each webhook is relayed to the local app while the sender waits,
and the sender gets the app's answer. Every request is still captured, and
`get_request` shows the app's answer as `liveResponse`. No `whk` connected,
nothing on the port, or no answer within 25 seconds gets the sender a 503
with the reason as JSON; `liveResponse.outcome` says which. Live traffic
counts against the request quota.

## `whk share <port>` and `share_port`

Opens the local site at `https://<name>.sharehooks.cc` for a client, a
teammate or a phone. `share_port` (local MCP server only) runs it for you
and keeps it until `stop_share` or the end of the session.

For HTML mockups you write, share the folder (`whk share ./mockups`, or
`share_port` with its full `path`, MCP server 2.7.0; whk 1.23 or later): send the person one
link and keep writing, since edits show on reload. Anyone with the link can
open every web file in the folder, so keep only the mockups in it.

- Free: one share at a time, a random name ending in `-free`, 2 hours, 1 GB
  a month, and a notice page before the site. Say so when you hand over the
  link.
- Pro, Business and teams: several shares, no time limit, reserved names,
  passwords and an own domain per name.
- `list_shares` (or `whk shares ls`) shows what runs, this month's data and
  the plan's limits; `share_requests` (`whk shares log <share>`) shows
  whether the person opened the link and what failed for them; `stop_share`
  (`whk shares stop <share>`) frees a slot.

## Reserved names, passwords and own domains (names group)

`list_names`, `reserve_name` (with `team` to share it with a team),
`release_name`, `set_name_password`, `clear_name_password`; then
`share_port` with that `name`, or `whk share <port> --name <name>`. The
tools never echo a password: give it to the person yourself.

`set_name_domain` (`whk names domain <name> <domain>`) shows every share
under a name at the user's own subdomain too: the first call names a CNAME
record (DNS only) for the user to add; call again until `status` is
`active`. `clear_name_domain` (`--clear`) takes it off.

"""How waits ask a server that can hold a call open, one rule at a time and as whole
waits against a small server: ``packages/sdk/conformance/waits.json``, whose description
says how that server behaves."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx
import pytest

from tests.conformance import load, vector_id
from webhooks_cc import errors
from webhooks_cc.client import RetryOptions, WebhooksCC, _hold_within, _relook_in, _rest_before_next
from webhooks_cc.matchers import Matcher
from webhooks_cc.models import Request
from webhooks_cc.testing import capture_during

VECTORS = load("waits")["vectors"]
RULES = [vector for vector in VECTORS if vector["op"] != "wait"]
SCENARIOS = [vector for vector in VECTORS if vector["op"] == "wait"]


@pytest.mark.parametrize("vector", RULES, ids=vector_id)
def test_rules(vector: dict[str, Any]) -> None:
    if vector["op"] == "hold":
        assert _hold_within(vector["clientTimeoutMs"]) == vector["expected"]["holdMs"]
    elif vector["op"] == "relook":
        assert _relook_in(vector["knownMs"], vector["pollMs"]) == vector["expected"]["inMs"]
    else:
        assert vector["op"] == "pace"
        rest_ms = _rest_before_next(
            cursor=vector["cursor"],
            given=vector["given"],
            fresh=vector["fresh"],
            took_ms=vector["tookMs"],
            hold_ms=vector["holdMs"],
            poll_ms=vector["pollMs"],
        )
        assert rest_ms == vector["expected"]["restMs"]


class Server:
    def __init__(self, scenario: dict[str, Any]) -> None:
        self.scenario = scenario
        self.started = time.time() * 1000
        self.calls = self.lists = self.held = 0

    def existing(self) -> list[dict[str, Any]]:
        now = time.time() * 1000 - self.started
        places = sorted(
            enumerate(self.scenario["captures"]), key=lambda item: (item[1]["atMs"], item[0])
        )
        found = []
        for place, capture in places:
            if capture["atMs"] > now:
                continue
            kind = capture.get("kind", "http")
            late = capture.get("late")
            found.append(
                {
                    "id": capture["id"],
                    "endpointId": "e1",
                    "method": "EMAIL" if kind == "email" else "POST",
                    "path": capture.get("path", "/"),
                    "headers": {},
                    "body": capture.get("body", "{}"),
                    "queryParams": {},
                    "ip": "203.0.113.7",
                    "size": 2,
                    "receivedAt": int(self.started) + place,
                    "kind": kind,
                    **({"email": {"to": ["a@example.com"]}} if kind == "email" else {}),
                    **(late["set"] if late and late["atMs"] <= now else {}),
                }
            )
        return found

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(200, json={"id": "e1", "slug": "acme", "createdAt": 0})
        if request.method == "DELETE":
            return httpx.Response(204)
        self.calls += 1
        self.lists += "cursor" not in request.url.params
        self.held += "wait" in request.url.params
        server, query = self.scenario["server"], request.url.params
        holds = server in (
            "holds",
            "strips",
            "refuses",
            "cuts",
            "drops",
            "stalls",
            "trickles",
            "limits",
        )
        wait = float(query.get("wait", 0)) if holds else 0.0
        if server == "denies" or (server == "refuses" and wait > 0):
            return httpx.Response(self.scenario.get("status", 504), json={"error": "refused"})
        if server == "limits" and self.calls <= self.scenario["refusals"]:
            return httpx.Response(429, json={"error": "slow down"})
        time.sleep(self.scenario.get("delayMs", 0) / 1000)
        cut_at = time.monotonic() + self.scenario.get("cutMs", float("inf")) / 1000
        cursor = query.get("cursor") if holds else None
        limit, until = int(query["limit"]), time.monotonic() + wait
        if holds and "wait" in query:
            limit = min(limit, self.scenario.get("fits", limit))
        while True:
            found = self.existing()
            since = float(query.get("since", 0))
            recent = [item for item in found if item["receivedAt"] >= since]
            if cursor or (holds and "wait" in query and "since" in query):
                after = int(cursor[1:]) if cursor else len(found) - len(recent)
                listed = found[after : after + min(100, limit)]
                covered = after + len(listed)
            else:
                listed = recent[-limit:][::-1]
                covered = len(found)
            if listed or time.monotonic() >= until:
                break
            if time.monotonic() >= cut_at:
                if server == "drops":
                    raise ConnectionAbortedError
                return httpx.Response(504, json={"error": "cut"})
            time.sleep(0.005)
        given = {"strips": None, "polls": None, "blank": "", "repeats": "c"}
        next_cursor = given.get(server, f"n{covered}")
        headers = {} if next_cursor is None else {"X-Wait-Cursor": next_cursor}
        return httpx.Response(200, json=listed, headers=headers)


@contextmanager
def listen(server: Server) -> Iterator[str]:
    """The same server on a socket, for what a response made in memory cannot do."""
    over = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self) -> None:
            request = httpx.Request("GET", f"http://localhost{self.path}")
            try:
                response = server(request)
            except ConnectionAbortedError:
                self.close_connection = True
                return
            special = "wait" in request.url.params and response.json() != []
            stalls = special and server.scenario["server"] == "stalls"
            self.send_response(response.status_code)
            for name, value in response.headers.items():
                self.send_header(name, value)
            self.end_headers()
            if special and server.scenario["server"] == "trickles":
                size = (len(response.content) + 7) // 8
                for start in range(0, len(response.content), size):
                    time.sleep(0.25)
                    self.wfile.write(response.content[start : start + size])
                return
            self.wfile.write(response.content[:1] if stalls else response.content)
            if stalls:
                over.wait(30)
                self.close_connection = True

        def log_message(self, format: str, *args: object) -> None:
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    http.daemon_threads = True
    threading.Thread(target=http.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{http.server_port}"
    finally:
        over.set()
        http.shutdown()
        http.socket.close()


def matcher(spec: dict[str, str] | None) -> Matcher | None:
    if spec is None:
        return None
    if "path" in spec:
        return lambda request: request.path == spec["path"]
    if "jsonType" in spec:
        return lambda request: json.loads(request.body or "").get("type") == spec["jsonType"]
    return lambda request: request.raw.get(spec["has"]) is not None


def run(scenario: dict[str, Any]) -> tuple[dict[str, Any], Server, float]:
    """The wait's outcome, the server with its counts and the ms it took."""
    server = Server(scenario)
    if scenario["server"] in ("drops", "stalls", "trickles"):
        with listen(server) as base_url, httpx.Client() as http:
            return run_against(server, http, base_url)
    return run_against(server, httpx.Client(transport=httpx.MockTransport(server)), None)


def run_against(
    server: Server, http: httpx.Client, base_url: str | None
) -> tuple[dict[str, Any], Server, float]:
    scenario = server.scenario
    retry = scenario.get("retry")
    client = WebhooksCC(
        "whcc_test",
        http_client=http,
        base_url=base_url,
        timeout=scenario.get("clientTimeoutMs", 30_000),
        retry=RetryOptions(max_attempts=retry["maxAttempts"], backoff=retry["backoffMs"])
        if retry
        else None,
    )
    options: dict[str, Any] = {
        "count": scenario["count"],
        "timeout": scenario["timeoutMs"],
        "poll_interval": scenario["pollMs"],
        "match": matcher(scenario["match"]),
    }
    outcome: dict[str, Any]
    requests: list[Request]
    try:
        if scenario["via"] == "capture":
            requests = capture_during(client, lambda _: None, **options)
        elif scenario["via"] == "emails":
            requests = client.emails.wait_for_all("acme", **options)
        else:
            requests = client.requests.wait_for_all("acme", **options)
        outcome = {"ids": [request.id for request in requests]}
    except errors.TimeoutError:
        outcome = {"timesOut": True}
    except json.JSONDecodeError:
        outcome = {"matcherError": True}
    except errors.WebhooksCCError as error:
        outcome = {"status": error.status_code}
    return outcome, server, time.time() * 1000 - server.started


@pytest.fixture(scope="module")
def outcomes() -> dict[str, tuple[dict[str, Any], Server, float]]:
    """Every scenario at once: most of their time is waiting."""
    with ThreadPoolExecutor(len(SCENARIOS)) as pool:
        names = [scenario["name"] for scenario in SCENARIOS]
        return dict(zip(names, pool.map(run, SCENARIOS), strict=True))


@pytest.mark.parametrize("scenario", SCENARIOS, ids=vector_id)
def test_whole_waits(
    scenario: dict[str, Any], outcomes: dict[str, tuple[dict[str, Any], Server, float]]
) -> None:
    expected = dict(scenario.get("expectedIn", {}).get("python") or scenario["expected"])
    max_calls = expected.pop("maxCalls", float("inf"))
    max_lists = expected.pop("maxLists", float("inf"))
    max_held = expected.pop("maxHeld", float("inf"))
    max_ms = expected.pop("maxMs", float("inf"))
    outcome, server, took_ms = outcomes[scenario["name"]]
    assert outcome == expected
    assert server.calls <= max_calls
    assert server.lists <= max_lists
    assert server.held <= max_held
    assert took_ms <= max_ms

"""Listing requests with and without bodies, against the shared vectors."""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from tests.conformance import load, vector_id
from webhooks_cc import WebhooksCC


@pytest.mark.parametrize("vector", load("lists")["vectors"], ids=vector_id)
def test_list_vector(vector: dict[str, Any]) -> None:
    paged = vector["call"] == "listPaginated"
    asked: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        items = [vector["answer"]]
        page = {"items": items, "cursor": "next", "hasMore": True}
        return httpx.Response(200, json=page if paged else items)

    client = WebhooksCC(
        "whcc_conformance", http_client=httpx.Client(transport=httpx.MockTransport(answer))
    )
    if paged:
        request = client.requests.list_paginated("acme", **vector["options"]).items[0]
    else:
        request = client.requests.list("acme", **vector["options"])[0]

    path = "/api/endpoints/acme/requests" + ("/paginated" if paged else "")
    assert asked[0].url.path == path
    assert dict(asked[0].url.params) == {"extracts": "true", **vector["query"]}
    expected = vector["expected"]
    assert request.body == expected["body"]
    assert request.body_omitted is expected["bodyOmitted"]
    assert request.size == expected["size"]
    live = request.live_response
    assert (live.status if live else None) == expected["liveStatus"]

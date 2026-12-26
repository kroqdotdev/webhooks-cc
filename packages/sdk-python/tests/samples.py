"""Answers of a made-up API that more than one test file needs."""

from __future__ import annotations

import time
from typing import Any

NOW_MS = int(time.time() * 1000)


def captured(request_id: str, **fields: Any) -> dict[str, Any]:
    return {
        "id": request_id,
        "endpointId": "e1",
        "method": "POST",
        "path": "/",
        "headers": {"content-type": "application/json"},
        "body": "{}",
        "queryParams": {},
        "ip": "203.0.113.7",
        "size": 2,
        "receivedAt": NOW_MS,
        "kind": "http",
        **fields,
    }


def challenge_body(name: str) -> dict[str, Any]:
    return {
        "challenge": f"pow1.{name}.sig",
        "algorithm": "sha256-zero-bits",
        "difficulty": 4,
        "count": 2,
    }

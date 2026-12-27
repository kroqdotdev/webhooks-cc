"""pytest loads the fixtures in every run, so that must not load the SDK."""

from __future__ import annotations

import subprocess
import sys
from importlib import metadata

import pytest

import _webhooks_cc_pytest
import webhooks_cc as sdk
from webhooks_cc import client, pytest_plugin


def test_pytest_starts_without_loading_the_sdk() -> None:
    (entry,) = metadata.entry_points(group="pytest11", name="webhooks_cc")
    code = (
        f"import sys, {entry.module}; "
        "print([name for name in ('webhooks_cc', 'httpx') if name in sys.modules])"
    )
    result = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=True
    )
    assert result.stdout.strip() == "[]"


def test_the_old_name_is_the_same_module() -> None:
    assert pytest_plugin is _webhooks_cc_pytest


def test_the_fixtures_read_the_key_the_client_reads() -> None:
    assert _webhooks_cc_pytest.API_KEY_ENV == client.API_KEY_ENV


def test_a_patched_package_name_does_not_reach_the_fixtures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("WHK_API_KEY", "whcc_test")
    monkeypatch.setattr(sdk, "WebhooksCC", None)
    fixture = _webhooks_cc_pytest.webhooks_cc.__wrapped__()  # type: ignore[attr-defined]
    assert isinstance(next(fixture), client.WebhooksCC)
    fixture.close()

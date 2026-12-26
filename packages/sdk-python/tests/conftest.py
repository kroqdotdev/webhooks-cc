"""Settings every test shares."""

from __future__ import annotations

import time
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def agent_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A credential file of the test's own, so no test reads or writes the real one."""
    path = tmp_path / "config" / "whk" / "agent.json"
    monkeypatch.setenv("WHK_AGENT_FILE", str(path))
    return path


@pytest.fixture
def fake_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """A clock that only ``time.sleep()`` moves, so a slow machine cannot change what a
    wait does. Not for a test with a real server or process."""
    started, slept = time.time(), 0.0

    def sleep(seconds: float) -> None:
        nonlocal slept
        slept += seconds

    monkeypatch.setattr(time, "sleep", sleep)
    monkeypatch.setattr(time, "monotonic", lambda: slept)
    monkeypatch.setattr(time, "time", lambda: started + slept)

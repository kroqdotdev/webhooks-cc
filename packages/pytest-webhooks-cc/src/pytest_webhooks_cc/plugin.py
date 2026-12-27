"""The plugin pytest loads through this package's ``pytest11`` entry point.

It defines no fixtures of its own. ``webhooks_cc`` and ``webhooks_cc_endpoint``
are defined once, by the SDK (:mod:`_webhooks_cc_pytest`), and the SDK
registers them through an entry point named ``webhooks_cc``. This plugin:

- registers that module under the same name when pytest did not load it, as
  with ``PYTEST_DISABLE_PLUGIN_AUTOLOAD=1`` and ``-p pytest_webhooks_cc``, so
  the fixtures exist either way and never twice;
- says after collection how many tests will be skipped for want of an API key,
  because a skip is silent unless pytest runs with ``-rs``.
"""

from __future__ import annotations

import importlib
import os
import sys
from collections.abc import Sequence
from types import ModuleType

import pytest

#: The SDK module that defines the fixtures, and its name in an SDK up to 0.14,
#: where it loads the whole SDK. It is imported when pytest
#: configures, never when this module is imported: with plugin autoload off,
#: pytest imports this module before it can mark the SDK for assertion
#: rewriting, and importing the SDK here would make it warn "Module already
#: imported so cannot be rewritten" (an error under ``filterwarnings = error``).
SDK_FIXTURES_MODULES = ("_webhooks_cc_pytest", "webhooks_cc.pytest_plugin")

#: The environment variable the SDK's client reads its key from
#: (``webhooks_cc.client.API_KEY_ENV``).
API_KEY_ENV = "WHK_API_KEY"

#: The name the SDK's own entry point registers the fixtures under, which is
#: also the name ``-p no:webhooks_cc`` blocks.
SDK_PLUGIN_NAME = "webhooks_cc"

#: Every test that uses a webhooks.cc fixture uses this one: the endpoint
#: fixture, and any fixture built on the client, asks for it.
CLIENT_FIXTURE = "webhooks_cc"


def _sdk_fixtures(config: pytest.Config) -> object | None:
    """The SDK's fixture module when pytest has it registered, under any name."""
    manager = config.pluginmanager
    by_name: object | None = manager.get_plugin(SDK_PLUGIN_NAME)
    if by_name is not None:
        return by_name
    for name in SDK_FIXTURES_MODULES:
        module = sys.modules.get(name)
        if module is not None and manager.is_registered(module):
            return module
    return None


def _import_sdk_fixtures() -> ModuleType:
    own, old = SDK_FIXTURES_MODULES
    try:
        return importlib.import_module(own)
    except ModuleNotFoundError as error:
        if error.name != own:
            raise
        return importlib.import_module(old)


def pytest_configure(config: pytest.Config) -> None:
    """Register the SDK's fixtures unless they are registered or switched off."""
    manager = config.pluginmanager
    if manager.is_blocked(SDK_PLUGIN_NAME) or manager.has_plugin(SDK_PLUGIN_NAME):
        return
    sdk_fixtures = _import_sdk_fixtures()
    if manager.is_registered(sdk_fixtures):
        return
    manager.register(sdk_fixtures, SDK_PLUGIN_NAME)


def pytest_report_collectionfinish(
    config: pytest.Config, items: Sequence[pytest.Item]
) -> str | None:
    """One line under "collected N items" when tests will be skipped without a key."""
    sdk_fixtures = _sdk_fixtures(config)
    if sdk_fixtures is None:
        return None
    # An SDK from before 0.14 takes a key of only whitespace, and always skips without one.
    require_env = getattr(sdk_fixtures, "REQUIRE_API_KEY_ENV", None)
    key = os.environ.get(API_KEY_ENV, "")
    if key.strip() if require_env else key:
        return None
    waiting = sum(1 for item in items if CLIENT_FIXTURE in getattr(item, "fixturenames", ()))
    if waiting == 0:
        return None
    tests = "1 test that uses" if waiting == 1 else f"{waiting} tests that use"
    outcome = "fail" if require_env and os.environ.get(require_env) else "be skipped"
    return (
        f"webhooks.cc: {API_KEY_ENV} is not set, so {tests} the webhooks.cc fixtures will {outcome}"
    )

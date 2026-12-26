"""The pytest fixtures, which live in :mod:`_webhooks_cc_pytest`: this name is that module."""

import sys
from typing import TYPE_CHECKING

import _webhooks_cc_pytest

if TYPE_CHECKING:  # type checkers do not follow the line below
    from _webhooks_cc_pytest import API_KEY_ENV as API_KEY_ENV
    from _webhooks_cc_pytest import REQUIRE_API_KEY_ENV as REQUIRE_API_KEY_ENV
    from _webhooks_cc_pytest import webhooks_cc as webhooks_cc
    from _webhooks_cc_pytest import webhooks_cc_endpoint as webhooks_cc_endpoint
    from _webhooks_cc_pytest import webhooks_cc_session_endpoint as webhooks_cc_session_endpoint

sys.modules[__name__] = _webhooks_cc_pytest

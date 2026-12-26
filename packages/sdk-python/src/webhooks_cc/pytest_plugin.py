"""The pytest fixtures, which live in :mod:`_webhooks_cc_pytest`: this name is that module."""

import sys

import _webhooks_cc_pytest

sys.modules[__name__] = _webhooks_cc_pytest

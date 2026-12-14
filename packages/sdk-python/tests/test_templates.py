"""Templates follow each provider's current documentation, as the TypeScript templates do.

A port of the provider-shape checks in ``packages/sdk/src/__tests__/templates.test.ts``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from typing import Any

import pytest

from webhooks_cc.models import BuiltRequest
from webhooks_cc.templates import TEMPLATE_METADATA, build_template_request
from webhooks_cc.verify import (
    verify_clerk_signature,
    verify_intercom_signature,
    verify_linear_signature,
    verify_signature,
    verify_stripe_signature,
)

SECRET = "test_secret"


def _build(
    provider: str, template: str | None = None, secret: str | None = SECRET, **options: Any
) -> tuple[BuiltRequest, Any]:
    built = build_template_request(
        "https://example.com/hooks", provider=provider, secret=secret, template=template, **options
    )
    return built, json.loads(built.body or "")


def test_stripe_snapshot_events_carry_the_current_api_version() -> None:
    for template in ("payment_intent.succeeded", "checkout.session.completed", "invoice.paid"):
        built, body = _build("stripe", template)
        assert body["api_version"] == "2026-11-18.endive"
        assert built.headers["content-type"] == "application/json; charset=utf-8"


def test_stripe_invoice_paid_has_the_basil_shape() -> None:
    invoice = _build("stripe", "invoice.paid")[1]["data"]["object"]
    assert "paid" not in invoice
    assert invoice["status"] == "paid"
    assert invoice["amount_paid"] == 2000
    assert invoice["parent"]["subscription_details"]["subscription"].startswith("sub_")
    assert invoice["status_transitions"]["paid_at"] == invoice["created"]


def test_stripe_thin_event_is_signed() -> None:
    built, body = _build("stripe", "v1.billing.meter.error_report_triggered")
    assert body["object"] == "v2.core.event"
    assert body["type"] == "v1.billing.meter.error_report_triggered"
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT.*Z", body["created"])
    assert body["related_object"]["type"] == "billing.meter"
    related = body["related_object"]
    assert related["url"] == f"/v1/billing/meters/{related['id']}"
    assert body["reason"] is None and body["context"] is None
    assert verify_stripe_signature(built.body, built.headers["stripe-signature"], SECRET)


def test_github_sends_the_hook_headers_and_the_legacy_sha1_signature() -> None:
    built, body = _build("github", "ping")
    assert built.headers["x-github-hook-id"] == str(body["hook_id"])
    assert body["hook"]["id"] == body["hook_id"]
    assert built.headers["x-github-hook-installation-target-type"] == "repository"
    assert built.headers["x-github-hook-installation-target-id"] == str(body["repository"]["id"])
    sha1 = built.headers["x-hub-signature"]
    assert re.fullmatch(r"sha1=[a-f0-9]{40}", sha1)
    assert verify_intercom_signature(built.body, sha1, SECRET)


def test_shopify_names_api_version_2026_10() -> None:
    assert _build("shopify")[0].headers["x-shopify-api-version"] == "2026-10"


def test_slack_event_callback_carries_authorizations_instead_of_authed_users() -> None:
    body = _build("slack", "event_callback")[1]
    assert "authed_users" not in body
    [authorization] = body["authorizations"]
    assert authorization["team_id"] == body["team_id"]
    assert authorization["user_id"].startswith("U")
    assert authorization["is_bot"] is True
    assert authorization["enterprise_id"] is None
    assert body["is_ext_shared_channel"] is False
    assert isinstance(body["event_context"], str)
    assert body["context_team_id"] == body["team_id"]
    assert body["context_enterprise_id"] is None
    assert isinstance(body["token"], str)


def test_paddle_transaction_completed_puts_its_amounts_under_details_totals() -> None:
    data = _build("paddle", "transaction.completed")[1]["data"]
    assert "total" not in data
    assert data["currency_code"] == "USD"
    assert data["origin"] == "web"
    assert data["items"][0]["quantity"] == 1
    totals = data["details"]["totals"]
    assert sorted(totals) == sorted(
        [
            "balance",
            "credit",
            "credit_to_balance",
            "currency_code",
            "discount",
            "earnings",
            "fee",
            "grand_total",
            "grand_total_tax",
            "subtotal",
            "tax",
            "total",
        ]
    )
    assert all(value.isdigit() for key, value in totals.items() if key != "currency_code")


def test_linear_sends_bare_hex_and_its_delivery_headers() -> None:
    built, body = _build("linear", "comment.create")
    assert re.fullmatch(r"[a-f0-9]{64}", built.headers["linear-signature"])
    assert verify_linear_signature(built.body, built.headers["linear-signature"], SECRET)
    assert built.headers["linear-event"] == "Comment"
    assert built.headers["user-agent"] == "Linear-Webhook"
    assert built.headers["content-type"] == "application/json; charset=utf-8"
    assert built.headers["linear-timestamp"] == str(body["webhookTimestamp"])
    assert isinstance(body["webhookTimestamp"], int)
    for key in ("url", "createdAt", "actor", "organizationId", "webhookId"):
        assert key in body
    update = _build("linear", "issue.update")[1]
    assert set(update["updatedFrom"]) == {"updatedAt", "stateId"}


def test_sendgrid_uses_smtp_id_bounce_classification_and_sg_machine_open() -> None:
    for template in ("delivered", "bounce", "spam_report"):
        event = _build("sendgrid", template)[1][0]
        assert re.fullmatch(r"<.+@example\.com>", event["smtp-id"])
        assert "smtp_id" not in event
    assert _build("sendgrid", "bounce")[1][0]["bounce_classification"] == "Invalid Address"
    assert _build("sendgrid", "open")[1][0]["sg_machine_open"] is False


def test_clerk_sends_only_svix_headers_and_organization_created() -> None:
    secret = f"whsec_{base64.b64encode(b'clerk-test-secret-key').decode()}"
    built, body = _build("clerk", "organization.created", secret)
    assert body["type"] == "organization.created"
    assert body["data"]["object"] == "organization"
    assert body["data"]["id"].startswith("org_")
    assert body["instance_id"].startswith("ins_")
    assert set(body["event_attributes"]["http_request"]) == {"client_ip", "user_agent"}
    assert not any(name.startswith("webhook-") for name in built.headers)
    assert verify_clerk_signature(built.body, built.headers, secret)
    assert TEMPLATE_METADATA["clerk"].signature_header == "svix-signature"


def test_discord_application_authorized_is_an_unsigned_webhook_event() -> None:
    built, body = _build("discord", "application_authorized", secret=None, timestamp=1767225600)
    assert body["type"] == 1
    assert body["version"] == 1
    assert body["event"]["type"] == "APPLICATION_AUTHORIZED"
    assert body["event"]["timestamp"] == "2026-01-01T00:00:00.000Z"
    assert body["event"]["data"]["integration_type"] == 0
    assert "x-signature-ed25519" not in built.headers
    interaction = _build("discord", "message_component", secret=None)[1]
    assert re.fullmatch(r"\d{19}", interaction["id"])
    assert interaction["member"]["user"]["id"]
    assert interaction["entitlements"] == []
    assert interaction["authorizing_integration_owners"] == {"0": interaction["guild_id"]}
    assert interaction["message"]["author"]["bot"] is True


def test_vercel_payloads_carry_only_documented_deployment_fields() -> None:
    body = _build("vercel", "deployment.created")[1]
    assert body["region"] == "iad1"
    payload = body["payload"]
    assert payload["alias"] == ["acme-web.vercel.app"]
    assert payload["target"] == "production"
    for key in ("user", "links", "plan", "regions"):
        assert key in payload
    error = _build("vercel", "deployment.error")[1]["payload"]
    assert "readyState" not in error["deployment"]
    assert "errorMessage" not in error["deployment"]
    assert set(error["project"]) == {"id"}


def test_gitlab_sends_its_delivery_headers_and_documented_fields() -> None:
    built, body = _build("gitlab", "push", message_id="msg_gitlab_1", timestamp=1767225600)
    assert built.headers["x-gitlab-token"] == SECRET
    assert built.headers["webhook-id"] == built.headers["idempotency-key"] == "msg_gitlab_1"
    assert built.headers["webhook-timestamp"] == "1767225600"
    assert built.headers["x-gitlab-instance"] == "https://gitlab.com"
    assert built.headers["user-agent"] == "GitLab/19.6.0"
    assert "webhook-signature" not in built.headers
    for key in ("user_username", "user_avatar", "ref_protected", "push_options", "repository"):
        assert key in body
    assert body["project"]["path_with_namespace"] == "webhooks-cc/demo-repo"
    merge = _build("gitlab", "merge_request")[1]
    for key in ("labels", "changes", "assignees", "reviewers"):
        assert key in merge


def test_gitlab_signs_standard_webhooks_headers_with_a_signing_token() -> None:
    token = f"whsec_{base64.b64encode(b'gitlab-signing-token-key').decode()}"
    built, _ = _build("gitlab", secret=token)
    assert "x-gitlab-token" not in built.headers
    assert built.headers["webhook-signature"].startswith("v1,")
    assert verify_signature("gitlab", body=built.body, headers=built.headers, secret=token)
    assert TEMPLATE_METADATA["gitlab"].signature_algorithm == "token-or-hmac-sha256"


def test_typeform_partial_and_completed_responses() -> None:
    built, body = _build("typeform", "form_response_partial")
    assert body["event_type"] == "form_response_partial"
    assert built.headers["x-webhooks-cc-template-template"] == "form_response_partial"
    completed = _build("typeform", "form_response")[1]["form_response"]
    for key in ("response_url", "calculated", "variables", "ending"):
        assert key in completed


def test_typeform_old_partial_response_name_still_works() -> None:
    built, body = _build("typeform", "partial_response")
    assert body["event_type"] == "form_response_partial"
    assert built.headers["x-webhooks-cc-template-template"] == "form_response_partial"


def test_meta_carries_business_scoped_user_ids_and_instagram_comment_authors() -> None:
    whatsapp = _build("meta", "whatsapp.messages")[1]["entry"][0]["changes"][0]["value"]
    assert re.fullmatch(r"US\.\d+", whatsapp["contacts"][0]["user_id"])
    assert whatsapp["contacts"][0]["wa_id"]
    assert whatsapp["messages"][0]["from_user_id"] == whatsapp["contacts"][0]["user_id"]
    comment = _build("meta", "instagram.comments")[1]["entry"][0]["changes"][0]["value"]
    assert comment["from"]["username"]
    assert comment["media"]["media_product_type"] == "FEED"


def test_lemonsqueezy_names_the_event_and_fills_the_json_api_resource() -> None:
    built, body = _build("lemonsqueezy", "order_created")
    assert built.headers["x-event-name"] == "order_created"
    assert body["meta"]["test_mode"] is True
    assert body["meta"]["webhook_id"]
    attributes = body["data"]["attributes"]
    assert attributes["test_mode"] is True
    assert isinstance(attributes["store_id"], int)
    assert isinstance(attributes["order_number"], int)
    related = body["data"]["relationships"]["customer"]["links"]["related"]
    assert related.startswith("https://api.")
    assert "/orders/" in body["data"]["links"]["self"]


def test_coinbase_commerce_carries_the_legacy_delivery_envelope() -> None:
    body = _build("coinbase-commerce")[1]
    assert isinstance(body["id"], int)
    assert body["scheduled_for"]
    assert body["attempt_number"] == 1
    assert body["event"]["resource"] == "event"
    assert body["event"]["data"]["id"]


def test_razorpay_bodies_follow_each_event() -> None:
    failed = _build("razorpay", "payment.failed")[1]["payload"]["payment"]["entity"]
    assert failed["status"] == "failed"
    assert failed["captured"] is False
    assert failed["error_code"] == "BAD_REQUEST_ERROR"
    assert failed["error_description"] and failed["error_reason"]
    built, paid = _build("razorpay", "order.paid")
    assert paid["contains"] == ["payment", "order"]
    assert paid["payload"]["order"]["entity"]["status"] == "paid"
    entity = paid["payload"]["payment"]["entity"]
    assert entity["captured"] is True
    assert entity["notes"] == []
    assert isinstance(entity["fee"], int) and isinstance(entity["tax"], int)
    assert built.headers["x-razorpay-event-id"].startswith("evt_")


def test_cal_sends_its_webhook_version_and_the_booking_fields() -> None:
    built, body = _build("cal", "BOOKING_CANCELLED")
    assert built.headers["x-cal-webhook-version"] == "2021-10-20"
    payload = body["payload"]
    assert payload["status"] == "CANCELLED"
    assert payload["metadata"] == {}
    for key in ("bookingId", "eventTypeId", "responses", "location", "iCalUID"):
        assert key in payload


def test_intercom_notifies_a_contact_or_a_conversation_by_topic() -> None:
    contact = _build("intercom", "contact.user.created")[1]
    assert contact["topic"] == "contact.user.created"
    assert contact["data"]["item"]["type"] == "contact"
    assert contact["data"]["item"]["role"] == "user"
    assert contact["delivery_attempts"] == 1
    assert contact["links"] == {}
    assert "self" in contact
    conversation = _build("intercom", "conversation.user.created")[1]
    assert conversation["data"]["item"]["type"] == "conversation"


def test_intercom_old_contact_created_name_still_works() -> None:
    built, body = _build("intercom", "contact.created")
    assert body["topic"] == "contact.user.created"
    assert built.headers["x-webhooks-cc-template-template"] == "contact.user.created"
    assert verify_intercom_signature(built.body, built.headers["x-hub-signature"], SECRET)


def test_square_sends_its_environment_and_first_delivery_time() -> None:
    built = _build("square")[0]
    assert built.headers["square-environment"] == "Sandbox"
    assert re.match(r"\d{4}-", built.headers["square-initial-delivery-timestamp"])


@pytest.mark.parametrize("template", ["payment.created", "payment.updated", "refund.created"])
def test_square_data_id_is_the_affected_objects_id(template: str) -> None:
    data = _build("square", template)[1]["data"]
    assert isinstance(data["id"], str)
    assert data["id"] == data["object"][data["type"]]["id"]


def test_hubspot_sends_the_v1_signature_beside_v3_and_real_property_changes() -> None:
    built, body = _build("hubspot", "contact.propertyChange")
    assert body[0]["propertyName"] == "lifecyclestage"
    assert body[0]["propertyValue"] == "customer"
    assert isinstance(body[0]["appId"], int)
    assert body[0]["changeSource"] == "CRM"
    assert built.headers["x-hubspot-signature-version"] == "v1"
    expected = hashlib.sha256(f"{SECRET}{built.body}".encode()).hexdigest()
    assert built.headers["x-hubspot-signature"] == expected
    assert verify_signature(
        "hubspot", body=built.body, headers=built.headers, secret=SECRET, url=built.url
    )
    legacy = {key: value for key, value in built.headers.items() if key != "x-hubspot-signature-v3"}
    assert verify_signature(
        "hubspot", body=built.body, headers=legacy, secret=SECRET, hubspot_legacy="any"
    )
    assert not verify_signature(
        "hubspot", body=built.body, headers=legacy, secret=SECRET, url=built.url
    )
    creation = _build("hubspot", "contact.creation")[1][0]
    assert "propertyName" not in creation and "propertyValue" not in creation
    assert creation["changeFlag"] == "NEW"


def test_mailgun_events_carry_mailgun_fields_and_a_float_timestamp() -> None:
    failed = _build("mailgun", "failed")[1]["event-data"]
    assert failed["severity"] == "permanent"
    assert failed["reason"] == "bounce"
    assert failed["delivery-status"]["code"] == 550
    for template in ("delivered", "failed", "opened"):
        data = _build("mailgun", template)[1]["event-data"]
        assert data["event"] == template
        assert isinstance(data["timestamp"], float)
        for key in ("log-level", "envelope", "flags", "recipient-domain", "tags", "user-variables"):
            assert key in data


def test_calendly_invitee_and_routing_form_payloads() -> None:
    created = _build("calendly", "invitee.created")[1]
    assert created["created_by"].startswith("https://api.calendly.com/users/")
    payload = created["payload"]
    assert payload["status"] == "active"
    assert payload["rescheduled"] is False
    for key in ("uri", "event", "cancel_url", "reschedule_url", "tracking", "timezone"):
        assert key in payload
    canceled = _build("calendly", "invitee.canceled")[1]["payload"]
    assert canceled["status"] == "canceled"
    assert canceled["cancellation"]["canceler_type"] == "invitee"
    routing = _build("calendly", "routing_form_submission.created")[1]["payload"]
    for key in ("uri", "routing_form", "submitter", "submitter_type", "result", "tracking"):
        assert key in routing
    assert routing["result"]["type"] == "event_type"


def test_mux_data_is_the_object_the_event_names() -> None:
    asset = _build("mux", "video.asset.created")[1]
    assert asset["data"]["id"] == asset["object"]["id"]
    assert set(asset["environment"]) == {"name", "id"}
    assert asset["accessor_source"] is None and asset["request_id"] is None
    upload = _build("mux", "video.upload.asset_created")[1]
    assert upload["object"]["type"] == "upload"
    assert upload["data"]["id"] == upload["object"]["id"]
    assert upload["data"]["asset_id"]


def test_sentry_sends_its_timestamp_and_request_id_with_links() -> None:
    built, body = _build("sentry", "issue.created")
    assert built.headers["sentry-hook-timestamp"].isdigit()
    assert re.fullmatch(r"[0-9a-f-]{36}", built.headers["request-id"])
    issue = body["data"]["issue"]
    assert issue["status"] == "unresolved"
    assert set(issue["project"]) == {"id", "name", "slug"}
    assert issue["url"] and issue["web_url"] and issue["shortId"]
    assert body["actor"]["name"] == "Sentry"
    error = _build("sentry", "error.created")[1]["data"]["error"]
    for key in ("issue_id", "url", "web_url", "issue_url", "project"):
        assert key in error


def test_bitbucket_push_changes_carry_the_commit_target_and_delivery_headers() -> None:
    built, body = _build("bitbucket", "repo:push")
    change = body["push"]["changes"][0]
    assert re.fullmatch(r"[a-f0-9]{40}", change["new"]["target"]["hash"])
    assert change["new"]["target"]["type"] == "commit"
    assert not change["created"] and not change["closed"] and not change["forced"]
    assert change["old"] and change["links"] and change["commits"]
    assert body["repository"]["uuid"].startswith("{")
    assert body["actor"]["type"] == "user"
    assert built.headers["x-hook-uuid"] and built.headers["x-request-uuid"]
    assert built.headers["x-attempt-number"] == "1"


def test_docusign_carries_the_envelope_state_in_envelope_summary() -> None:
    data = _build("docusign", "envelope-declined")[1]["data"]
    assert "status" not in data and "statusChangedDateTime" not in data
    assert data["userId"]
    assert data["envelopeSummary"]["status"] == "declined"
    assert "declinedDateTime" in data["envelopeSummary"]


def test_paypal_resources_follow_each_event() -> None:
    order = _build("paypal", "CHECKOUT.ORDER.APPROVED", secret=None)[1]
    assert order["resource_version"] == "2.0"
    assert order["links"]
    resource = order["resource"]
    assert resource["intent"] == "CAPTURE"
    assert resource["status"] == "APPROVED"
    assert resource["purchase_units"][0]["reference_id"] == "default"
    assert "amount" not in resource
    subscription = _build("paypal", "BILLING.SUBSCRIPTION.CREATED", secret=None)[1]["resource"]
    assert subscription["plan_id"].startswith("P-")
    assert subscription["status"] == "APPROVAL_PENDING"
    assert subscription["quantity"] == "1"


def test_plaid_bodies_name_the_environment_and_follow_plaid_examples() -> None:
    for template in ("TRANSACTIONS", "ITEM", "AUTH"):
        assert _build("plaid", template, secret=None)[1]["environment"] == "sandbox"
    item = _build("plaid", "ITEM", secret=None)[1]
    assert item["error"]["error_code"] == "ITEM_LOGIN_REQUIRED"
    assert item["error"]["status"] == 400
    assert item["error"]["causes"] == []
    assert re.fullmatch(r"[A-Za-z0-9]{37}", item["item_id"])
    transactions = _build("plaid", "TRANSACTIONS", secret=None)[1]
    assert transactions["webhook_code"] == "SYNC_UPDATES_AVAILABLE"
    assert transactions["initial_update_complete"] is True
    assert _build("plaid", "AUTH", secret=None)[1]["error"] is None


def test_workos_names_the_client_in_context_for_user_and_session_events() -> None:
    user = _build("workos", "user.created")[1]
    assert set(user["context"]) == {"client_id"}
    assert user["context"]["client_id"].startswith("client_")
    assert user["data"]["name"] == "Todd Rundgren"
    assert user["data"]["locale"] == "en-US"
    session = _build("workos", "session.created")[1]
    assert session["context"]["client_id"].startswith("client_")
    assert _build("workos", "dsync.user.created")[1]["data"]["name"] == "Lela Block"
    organization = _build("workos", "organization.created")[1]
    assert organization["context"] == {}
    assert organization["data"]["metadata"] == {}
    assert organization["data"]["stripe_customer_id"] is None


@pytest.mark.parametrize(
    ("provider", "old", "new"),
    [("typeform", "partial_response", "form_response_partial")],
)
def test_aliases_are_not_listed(provider: str, old: str, new: str) -> None:
    templates = TEMPLATE_METADATA[provider].templates
    assert new in templates
    assert old not in templates

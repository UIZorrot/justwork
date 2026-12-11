import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs

import httpx
from fastapi.testclient import TestClient

from backend.app.billing import PaidWorkspaceBillingConfig, StripeBillingService
from backend.app.database_routing import decrypt_database_url, encrypt_database_url
from backend.app.db_gateway import DatabaseGateway
from backend.app.models import WorkspaceRecord, WorkspaceRouteRecord
from backend.app.revision_history import append_workspace_revision


class FakeStripeBillingService:
    def __init__(self) -> None:
        self.sessions: dict[str, dict] = {}

    def config(self) -> PaidWorkspaceBillingConfig:
        return PaidWorkspaceBillingConfig(
            enabled=True,
            checkout_mode="payment",
            price_id="price_paid_workspace",
            price_label="$20",
        )

    def create_paid_workspace_checkout(self, owner_user_id: str, purchase_token: str) -> dict:
        session_id = f"cs_test_{len(self.sessions) + 1}"
        session = {
            "id": session_id,
            "url": f"https://checkout.stripe.test/{session_id}",
            "status": "complete",
            "payment_status": "paid",
            "client_reference_id": owner_user_id,
            "customer": f"cus_{len(self.sessions) + 1}",
            "metadata": {
                "intent": "paid_workspace",
                "purchase_token": purchase_token,
                "owner_user_id": owner_user_id,
            },
        }
        self.sessions[session_id] = session
        return session

    def retrieve_checkout(self, session_id: str) -> dict:
        return self.sessions[session_id]

    @staticmethod
    def checkout_is_paid(session: dict) -> bool:
        return session.get("status") == "complete" and session.get("payment_status") == "paid"


class PaidWorkspaceBillingTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._env = {
            "JUSTWORK_DATABASE_URL": os.environ.get("JUSTWORK_DATABASE_URL"),
            "JUSTWORK_BACKEND_DATA_FILE": os.environ.get("JUSTWORK_BACKEND_DATA_FILE"),
            "JUSTWORK_DATABASE_ROUTING_SECRET": os.environ.get("JUSTWORK_DATABASE_ROUTING_SECRET"),
        }
        os.environ["JUSTWORK_DATABASE_URL"] = ""
        os.environ["JUSTWORK_BACKEND_DATA_FILE"] = str(Path(self._tmp.name) / "workspaces.json")
        os.environ["JUSTWORK_DATABASE_ROUTING_SECRET"] = "routing-test-secret-with-at-least-32-characters"
        from backend.app import main

        main.reset_gateway_for_tests()
        main._billing_service = FakeStripeBillingService()
        self.main = main
        self.client = TestClient(main.app)

    def tearDown(self) -> None:
        self.client.close()
        self.main.reset_gateway_for_tests()
        for key, value in self._env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def create_free_workspace(self, owner_user_id: str, index: int):
        return self.client.post(
            "/v1/workspaces",
            json={
                "owner_user_id": owner_user_id,
                "nickname": "Owner",
                "password": "secret",
                "title": f"Free {index}",
            },
        )

    def create_paid_workspace(self, owner_user_id: str, index: int):
        checkout = self.client.post(
            "/v1/billing/paid-workspace/checkout",
            json={"owner_user_id": owner_user_id},
        )
        self.assertEqual(checkout.status_code, 200, checkout.text)
        session_id = checkout.json()["checkout_session_id"]
        status_response = self.client.get(f"/v1/billing/paid-workspace/checkout/{session_id}")
        self.assertTrue(status_response.json()["paid"])
        return self.client.post(
            "/v1/workspaces/paid/complete",
            json={
                "checkout_session_id": session_id,
                "owner_user_id": owner_user_id,
                "nickname": "Owner",
                "password": "secret",
                "title": f"Paid {index}",
            },
        )

    def test_signed_webhook_survives_stale_poll_and_preserves_the_claim(self) -> None:
        """模拟浏览器关闭后到达的 Stripe 回调，以及晚到的未付款查询结果。"""
        owner = "user_paid_resume"
        checkout = self.client.post("/v1/billing/paid-workspace/checkout", json={"owner_user_id": owner})
        session_id = checkout.json()["checkout_session_id"]
        stripe = self.main._billing_service
        stripe.sessions[session_id]["payment_status"] = "unpaid"
        event = {
            "id": "evt_paid_resume",
            "type": "checkout.session.async_payment_succeeded",
            "data": {"object": {**stripe.sessions[session_id], "payment_status": "paid"}},
        }
        body = json.dumps(event).encode("utf-8")
        timestamp = int(time.time())
        secret = "whsec_fixture"
        signed = f"{timestamp}.".encode("ascii") + body
        signature = hmac.new(secret.encode("ascii"), signed, hashlib.sha256).hexdigest()
        with patch.dict(os.environ, {"STRIPE_WEBHOOK_SECRET": secret}):
            verifier = StripeBillingService()
            with patch.object(stripe, "verify_webhook", verifier.verify_webhook, create=True):
                webhook = self.client.post(
                    "/v1/billing/stripe/webhook", content=body, headers={"Stripe-Signature": f"t={timestamp},v1={signature}"},
                )
        self.assertEqual(webhook.status_code, 200, webhook.text)
        self.assertTrue(self.client.get(f"/v1/billing/paid-workspace/checkout/{session_id}").json()["paid"])

        gateway = self.main.get_gateway()
        stale = gateway.get_paid_checkout(session_id)
        self.assertIsNotNone(stale)
        assert stale is not None
        assigned = gateway.claim_paid_checkout(session_id, owner, "workspace_paid_resume_fixture", stale.updated_at)
        merged = gateway.save_paid_checkout(stale.model_copy(update={"status": "pending"}))
        self.assertEqual(merged.status, "paid")
        self.assertEqual(merged.consumed_workspace_id, assigned.consumed_workspace_id)

    def test_paid_workspaces_ignore_free_limit_and_get_four_times_storage(self) -> None:
        owner = "user_paid_limit"
        for index in range(5):
            response = self.create_free_workspace(owner, index)
            self.assertEqual(response.status_code, 200, response.text)
        blocked = self.create_free_workspace(owner, 6)
        self.assertEqual(blocked.status_code, 409)

        first_paid = self.create_paid_workspace(owner, 1)
        second_paid = self.create_paid_workspace(owner, 2)
        self.assertEqual(first_paid.status_code, 200, first_paid.text)
        self.assertEqual(second_paid.status_code, 200, second_paid.text)
        self.assertEqual(first_paid.json()["workspace"]["plan"], "paid")

        free_quota = self.client.get(f"/v1/workspaces/{self.create_free_workspace('quota_free', 1).json()['workspace']['workspace_id']}/quota")
        paid_quota = self.client.get(f"/v1/workspaces/{first_paid.json()['workspace']['workspace_id']}/quota")
        self.assertEqual(paid_quota.json()["quota"]["plan"], "paid")
        self.assertEqual(
            paid_quota.json()["quota"]["limit_bytes"],
            free_quota.json()["quota"]["limit_bytes"] * 4,
        )

    def test_paid_checkout_is_idempotent_when_completion_is_retried(self) -> None:
        owner = "user_paid_retry"
        checkout = self.client.post(
            "/v1/billing/paid-workspace/checkout",
            json={"owner_user_id": owner},
        ).json()
        body = {
            "checkout_session_id": checkout["checkout_session_id"],
            "owner_user_id": owner,
            "password": "secret",
            "title": "Paid once",
        }
        first = self.client.post("/v1/workspaces/paid/complete", json=body)
        second = self.client.post("/v1/workspaces/paid/complete", json=body)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(first.json()["workspace"]["workspace_id"], second.json()["workspace"]["workspace_id"])

    def test_paid_storage_cannot_be_configured_below_four_times_free(self) -> None:
        previous_free = os.environ.get("JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_FREE")
        previous_paid = os.environ.get("JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_PAID")
        os.environ["JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_FREE"] = "4096"
        os.environ["JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_PAID"] = "1024"
        try:
            self.assertEqual(self.main._quota_limits("paid")["workspace_max_bytes"], 16_384)
        finally:
            if previous_free is None:
                os.environ.pop("JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_FREE", None)
            else:
                os.environ["JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_FREE"] = previous_free
            if previous_paid is None:
                os.environ.pop("JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_PAID", None)
            else:
                os.environ["JUSTWORK_QUOTA_WORKSPACE_MAX_BYTES_PAID"] = previous_paid

    def test_customer_database_has_no_justwork_capacity_limits(self) -> None:
        record = WorkspaceRecord(
            workspace_id="workspace_customer_database",
            owner_user_id="user_customer_database",
            encrypted_payload="encrypted-payload",
            updated_at="2026-07-29T00:00:00Z",
            plan="paid",
            billing_status="paid",
            custom_database=True,
        )
        quota = self.main.get_workspace_quota_snapshot(record)
        self.assertEqual(quota.plan, "paid_custom_database")
        self.assertTrue(quota.unlimited)
        self.assertEqual(quota.limit_bytes, 0)
        self.assertEqual(quota.usage_ratio, 0)

        oversized_state = {
            "docs": [
                {"id": f"doc_{index}", "kind": "page", "markdown": "x" * 1000}
                for index in range(2_000)
            ]
        }
        self.main.apply_workspace_quotas_or_raise(oversized_state, "paid_custom_database")

        routed_record = DatabaseGateway._apply_route_metadata(
            record.model_copy(update={"custom_database": False}),
            WorkspaceRouteRecord(
                workspace_id=record.workspace_id,
                owner_user_id=record.owner_user_id,
                billing_status="paid",
                database_url_ciphertext="encrypted-route",
                updated_at=record.updated_at,
            ),
        )
        self.assertTrue(routed_record.custom_database)

    def test_paid_history_retains_latest_one_thousand_entries(self) -> None:
        state = {"billingPlan": "paid", "historyLimit": 1000, "revisionHistory": []}
        for index in range(1005):
            append_workspace_revision(
                state,
                operation="update",
                item_id="doc_1",
                title=f"Version {index}",
                before={},
                after={"title": f"Version {index}"},
                actor_user_id="user_1",
            )
        self.assertEqual(len(state["revisionHistory"]), 1000)
        self.assertEqual(state["revisionHistory"][0]["title"], "Version 5")

    def test_database_connection_is_encrypted_before_control_storage(self) -> None:
        database_url = "postgresql://workspace:password@example.com/customer_db"
        encrypted = encrypt_database_url(database_url)
        self.assertNotIn("password", encrypted)
        self.assertEqual(decrypt_database_url(encrypted), database_url)

    def test_invalid_custom_database_does_not_consume_the_paid_workspace(self) -> None:
        owner = "user_paid_database_retry"
        checkout = self.client.post(
            "/v1/billing/paid-workspace/checkout",
            json={"owner_user_id": owner},
        ).json()
        body = {
            "checkout_session_id": checkout["checkout_session_id"],
            "owner_user_id": owner,
            "password": "secret",
            "title": "Paid database retry",
            "custom_database_url": "sqlite:///not-supported.db",
        }
        rejected = self.client.post("/v1/workspaces/paid/complete", json=body)
        self.assertEqual(rejected.status_code, 400, rejected.text)

        body["custom_database_url"] = None
        retried = self.client.post("/v1/workspaces/paid/complete", json=body)
        self.assertEqual(retried.status_code, 200, retried.text)
        self.assertEqual(retried.json()["workspace"]["plan"], "paid")


class StripeCheckoutTransportTest(unittest.TestCase):
    def test_checkout_sends_form_encoded_bytes(self) -> None:
        """通过 HTTPX 的实际请求编码验证 Stripe 收到的是表单，测试不连接生产收款。"""
        def handle_stripe(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.method, "POST")
            self.assertEqual(request.url.path, "/v1/checkout/sessions")
            self.assertEqual(request.headers["content-type"], "application/x-www-form-urlencoded")
            self.assertEqual(request.headers["idempotency-key"], "paid-workspace:fixture-token")
            form = parse_qs(request.content.decode("ascii"))
            self.assertEqual(form["line_items[0][price]"], ["price_fixture"])
            self.assertEqual(form["metadata[owner_user_id]"], ["fixture-owner"])
            self.assertEqual(form["payment_intent_data[metadata][purchase_token]"], ["fixture-token"])
            self.assertIn("{CHECKOUT_SESSION_ID}", form["success_url"][0])
            return httpx.Response(200, json={"id": "cs_test_fixture"})

        env = {
            "STRIPE_SECRET_KEY": "sk_test_fixture",
            "STRIPE_PAID_WORKSPACE_PRICE_ID": "price_fixture",
            "STRIPE_PAID_WORKSPACE_CHECKOUT_MODE": "payment",
            "STRIPE_API_BASE": "https://stripe.invalid",
        }
        with patch.dict(os.environ, env), httpx.Client(transport=httpx.MockTransport(handle_stripe)) as client:
            with patch("backend.app.billing.httpx.request", client.request):
                session = StripeBillingService().create_paid_workspace_checkout("fixture-owner", "fixture-token")
        self.assertEqual(session["id"], "cs_test_fixture")


class StripeWebhookSignatureTest(unittest.TestCase):
    def test_webhook_signature_uses_raw_body_and_timestamp(self) -> None:
        previous = os.environ.get("STRIPE_WEBHOOK_SECRET")
        os.environ["STRIPE_WEBHOOK_SECRET"] = "whsec_test"
        try:
            service = StripeBillingService()
            timestamp = int(time.time())
            payload = json.dumps({"id": "evt_1", "type": "checkout.session.completed"}).encode("utf-8")
            signature = hmac.new(
                b"whsec_test",
                str(timestamp).encode("ascii") + b"." + payload,
                hashlib.sha256,
            ).hexdigest()
            event = service.verify_webhook(payload, f"t={timestamp},v1={signature}")
            self.assertEqual(event["id"], "evt_1")
            with self.assertRaisesRegex(ValueError, "invalid Stripe webhook signature"):
                service.verify_webhook(payload, f"t={timestamp},v1=bad")
        finally:
            if previous is None:
                os.environ.pop("STRIPE_WEBHOOK_SECRET", None)
            else:
                os.environ["STRIPE_WEBHOOK_SECRET"] = previous


if __name__ == "__main__":
    unittest.main()

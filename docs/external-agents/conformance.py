# /// script
# requires-python = ">=3.10"
# dependencies = ["openapi-spec-validator==0.7.2", "jsonschema>=4.23,<5"]
# ///
"""Run with uv run --no-project conformance.py. No Chat installation required."""
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from jsonschema import Draft202012Validator, FormatChecker, ValidationError
from openapi_spec_validator import validate

from examples.available import available
from examples.delivery import verify

ROOT = Path(__file__).resolve().parent


def load(name):
    return json.loads((ROOT / (name + ".json")).read_text())


api = load("openapi")
schemas = api["components"]["schemas"]
manifest = load("examples/manifest")


def check_manifest(data):
    schema = load("manifest.schema")
    Draft202012Validator.check_schema(schema)
    Draft202012Validator(schema, format_checker=FormatChecker()).validate(data)
    if len(json.dumps(data, ensure_ascii=False).encode()) > 1048576:
        raise ValueError("Oversized snapshot")
    names = set()
    for tool in data["tools"]:
        if tool["name"] in names:
            raise ValueError("Duplicate name")
        names.add(tool["name"])
        Draft202012Validator.check_schema(tool["inputSchema"])


class Conformance(unittest.TestCase):
    def test_openapi(self):
        validate(api, base_uri=(ROOT / "openapi.json").as_uri())
        for path, methods in api["paths"].items():
            for method, action in methods.items():
                if method != "get":
                    body = action["requestBody"]["content"]["application/json"]["schema"]
                    self.assertIn(body["$ref"].split("/")[-1], schemas, path)

    def test_catalog(self):
        check_manifest(manifest)
        with self.assertRaises(ValidationError):
            check_manifest(load("fixtures/bad-manifest"))
        with self.assertRaises(ValueError):
            check_manifest(dict(manifest, tools=manifest["tools"] + [dict(manifest["tools"][0], title="Other")]))
        for delivery in [{"mode": "mcp_events", "events": ["agent.wake"]},
                         {"mode": "webhook", "events": ["agent.wake", "approval.decided"],
                          "url": "https://bot.example.com/events"}]:
            check_manifest(dict(manifest, delivery=delivery))

    def test_operation_and_receipt(self):
        operation = load("fixtures/operation")
        validator = Draft202012Validator(schemas["Operation"], format_checker=FormatChecker())
        validator.validate(operation)
        self.assertFalse(validator.is_valid(load("fixtures/bad-operation")))
        self.assertFalse(validator.is_valid(dict(operation, operation_id="short")))
        tool = next(t for t in manifest["tools"] if t["name"] == operation["tool"])
        args = Draft202012Validator(tool["inputSchema"])
        args.validate(operation["arguments"])
        self.assertFalse(args.is_valid({"text": ""}))
        finish = load("fixtures/finish")
        receipts = Draft202012Validator(schemas["Finish"], format_checker=FormatChecker())
        receipts.validate(finish)
        self.assertFalse(receipts.is_valid(dict(finish, status="ready")))

    @patch("examples.available.HTTPSConnection")
    def test_python_request(self, connection):
        op = load("fixtures/operation")
        client = connection.return_value
        response = io.BytesIO(b'{"tools":[]}')
        response.status = 200
        client.getresponse.return_value = response
        args = ("https://chat.example.com", "synthetic", op["wake_id"], op["message_id"])
        self.assertEqual(available(*args), [])
        method, path, data, _ = client.request.call_args.args
        self.assertEqual(method, "POST")
        self.assertEqual(path, api["servers"][0]["url"] + "/tools/available")
        Draft202012Validator(schemas["Context"]).validate(json.loads(data))
        response.status = 403
        with self.assertRaises(RuntimeError):
            available(*args)

    def test_signed_delivery(self):
        vector = load("fixtures/delivery")
        headers, body, secret = vector["headers"], vector["body"].encode(), vector["secret"]
        now = int(headers["webhook-timestamp"])
        rotated = {**headers, "webhook-signature": "v1,invalid " + headers["webhook-signature"]}
        event = verify(body, rotated, secret, now)
        self.assertEqual(event["operation_id"], load("fixtures/operation")["operation_id"])
        for raw, at in [(body + b" ", now), (body, now - 301), (body, now + 301)]:
            with self.assertRaises(ValueError):
                verify(raw, headers, secret, at)


if __name__ == "__main__":
    unittest.main()

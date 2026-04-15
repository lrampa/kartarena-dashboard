"""
Lambda handler unit tests.
Dependencies: pip install moto boto3 pytest
Run: .venv/bin/python -m pytest test/test_handler.py -v
"""

import json
import os
import sys
import time
from unittest.mock import MagicMock

import boto3
import pytest
from moto import mock_aws


@pytest.fixture(autouse=True)
def aws_env(monkeypatch):
    monkeypatch.setenv("TABLE_NAME", "kartarena-dashboard")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "eu-central-1")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
    monkeypatch.setenv("AWS_SECURITY_TOKEN", "testing")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "testing")


@pytest.fixture
def setup_mock():
    with mock_aws():
        boto3.client("dynamodb", region_name="eu-central-1").create_table(
            TableName="kartarena-dashboard",
            KeySchema=[
                {"AttributeName": "pk", "KeyType": "HASH"},
                {"AttributeName": "sk", "KeyType": "RANGE"},
            ],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        # Reload handler so it picks up mocked DynamoDB
        sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "lambda"))
        if "handler" in sys.modules:
            del sys.modules["handler"]
        import handler as h
        # Re-bind the table to the mocked one
        h.ddb = boto3.resource("dynamodb", region_name="eu-central-1").Table("kartarena-dashboard")
        table = h.ddb
        yield h, table


class TestConnect:
    def test_stores_connection(self, setup_mock):
        h, table = setup_mock
        event = {
            "requestContext": {"routeKey": "$connect", "connectionId": "conn-abc",
                               "domainName": "test", "stage": "prod"},
            "queryStringParameters": {"role": "pit", "session": "s1"},
        }
        result = h._on_connect(event, "conn-abc")
        assert result["statusCode"] == 200
        item = table.get_item(Key={"pk": "CONN#conn-abc", "sk": "CONN"}).get("Item")
        assert item is not None
        assert item["role"] == "pit"
        assert item["sessionId"] == "s1"
        assert "ttl" in item


class TestDisconnect:
    def test_removes_connection(self, setup_mock):
        h, table = setup_mock
        table.put_item(Item={"pk": "CONN#conn-1", "sk": "CONN", "role": "pit", "sessionId": "s1"})
        h._on_disconnect("conn-1")
        item = table.get_item(Key={"pk": "CONN#conn-1", "sk": "CONN"}).get("Item")
        assert item is None


class TestRecordLap:
    def test_writes_lap_and_dedup(self, setup_mock):
        h, table = setup_mock
        apigw = MagicMock()
        lap = {"raceNum": 1, "kartNumber": "45", "lapNumber": 5, "timeMs": 41300}
        body = {"action": "recordLap", "sessionId": "s1", "lap": lap}
        h._record_lap(body, "conn-1", apigw)
        h._record_lap(body, "conn-2", apigw)  # duplicate
        resp = table.query(
            KeyConditionExpression="pk = :pk AND begins_with(sk, :prefix)",
            ExpressionAttributeValues={":pk": "SESSION#s1", ":prefix": "LAP#"},
        )
        assert len(resp["Items"]) == 1
        assert resp["Items"][0]["sk"] == "LAP#1#45#5"


class TestUpdateState:
    def test_writes_state(self, setup_mock):
        h, table = setup_mock
        apigw = MagicMock()
        body = {"action": "updateState", "sessionId": "s1", "state": {"currentRace": 2, "swapDone": True}}
        h._update_state(body, "conn-1", apigw)
        item = table.get_item(Key={"pk": "SESSION#s1", "sk": "STATE"}).get("Item")
        assert item["currentRace"] == 2
        assert item["swapDone"] is True


class TestGetState:
    def test_returns_state_and_laps(self, setup_mock):
        h, table = setup_mock
        table.put_item(Item={"pk": "SESSION#s1", "sk": "STATE", "currentRace": 1})
        table.put_item(Item={"pk": "SESSION#s1", "sk": "LAP#1#45#1", "timeMs": 42000})
        apigw = MagicMock()
        h._get_state({"sessionId": "s1", "currentRace": 1}, "conn-1", apigw)
        call_data = json.loads(apigw.post_to_connection.call_args[1]["Data"])
        assert call_data["action"] == "state"
        assert call_data["state"]["currentRace"] in (1, "1")
        assert len(call_data["laps"]) == 1


class TestCreateSession:
    def test_creates_meta(self, setup_mock):
        h, table = setup_mock
        apigw = MagicMock()
        h._create_session({"sessionId": "s1", "sessionName": "Test"}, "conn-1", apigw)
        item = table.get_item(Key={"pk": "SESSION#s1", "sk": "META"}).get("Item")
        assert item["sessionName"] == "Test"


class TestDeleteSession:
    def test_deletes_all_records(self, setup_mock):
        h, table = setup_mock
        table.put_item(Item={"pk": "SESSION#s1", "sk": "META", "sessionName": "Test"})
        table.put_item(Item={"pk": "SESSION#s1", "sk": "STATE", "currentRace": 1})
        table.put_item(Item={"pk": "SESSION#s1", "sk": "LAP#1#45#1", "timeMs": 42000})
        apigw = MagicMock()
        h._delete_session({"sessionId": "s1"}, "conn-1", apigw)
        resp = table.query(
            KeyConditionExpression="pk = :pk",
            ExpressionAttributeValues={":pk": "SESSION#s1"},
        )
        assert len(resp["Items"]) == 0


class TestListSessions:
    def test_lists_sessions(self, setup_mock):
        h, table = setup_mock
        table.put_item(Item={"pk": "SESSION#s1", "sk": "META", "sessionName": "Race 1"})
        table.put_item(Item={"pk": "SESSION#s2", "sk": "META", "sessionName": "Race 2"})
        apigw = MagicMock()
        h._list_sessions({}, "conn-1", apigw)
        call_data = json.loads(apigw.post_to_connection.call_args[1]["Data"])
        assert len(call_data["sessions"]) == 2
        names = {s["sessionName"] for s in call_data["sessions"]}
        assert names == {"Race 1", "Race 2"}


class TestBroadcast:
    def test_sends_to_same_session_only(self, setup_mock):
        h, table = setup_mock
        table.put_item(Item={"pk": "CONN#c1", "sk": "CONN", "sessionId": "s1", "role": "pit"})
        table.put_item(Item={"pk": "CONN#c2", "sk": "CONN", "sessionId": "s1", "role": "driver"})
        table.put_item(Item={"pk": "CONN#c3", "sk": "CONN", "sessionId": "s2", "role": "pit"})
        apigw = MagicMock()
        h._broadcast(apigw, "s1", {"action": "test"})
        conn_ids = {call[1]["ConnectionId"] for call in apigw.post_to_connection.call_args_list}
        assert "c1" in conn_ids
        assert "c2" in conn_ids
        assert "c3" not in conn_ids

    def test_cleans_up_gone_connections(self, setup_mock):
        from botocore.exceptions import ClientError
        h, table = setup_mock
        table.put_item(Item={"pk": "CONN#gone", "sk": "CONN", "sessionId": "s1", "role": "driver"})
        apigw = MagicMock()
        apigw.post_to_connection.side_effect = ClientError(
            {"Error": {"Code": "GoneException", "Message": "gone"}}, "PostToConnection"
        )
        h._broadcast(apigw, "s1", {"action": "test"})
        item = table.get_item(Key={"pk": "CONN#gone", "sk": "CONN"}).get("Item")
        assert item is None

"""WebSocket API handler for kartarena-dashboard."""

import json
import logging
import os
import time
from typing import Any

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(logging.INFO)

TABLE_NAME = os.environ["TABLE_NAME"]
ddb = boto3.resource("dynamodb").Table(TABLE_NAME)
# API GW management client is created per-invocation from the event


def handler(event: dict, context: Any) -> dict:
    rc = event["requestContext"]
    route = rc.get("routeKey", "$default")
    conn_id = rc["connectionId"]

    domain = rc.get("domainName", "")
    stage = rc.get("stage", "")
    endpoint = f"https://{domain}/{stage}"
    apigw = boto3.client("apigatewaymanagementapi", endpoint_url=endpoint)

    if route == "$connect":
        return _on_connect(event, conn_id)
    if route == "$disconnect":
        return _on_disconnect(conn_id)
    return _on_message(event, conn_id, apigw)


def _on_connect(event: dict, conn_id: str) -> dict:
    qs = event.get("queryStringParameters") or {}
    role = qs.get("role", "unknown")
    session_id = qs.get("session", "")
    ddb.put_item(Item={
        "pk": f"CONN#{conn_id}",
        "sk": "CONN",
        "role": role,
        "sessionId": session_id,
        "ttl": int(time.time()) + 86400,
    })
    return {"statusCode": 200}


def _on_disconnect(conn_id: str) -> dict:
    ddb.delete_item(Key={"pk": f"CONN#{conn_id}", "sk": "CONN"})
    return {"statusCode": 200}


def _on_message(event: dict, conn_id: str, apigw: Any) -> dict:
    body = json.loads(event.get("body", "{}"))
    action = body.get("action", "")

    actions = {
        "getState": _get_state,
        "updateState": _update_state,
        "recordLap": _record_lap,
        "listSessions": _list_sessions,
        "createSession": _create_session,
        "deleteSession": _delete_session,
    }

    fn = actions.get(action)
    if not fn:
        _post(apigw, conn_id, {"error": f"unknown action: {action}"})
        return {"statusCode": 200}

    fn(body, conn_id, apigw)
    return {"statusCode": 200}


# --- Actions ---


def _get_state(body: dict, conn_id: str, apigw: Any) -> None:
    session_id = body.get("sessionId", "")
    state = _read_state(session_id)
    laps = _read_laps(session_id, body.get("currentRace"))
    resp = {"action": "state", "state": state, "laps": laps}
    _post(apigw, conn_id, resp)


def _update_state(body: dict, conn_id: str, apigw: Any) -> None:
    session_id = body.get("sessionId", "")
    state = body.get("state", {})
    ddb.put_item(Item={
        "pk": f"SESSION#{session_id}",
        "sk": "STATE",
        **state,
    })
    laps = _read_laps(session_id, state.get("currentRace"))
    _broadcast(apigw, session_id, {"action": "state", "state": state, "laps": laps})


def _record_lap(body: dict, conn_id: str, apigw: Any) -> None:
    session_id = body.get("sessionId", "")
    lap = body.get("lap", {})
    race_num = lap.get("raceNum", 1)
    kart = lap.get("kartNumber", "")
    lap_num = lap.get("lapNumber", 0)
    sk = f"LAP#{race_num}#{kart}#{lap_num}"
    ddb.put_item(Item={
        "pk": f"SESSION#{session_id}",
        "sk": sk,
        **lap,
    })
    _broadcast(apigw, session_id, {"action": "lapRecorded", "lap": lap})


def _list_sessions(body: dict, conn_id: str, apigw: Any) -> None:
    resp = ddb.scan(
        FilterExpression="sk = :meta",
        ExpressionAttributeValues={":meta": "META"},
        ProjectionExpression="pk, sessionName, createdAt",
    )
    sessions = []
    for item in resp.get("Items", []):
        sid = item["pk"].replace("SESSION#", "")
        sessions.append({
            "sessionId": sid,
            "sessionName": item.get("sessionName", sid),
            "createdAt": item.get("createdAt", ""),
        })
    _post(apigw, conn_id, {"action": "sessions", "sessions": sessions})


def _create_session(body: dict, conn_id: str, apigw: Any) -> None:
    session_id = body.get("sessionId", "")
    session_name = body.get("sessionName", session_id)
    ddb.put_item(Item={
        "pk": f"SESSION#{session_id}",
        "sk": "META",
        "sessionName": session_name,
        "createdAt": int(time.time() * 1000),
    })
    _post(apigw, conn_id, {"action": "sessionCreated", "sessionId": session_id})


def _delete_session(body: dict, conn_id: str, apigw: Any) -> None:
    session_id = body.get("sessionId", "")
    pk = f"SESSION#{session_id}"
    # Query all items for this session and delete them
    resp = ddb.query(
        KeyConditionExpression="pk = :pk",
        ExpressionAttributeValues={":pk": pk},
        ProjectionExpression="pk, sk",
    )
    with ddb.batch_writer() as batch:
        for item in resp.get("Items", []):
            batch.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
    _post(apigw, conn_id, {"action": "sessionDeleted", "sessionId": session_id})


# --- Helpers ---


def _read_state(session_id: str) -> dict:
    resp = ddb.get_item(Key={"pk": f"SESSION#{session_id}", "sk": "STATE"})
    item = resp.get("Item", {})
    item.pop("pk", None)
    item.pop("sk", None)
    return item


def _read_laps(session_id: str, race_num: int | None = None) -> list[dict]:
    pk = f"SESSION#{session_id}"
    if race_num:
        resp = ddb.query(
            KeyConditionExpression="pk = :pk AND begins_with(sk, :prefix)",
            ExpressionAttributeValues={":pk": pk, ":prefix": f"LAP#{race_num}#"},
        )
    else:
        resp = ddb.query(
            KeyConditionExpression="pk = :pk AND begins_with(sk, :prefix)",
            ExpressionAttributeValues={":pk": pk, ":prefix": "LAP#"},
        )
    laps = []
    for item in resp.get("Items", []):
        item.pop("pk", None)
        item.pop("sk", None)
        laps.append(item)
    return laps


def _broadcast(apigw: Any, session_id: str, message: dict) -> None:
    """Send message to all connections in a session."""
    resp = ddb.scan(
        FilterExpression="begins_with(pk, :prefix) AND sk = :conn AND sessionId = :sid",
        ExpressionAttributeValues={
            ":prefix": "CONN#",
            ":conn": "CONN",
            ":sid": session_id,
        },
        ProjectionExpression="pk",
    )
    data = json.dumps(message, default=str).encode()
    for item in resp.get("Items", []):
        cid = item["pk"].replace("CONN#", "")
        _post_raw(apigw, cid, data)


def _post(apigw: Any, conn_id: str, message: dict) -> None:
    _post_raw(apigw, conn_id, json.dumps(message, default=str).encode())


def _post_raw(apigw: Any, conn_id: str, data: bytes) -> None:
    try:
        apigw.post_to_connection(ConnectionId=conn_id, Data=data)
    except ClientError as e:
        if e.response["Error"]["Code"] == "GoneException":
            ddb.delete_item(Key={"pk": f"CONN#{conn_id}", "sk": "CONN"})
        else:
            logger.error("post_to_connection error: %s", e)

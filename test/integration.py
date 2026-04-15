"""
Integration tests against live API Gateway WebSocket.
Dependencies: pip install websockets boto3
Run: python test/integration.py

Set WSS_URL env var, or the script reads it from CloudFormation stack outputs.
"""

import asyncio
import json
import os
import subprocess
import time
import sys

import websockets


def get_wss_url():
    """Get WebSocket URL from env var or CloudFormation stack outputs."""
    url = os.environ.get("WSS_URL")
    if url:
        return url
    try:
        result = subprocess.run(
            ["aws", "cloudformation", "describe-stacks",
             "--stack-name", "kartarena-dashboard",
             "--query", "Stacks[0].Outputs[?OutputKey=='WebSocketURL'].OutputValue",
             "--output", "text", "--region", "eu-central-1"],
            capture_output=True, text=True, check=True,
        )
        return result.stdout.strip()
    except Exception as e:
        print(f"Could not get WSS URL from stack outputs: {e}")
        sys.exit(1)


WSS_URL = get_wss_url()
TEST_SESSION = f"integration-test-{int(time.time())}"

passed = 0
failed = 0


async def recv_with_timeout(ws, timeout=5):
    return json.loads(await asyncio.wait_for(ws.recv(), timeout))


async def test_create_session():
    global passed, failed
    try:
        async with websockets.connect(f"{WSS_URL}?role=pit&session=") as ws:
            await ws.send(json.dumps({
                "action": "createSession",
                "sessionId": TEST_SESSION,
                "sessionName": "Integration Test",
            }))
            msg = await recv_with_timeout(ws)
            assert msg["action"] == "sessionCreated", f"Expected sessionCreated, got {msg['action']}"
            assert msg["sessionId"] == TEST_SESSION
        print("  ✓ create session")
        passed += 1
    except Exception as e:
        print(f"  ✗ create session: {e}")
        failed += 1


async def test_driver_receives_state_on_connect():
    global passed, failed
    try:
        # Pit writes state
        async with websockets.connect(f"{WSS_URL}?role=pit&session={TEST_SESSION}") as pit:
            await pit.send(json.dumps({
                "action": "updateState",
                "sessionId": TEST_SESSION,
                "state": {"sessionId": TEST_SESSION, "currentRace": 1, "swapDone": False},
            }))
            await recv_with_timeout(pit)  # broadcast back to self
        await asyncio.sleep(1)  # let DynamoDB settle

        # Driver connects and requests state
        async with websockets.connect(f"{WSS_URL}?role=driver&session={TEST_SESSION}") as driver:
            await driver.send(json.dumps({"action": "getState", "sessionId": TEST_SESSION}))
            msg = await recv_with_timeout(driver)
            assert msg["action"] == "state", f"Expected state, got {msg}"
            assert msg["state"].get("currentRace") in (1, "1"), f"Unexpected state: {msg['state']}"
        print("  ✓ driver receives state on connect")
        passed += 1
    except Exception as e:
        print(f"  ✗ driver receives state on connect: {e}")
        failed += 1


async def test_pit_broadcast_to_driver():
    global passed, failed
    try:
        async with websockets.connect(f"{WSS_URL}?role=pit&session={TEST_SESSION}") as pit, \
                     websockets.connect(f"{WSS_URL}?role=driver&session={TEST_SESSION}") as driver:
            await asyncio.sleep(0.5)  # let connections register
            await pit.send(json.dumps({
                "action": "updateState",
                "sessionId": TEST_SESSION,
                "state": {"sessionId": TEST_SESSION, "currentRace": 2},
            }))
            msg = await recv_with_timeout(driver, timeout=3)
            assert msg["action"] == "state"
            assert msg["state"]["currentRace"] == 2
        print("  ✓ pit broadcast to driver within 2s")
        passed += 1
    except Exception as e:
        print(f"  ✗ pit broadcast to driver: {e}")
        failed += 1


async def test_lap_dedup():
    global passed, failed
    try:
        lap = {"raceNum": 1, "kartNumber": "45", "lapNumber": 1, "timeMs": 42000}
        async with websockets.connect(f"{WSS_URL}?role=pit&session={TEST_SESSION}") as pit:
            # Send same lap twice from pit
            await pit.send(json.dumps({"action": "recordLap", "sessionId": TEST_SESSION, "lap": lap}))
            await recv_with_timeout(pit)  # broadcast
            await pit.send(json.dumps({"action": "recordLap", "sessionId": TEST_SESSION, "lap": lap}))
            await recv_with_timeout(pit)  # broadcast
            await asyncio.sleep(0.5)

            # Get state and check laps
            await pit.send(json.dumps({"action": "getState", "sessionId": TEST_SESSION, "currentRace": 1}))
            msg = await recv_with_timeout(pit)
            assert msg["action"] == "state", f"Expected state, got {msg}"
            laps = msg.get("laps", [])
            assert len(laps) == 1, f"Expected 1 lap, got {len(laps)}: {laps}"
        print("  ✓ lap deduplication")
        passed += 1
    except Exception as e:
        print(f"  ✗ lap deduplication: {e}")
        failed += 1


async def test_get_state_returns_laps():
    global passed, failed
    try:
        async with websockets.connect(f"{WSS_URL}?role=pit&session={TEST_SESSION}") as pit:
            await pit.send(json.dumps({"action": "getState", "sessionId": TEST_SESSION, "currentRace": 1}))
            msg = await recv_with_timeout(pit)
            assert msg["action"] == "state"
            assert isinstance(msg.get("laps"), list)
            assert len(msg["laps"]) >= 1  # from previous test
        print("  ✓ getState returns laps")
        passed += 1
    except Exception as e:
        print(f"  ✗ getState returns laps: {e}")
        failed += 1


async def test_delete_session():
    global passed, failed
    try:
        async with websockets.connect(f"{WSS_URL}?role=pit&session=") as ws:
            await ws.send(json.dumps({"action": "deleteSession", "sessionId": TEST_SESSION}))
            msg = await recv_with_timeout(ws)
            assert msg["action"] == "sessionDeleted"
        print("  ✓ delete session")
        passed += 1
    except Exception as e:
        print(f"  ✗ delete session: {e}")
        failed += 1


async def test_list_sessions_after_delete():
    global passed, failed
    try:
        async with websockets.connect(f"{WSS_URL}?role=pit&session=") as ws:
            await ws.send(json.dumps({"action": "listSessions"}))
            msg = await recv_with_timeout(ws)
            session_ids = [s["sessionId"] for s in msg.get("sessions", [])]
            assert TEST_SESSION not in session_ids
        print("  ✓ deleted session not in list")
        passed += 1
    except Exception as e:
        print(f"  ✗ deleted session not in list: {e}")
        failed += 1


async def main():
    global passed, failed
    print(f"Integration tests against {WSS_URL}")
    print(f"Test session: {TEST_SESSION}\n")

    await test_create_session()
    await test_driver_receives_state_on_connect()
    await test_pit_broadcast_to_driver()
    await test_lap_dedup()
    await test_get_state_returns_laps()
    await test_delete_session()
    await test_list_sessions_after_delete()

    print(f"\n{passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    asyncio.run(main())

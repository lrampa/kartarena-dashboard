# Kart Dashboard

A real-time race strategy app for go-kart endurance racing. Two views: a driver display mounted on the steering wheel, and a pit dashboard for strategy management.

Connects to [KartCommander](https://kartcommander.motokaryplzen.cz) live timing via WebSocket. Pit-to-driver communication via AWS API Gateway WebSocket for sub-second command delivery.

## Features

- Large lap time display, readable at a glance while driving
- Green/red flash indicating improvement or slower lap
- Joker lap strategy: automatic endgame and traffic joker recommendations
- Discreet joker indicator (green dot) not readable by competitors
- Pit dashboard with full strategy controls, lap history, joker budget
- Manual override and lap reclassification
- State persisted in DynamoDB — survives refreshes, works across multiple devices
- Session management for test vs race data separation
- PWA support, Wake Lock, auto-reconnect

See [ARCHITECTURE.md](ARCHITECTURE.md) for technical details, design decisions, and development practices.

## Usage

- **Driver view**: `https://<CloudFront domain>`
- **Pit view**: `https://<CloudFront domain>/pit.html`

1. Open pit view, create a session, select race, enter kart number, connect
2. Open driver view on phone, select the same session, enter kart number, start
3. Mount phone on steering wheel

## Development

### Mock server

```bash
node test/mock-kc-server.js
node test/mock-kc-server.js --port 9877 --karts 10 --your-kart 45 --speed 10
```

Use `?kc=` to point the app at the mock: `https://<CloudFront domain>/pit.html?kc=ws://localhost:9877`

### Tests

```bash
npm install
node test/race-engine.test.js                          # Race engine unit tests
uv venv .venv && uv pip install --python .venv/bin/python moto boto3 pytest websockets
.venv/bin/python -m pytest test/test_handler.py -v     # Lambda unit tests
.venv/bin/python test/integration.py                   # Integration tests (live API)
npx playwright install chromium && npx playwright test test/e2e.spec.js  # E2E browser tests
```

## Deployment

The deploy script handles everything: SAM deploy, patching the WebSocket URL into static files, uploading to S3, and invalidating CloudFront:

```bash
./deploy.sh --profile <your-profile>
```

To inspect stack outputs manually:

```bash
aws cloudformation describe-stacks --stack-name kartarena-dashboard --query "Stacks[0].Outputs" --profile <your-profile> --region eu-central-1
```

Outputs:
- `DashboardURL` — CloudFront URL for the site
- `BucketName` — S3 bucket for static files
- `WebSocketURL` — API Gateway WebSocket endpoint (must be set in `index.html` and `pit.html` as `WSS_API`)

### Enabling / disabling the backend

The WebSocket backend (Lambda + API GW + DynamoDB) has no authentication. To avoid cost and abuse risk between races, the Lambda is disabled by setting reserved concurrency to 0.

**Enable before race:**
```bash
aws lambda delete-function-concurrency --function-name kartarena-dashboard-ws --profile <your-profile> --region eu-central-1
```

**Disable after race:**
```bash
aws lambda put-function-concurrency --function-name kartarena-dashboard-ws --reserved-concurrent-executions 0 --profile <your-profile> --region eu-central-1
```

When disabled, the static site still works but pit↔driver sync and session management are unavailable.

## Requirements

- Safari on iOS 16.4+ or Chrome on Android (WebSocket + Wake Lock API)
- Phone must reach the live timing server

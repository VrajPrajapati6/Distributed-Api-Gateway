# API Infrastructure — Gateway Core Engine (Phase 1)

A centralized, modular API Gateway and HTTP/1.1 Reverse Proxy built from first principles on Node.js (`node:http` / `node:https`) and strict TypeScript.

---

## Architecture & Request Flow

```text
Client -> GatewayServer -> PipelineEngine
  ├── requestContext   (assigns/propagates X-Request-Id & X-Trace-Id, binds AbortController)
  ├── requestLogger    (outermost completion logger: status, durationMs, service)
  ├── errorHandler     (centralized GatewayError -> JSON error boundary)
  ├── gatewayHealth    (GET /_gateway/health)
  ├── routeResolver    (longest-prefix/exact Router + UpstreamSelector)
  ├── timeout          (per-route / per-service deadline via AbortController)
  └── proxyHandler     (HttpProxyClient + keep-alive AgentPool -> backend services :4001-:4005)
```

---

## Project Layout

- `config/routes.json` — Default routes and backend services
- `src/config/` — Typed config (`types.ts`) & validation (`loader.ts`)
- `src/core/` — `context.ts`, `errors.ts`, `middleware.ts`, `router.ts`, `registry.ts`, `server.ts`
- `src/middleware/core.ts` — Foundational pipeline middlewares
- `src/proxy/` — `headers.ts`, `agentPool.ts`, `httpProxy.ts`
- `src/utils/logger.ts` — Structured JSON logger
- `services/` — 5 lightweight HTTP backend services (`user`, `order`, `payment`, `inventory`, `notification`)
- `tests/` — Unit (`tests/unit/`) & real-socket integration tests (`tests/integration/`)

---

## Commands

```bash
npm install
npm run typecheck
npm run build
npm test

# Run locally (two terminals)
npm run dev:services
npm run dev:gateway
```

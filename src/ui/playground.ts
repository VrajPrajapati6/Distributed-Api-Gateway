/**
 * Self-contained interactive Gateway Explorer served at `GET /` when no explicit `/` route is defined.
 * Intentionally dependency-free so `tsc` compiles it directly into `dist/ui/playground.js`.
 */
export const GATEWAY_PLAYGROUND_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Distributed API Gateway — Interactive Console</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%2309090b'/%3E%3Crect x='2' y='2' width='60' height='60' rx='12' fill='none' stroke='%23fafafa' stroke-width='3'/%3E%3Ctext x='32' y='41' text-anchor='middle' font-family='ui-monospace,Menlo,Consolas,monospace' font-size='26' font-weight='800' fill='%23fafafa'%3EGW%3C/text%3E%3C/svg%3E" />
  <style>
    :root {
      --bg: #09090b;
      --surface: #111113;
      --surface-2: #18181b;
      --surface-3: #202024;
      --border: #27272a;
      --border-hi: #3f3f46;
      --text: #fafafa;
      --muted: #a1a1aa;
      --dim: #71717a;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
      min-height: 100vh;
      -webkit-font-smoothing: antialiased;
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 32px 20px 48px; }

    /* Top Header */
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 20px;
      margin-bottom: 20px;
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 14px; }
    .mark {
      width: 38px; height: 38px; border-radius: 8px;
      background: var(--text);
      border: 1px solid var(--text);
      display: grid; place-items: center;
      font-family: var(--mono); font-weight: 800; font-size: 13px; color: var(--bg);
      letter-spacing: -0.03em;
    }
    h1 { font-size: 20px; font-weight: 700; letter-spacing: -0.025em; color: var(--text); }
    .sub { font-size: 13px; color: var(--muted); }
    .status-strip { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .pill {
      display: inline-flex; align-items: center; gap: 7px;
      padding: 6px 12px; border-radius: 999px;
      background: var(--surface); border: 1px solid var(--border);
      font-size: 12px; font-family: var(--mono); color: var(--muted);
    }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dim); }
    .dot.ok { background: var(--green); }
    .dot.warn { background: var(--amber); }
    .dot.err { background: var(--red); }

    /* Architecture Notice */
    .notice {
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 3px solid var(--text);
      border-radius: 10px;
      padding: 18px 20px;
      margin-bottom: 22px;
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 20px;
      align-items: center;
    }
    .notice-title {
      font-size: 11px; font-weight: 700; text-transform: uppercase;
      letter-spacing: 0.08em; color: var(--text); margin-bottom: 6px;
    }
    .notice p { font-size: 13.5px; color: var(--muted); max-width: 820px; line-height: 1.6; }
    .notice strong { color: var(--text); font-weight: 600; }
    .readme-pill {
      padding: 10px 16px; border-radius: 8px;
      background: var(--text); border: 1px solid var(--text);
      color: var(--bg); font-size: 12.5px; font-weight: 600; text-decoration: none;
      white-space: nowrap; transition: opacity 0.15s ease;
    }
    .readme-pill:hover { opacity: 0.88; }

    /* Main Grid */
    .grid {
      display: grid;
      grid-template-columns: 390px 1fr;
      gap: 18px;
      align-items: start;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
    }
    .card-head {
      padding: 13px 16px;
      border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between;
      background: var(--surface-2);
    }
    .card-title { font-size: 13px; font-weight: 600; color: var(--text); letter-spacing: 0.01em; }
    .card-hint { font-size: 11.5px; color: var(--dim); font-family: var(--mono); }
    .card-body { padding: 12px; }

    /* Request Presets */
    .preset-list { display: flex; flex-direction: column; gap: 8px; }
    .preset {
      width: 100%; text-align: left; cursor: pointer;
      background: var(--surface-2); border: 1px solid var(--border);
      border-radius: 9px; padding: 11px 13px;
      color: var(--text); transition: border-color 0.15s, background 0.15s;
    }
    .preset:hover { border-color: var(--border-hi); background: var(--surface-3); }
    .preset.active { border-color: var(--text); background: var(--surface-3); }
    .preset-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
    .preset-name { font-size: 13px; font-weight: 600; color: var(--text); }
    .badge {
      font-family: var(--mono); font-size: 10.5px; font-weight: 600;
      padding: 2px 7px; border-radius: 5px;
      background: var(--bg); border: 1px solid var(--border-hi); color: var(--muted);
    }
    .b-get { color: #e4e4e7; }
    .b-post { color: #e4e4e7; }
    .b-burst { color: var(--amber); border-color: rgba(245,158,11,0.35); }
    .b-int { color: var(--green); border-color: rgba(34,197,94,0.35); }
    .preset-path { font-family: var(--mono); font-size: 11.5px; color: var(--text); opacity: 0.9; margin-bottom: 3px; }
    .preset-desc { font-size: 12px; color: var(--muted); }

    /* Pipeline Visualizer */
    .pipeline-box {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
    }
    .pipe-label {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      font-size: 11.5px; color: var(--muted); margin-bottom: 10px;
    }
    .pipe-note { font-family: var(--mono); color: var(--text); font-size: 11px; }
    .stages {
      display: grid;
      grid-template-columns: repeat(8, 1fr);
      gap: 6px;
    }
    .stage {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 8px 5px;
      text-align: center;
      font-size: 11px;
      color: var(--dim);
      transition: 0.15s ease;
    }
    .stage span { display: block; font-family: var(--mono); font-size: 10px; margin-bottom: 2px; opacity: 0.7; }
    .stage.pass { border-color: rgba(34,197,94,0.55); background: rgba(34,197,94,0.08); color: var(--text); }
    .stage.hit { border-color: var(--text); background: var(--text); color: var(--bg); font-weight: 600; }
    .stage.hit span { opacity: 0.65; }
    .stage.block { border-color: rgba(239,68,68,0.65); background: rgba(239,68,68,0.10); color: #fecaca; }
    .stage.warn { border-color: rgba(245,158,11,0.65); background: rgba(245,158,11,0.10); color: #fde68a; }
    .stage.skip { opacity: 0.32; border-style: dashed; }

    /* Telemetry Metrics Bar */
    .telemetry {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 10px;
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
    }
    .metric {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 11px;
    }
    .metric-k { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--dim); margin-bottom: 3px; }
    .metric-v { font-family: var(--mono); font-size: 13px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .v-ok { color: var(--green); }
    .v-warn { color: var(--amber); }
    .v-err { color: var(--red); }
    .v-cyan { color: var(--text); text-decoration: underline; text-underline-offset: 3px; }

    /* Response Tabs & Output */
    .tabs {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 16px; border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .tab-btns { display: flex; gap: 6px; }
    .tab-btn {
      background: transparent; border: 1px solid transparent; color: var(--muted);
      font-size: 12px; font-weight: 600; padding: 5px 11px; border-radius: 6px; cursor: pointer;
    }
    .tab-btn.active { background: var(--text); border-color: var(--text); color: var(--bg); }
    .trace-ids { font-family: var(--mono); font-size: 11px; color: var(--dim); }
    pre {
      margin: 0; padding: 16px;
      font-family: var(--mono); font-size: 12.5px; line-height: 1.6;
      color: #e4e4e7; background: var(--bg);
      min-height: 295px; max-height: 430px; overflow: auto;
      white-space: pre-wrap; word-break: break-word;
    }
    .headers-table {
      width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12px;
      background: var(--bg); display: none;
    }
    .headers-table th, .headers-table td {
      padding: 8px 16px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top;
    }
    .headers-table th { color: var(--text); width: 210px; font-weight: 600; }
    .headers-table td { color: var(--muted); word-break: break-all; }

    .footer-note {
      margin-top: 16px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px;
      font-size: 12px; color: var(--dim);
    }
    @media (max-width: 960px) {
      .grid { grid-template-columns: 1fr; }
      .notice { grid-template-columns: 1fr; }
      .stages { grid-template-columns: repeat(4, 1fr); }
      .telemetry { grid-template-columns: repeat(2, 1fr); }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <div class="brand">
        <div class="mark">GW</div>
        <div>
          <h1>Distributed API Gateway</h1>
          <div class="sub">Interactive Request Console — Gateway Core &amp; Traffic Management Demo</div>
        </div>
      </div>
      <div class="status-strip">
        <div class="pill"><span id="gw-dot" class="dot"></span><span id="gw-status">Checking gateway...</span></div>
        <div class="pill"><span id="redis-dot" class="dot"></span><span id="redis-status">Redis: checking...</span></div>
      </div>
    </header>

    <section class="notice">
      <div>
        <div class="notice-title">What This Page Is (And What Happens Behind It)</div>
        <p>
          This interface is intentionally just a <strong>thin request-sending layer</strong> — not a full frontend application.
          When you trigger a request below, everything that matters happens invisibly inside the <strong>Gateway Core Engine</strong>:
          request correlation, admission caps, route matching, JWT/API-key auth, Token Bucket rate limiting, response caching,
          circuit breaking, retries, load balancing, and keep-alive streaming to the 5 internal backend services.
          Full architecture diagrams and implementation details are documented in the project <strong>README.md</strong>.
        </p>
      </div>
      <a class="readme-pill" href="https://github.com/VrajPrajapati6/Distributed-Api-Gateway#readme" target="_blank" rel="noopener noreferrer">View Architecture &amp; README</a>
    </section>

    <main class="grid">
      <section class="card">
        <div class="card-head">
          <div class="card-title">Quick Gateway Scenarios</div>
          <div class="card-hint">Live HTTP Calls</div>
        </div>
        <div class="card-body">
          <div class="preset-list">
            <button class="preset" data-id="user">
              <div class="preset-top">
                <span class="preset-name">1. Public Service Routing</span>
                <span class="badge b-get">GET</span>
              </div>
              <div class="preset-path">/api/users/101</div>
              <div class="preset-desc">Proxies through pipeline to User Service (:4001) via keep-alive pool.</div>
            </button>

            <button class="preset" data-id="orders-unauth">
              <div class="preset-top">
                <span class="preset-name">2. Auth Gate (No Credentials)</span>
                <span class="badge b-get">GET -> 401</span>
              </div>
              <div class="preset-path">/api/orders</div>
              <div class="preset-desc">Rejected at auth stage before touching rate limits or Order Service.</div>
            </button>

            <button class="preset" data-id="orders-auth">
              <div class="preset-top">
                <span class="preset-name">3. Authenticated &amp; Authorized Call</span>
                <span class="badge b-get">GET + API Key</span>
              </div>
              <div class="preset-path">/api/orders (X-API-Key: dev-service-key-1)</div>
              <div class="preset-desc">Validates SHA-256 key &amp; RBAC role, strips key, forwards to Order Service.</div>
            </button>

            <button class="preset" data-id="cache">
              <div class="preset-top">
                <span class="preset-name">4. Response Cache (Click Twice)</span>
                <span class="badge b-get">MISS -> HIT</span>
              </div>
              <div class="preset-path">/api/inventory/sku-1</div>
              <div class="preset-desc">1st request hits Inventory Service (MISS); next 5s serve cached HIT.</div>
            </button>

            <button class="preset" data-id="ratelimit">
              <div class="preset-top">
                <span class="preset-name">5. Token Bucket Rate-Limit Burst</span>
                <span class="badge b-burst">12x POST -> 429</span>
              </div>
              <div class="preset-path">/api/payments/charge (cap: 10, 2/s)</div>
              <div class="preset-desc">Drains bucket across 12 rapid requests and triggers HTTP 429 + Retry-After.</div>
            </button>

            <button class="preset" data-id="metrics">
              <div class="preset-top">
                <span class="preset-name">6. Live Prometheus Metrics</span>
                <span class="badge b-int">INTERNAL</span>
              </div>
              <div class="preset-path">/metrics</div>
              <div class="preset-desc">Inspect live request, cache, and rate-limit counters generated by your clicks.</div>
            </button>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="card-title" id="res-endpoint">Select a scenario to trace the gateway pipeline</div>
          <div class="card-hint" id="res-time">Ready</div>
        </div>

        <div class="pipeline-box">
          <div class="pipe-label">
            <span>Internal Gateway Execution Trace (Invisible to Standard Clients)</span>
            <span class="pipe-note" id="pipe-summary">Awaiting request</span>
          </div>
          <div class="stages" id="stages">
            <div class="stage" data-stage="ctx"><span>01</span>Context</div>
            <div class="stage" data-stage="adm"><span>02</span>Admission</div>
            <div class="stage" data-stage="route"><span>03</span>Router</div>
            <div class="stage" data-stage="auth"><span>04</span>Auth/RBAC</div>
            <div class="stage" data-stage="rl"><span>05</span>Rate Limit</div>
            <div class="stage" data-stage="cache"><span>06</span>Cache</div>
            <div class="stage" data-stage="lb"><span>07</span>CB &amp; LB</div>
            <div class="stage" data-stage="up"><span>08</span>Backend</div>
          </div>
        </div>

        <div class="telemetry">
          <div class="metric"><div class="metric-k">HTTP Status</div><div class="metric-v" id="m-status">-</div></div>
          <div class="metric"><div class="metric-k">Latency</div><div class="metric-v" id="m-latency">-</div></div>
          <div class="metric"><div class="metric-k">X-Cache</div><div class="metric-v" id="m-cache">-</div></div>
          <div class="metric"><div class="metric-k">RateLimit Rem.</div><div class="metric-v" id="m-rl">-</div></div>
          <div class="metric"><div class="metric-k">Retry-After</div><div class="metric-v" id="m-retry">-</div></div>
        </div>

        <div class="tabs">
          <div class="tab-btns">
            <button class="tab-btn active" data-tab="body">Response Body</button>
            <button class="tab-btn" data-tab="headers">Gateway Headers</button>
          </div>
          <div class="trace-ids" id="m-ids">X-Request-Id / X-Trace-Id appear after request</div>
        </div>

        <pre id="out-body">{
  "hint": "Click any scenario on the left to send a live request through the gateway engine."
}</pre>
        <table class="headers-table" id="out-headers">
          <tbody></tbody>
        </table>
      </section>
    </main>

    <footer class="footer-note">
      <span>Gateway endpoints also inspectable via curl: /_gateway/health, /_gateway/health/redis, /metrics</span>
      <span>Note: Demo API key ("dev-service-key-1") is a local sandbox credential configured in config/routes.json.</span>
    </footer>
  </div>

  <script>
    (function () {
      var presets = {
        user: { method: 'GET', path: '/api/users/101', headers: {} },
        'orders-unauth': { method: 'GET', path: '/api/orders', headers: {} },
        'orders-auth': { method: 'GET', path: '/api/orders', headers: { 'X-API-Key': 'dev-service-key-1' } },
        cache: { method: 'GET', path: '/api/inventory/sku-1', headers: {} },
        metrics: { method: 'GET', path: '/metrics', headers: {}, internal: true }
      };

      var stageEls = Array.prototype.slice.call(document.querySelectorAll('.stage'));
      var outBody = document.getElementById('out-body');
      var outHeadersTable = document.getElementById('out-headers');
      var outHeadersBody = outHeadersTable.querySelector('tbody');

      function setStageStates(states, summary) {
        stageEls.forEach(function (el) {
          var key = el.getAttribute('data-stage');
          el.className = 'stage' + (states[key] ? ' ' + states[key] : '');
        });
        document.getElementById('pipe-summary').textContent = summary;
      }

      function inferPipelineTrace(status, headers, opts) {
        var xCache = (headers.get('x-cache') || '').toUpperCase();
        if (opts && opts.internal) {
          return {
            states: { ctx: 'hit', adm: 'skip', route: 'skip', auth: 'skip', rl: 'skip', cache: 'skip', lb: 'skip', up: 'skip' },
            summary: 'Internal endpoint short-circuited before admission, auth & proxy'
          };
        }
        if (status === 404 || status === 405) {
          return {
            states: { ctx: 'pass', adm: 'pass', route: 'block', auth: 'skip', rl: 'skip', cache: 'skip', lb: 'skip', up: 'skip' },
            summary: 'Stopped at Router (HTTP ' + status + ')'
          };
        }
        if (status === 401 || status === 403) {
          return {
            states: { ctx: 'pass', adm: 'pass', route: 'pass', auth: 'block', rl: 'skip', cache: 'skip', lb: 'skip', up: 'skip' },
            summary: 'Blocked at Auth/RBAC; rate limits & backend untouched'
          };
        }
        if (status === 429) {
          return {
            states: { ctx: 'pass', adm: 'pass', route: 'pass', auth: 'pass', rl: 'warn', cache: 'skip', lb: 'skip', up: 'skip' },
            summary: 'Rejected at Token Bucket Rate Limiter (429); backend untouched'
          };
        }
        if (xCache === 'HIT' || xCache === 'STALE') {
          return {
            states: { ctx: 'pass', adm: 'pass', route: 'pass', auth: 'pass', rl: 'pass', cache: 'hit', lb: 'skip', up: 'skip' },
            summary: 'Served directly from Response Cache (' + xCache + '); backend skipped'
          };
        }
        if (status >= 500) {
          return {
            states: { ctx: 'pass', adm: 'pass', route: 'pass', auth: 'pass', rl: 'pass', cache: 'pass', lb: 'warn', up: 'block' },
            summary: 'Upstream/reliability error (HTTP ' + status + ')'
          };
        }
        return {
          states: { ctx: 'pass', adm: 'pass', route: 'pass', auth: 'pass', rl: 'pass', cache: 'pass', lb: 'pass', up: 'pass' },
          summary: xCache === 'MISS'
            ? 'Cache MISS -> passed full pipeline, populated cache from backend'
            : 'Passed full pipeline -> forwarded over keep-alive pool to backend'
        };
      }

      function renderHeaders(headers) {
        outHeadersBody.innerHTML = '';
        headers.forEach(function (val, key) {
          var tr = document.createElement('tr');
          var th = document.createElement('th');
          var td = document.createElement('td');
          th.textContent = key;
          td.textContent = val;
          tr.appendChild(th);
          tr.appendChild(td);
          outHeadersBody.appendChild(tr);
        });
      }

      function updateMetrics(status, elapsedMs, headers) {
        var stEl = document.getElementById('m-status');
        stEl.textContent = String(status);
        stEl.className = 'metric-v ' + (status < 300 ? 'v-ok' : status === 429 ? 'v-warn' : 'v-err');

        document.getElementById('m-latency').textContent = elapsedMs.toFixed(1) + ' ms';

        var cacheVal = headers.get('x-cache') || '-';
        var cacheEl = document.getElementById('m-cache');
        cacheEl.textContent = cacheVal;
        cacheEl.className = 'metric-v ' + (cacheVal === 'HIT' || cacheVal === 'STALE' ? 'v-cyan' : '');

        var rem = headers.get('ratelimit-remaining');
        var lim = headers.get('ratelimit-limit');
        document.getElementById('m-rl').textContent = rem !== null ? rem + (lim ? ' / ' + lim : '') : '-';
        document.getElementById('m-retry').textContent = headers.get('retry-after') ? headers.get('retry-after') + 's' : '-';

        var reqId = headers.get('x-request-id') || '-';
        var traceId = headers.get('x-trace-id') || '-';
        document.getElementById('m-ids').textContent = 'req: ' + reqId.slice(0, 8) + '... | trace: ' + traceId.slice(0, 8) + '...';
      }

      async function runSingle(cfg) {
        document.getElementById('res-endpoint').textContent = cfg.method + ' ' + cfg.path;
        document.getElementById('res-time').textContent = 'Sending...';
        var started = performance.now();
        var res = await fetch(cfg.path, { method: cfg.method, headers: cfg.headers, body: cfg.body });
        var elapsed = performance.now() - started;
        var text = await res.text();
        var formatted = text;
        try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch (e) {}

        outBody.textContent = formatted;
        renderHeaders(res.headers);
        updateMetrics(res.status, elapsed, res.headers);
        var trace = inferPipelineTrace(res.status, res.headers, cfg);
        setStageStates(trace.states, trace.summary);
        document.getElementById('res-time').textContent = 'Completed in ' + elapsed.toFixed(1) + ' ms';
      }

      async function runRateLimitBurst() {
        document.getElementById('res-endpoint').textContent = 'BURST 12x POST /api/payments/charge';
        document.getElementById('res-time').textContent = 'Running burst...';
        var log = [];
        var lastRes = null;
        var lastText = '';
        var totalStart = performance.now();

        for (var i = 1; i <= 12; i++) {
          var t0 = performance.now();
          var res = await fetch('/api/payments/charge', {
            method: 'POST',
            headers: { 'X-API-Key': 'dev-service-key-1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId: 'ord-1', amount: 50, currency: 'USD' })
          });
          var dt = (performance.now() - t0).toFixed(1);
          var bodyText = await res.text();
          var rem = res.headers.get('ratelimit-remaining');
          var ra = res.headers.get('retry-after');
          log.push({
            request: i,
            status: res.status,
            remaining: rem !== null ? Number(rem) : null,
            retryAfterSec: ra !== null ? Number(ra) : null,
            latencyMs: Number(dt)
          });
          lastRes = res;
          lastText = bodyText;
        }

        var totalMs = performance.now() - totalStart;
        var parsedLast = lastText;
        try { parsedLast = JSON.parse(lastText); } catch (e) {}
        outBody.textContent = JSON.stringify({
          summary: 'Sent 12 rapid requests against payments-api (capacity: 10, refill: 2/sec)',
          attempts: log,
          finalResponse: parsedLast
        }, null, 2);
        if (lastRes) {
          renderHeaders(lastRes.headers);
          updateMetrics(lastRes.status, totalMs, lastRes.headers);
          var trace = inferPipelineTrace(lastRes.status, lastRes.headers, {});
          setStageStates(trace.states, trace.summary);
        }
        document.getElementById('res-time').textContent = '12 requests in ' + totalMs.toFixed(0) + ' ms';
      }

      document.querySelectorAll('.preset').forEach(function (btn) {
        btn.addEventListener('click', function () {
          document.querySelectorAll('.preset').forEach(function (b) { b.classList.remove('active'); });
          btn.classList.add('active');
          var id = btn.getAttribute('data-id');
          if (id === 'ratelimit') {
            void runRateLimitBurst();
          } else if (presets[id]) {
            void runSingle(presets[id]);
          }
        });
      });

      document.querySelectorAll('.tab-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
          btn.classList.add('active');
          var tab = btn.getAttribute('data-tab');
          outBody.style.display = tab === 'body' ? 'block' : 'none';
          outHeadersTable.style.display = tab === 'headers' ? 'table' : 'none';
        });
      });

      fetch('/_gateway/health')
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var gwDot = document.getElementById('gw-dot');
          gwDot.className = 'dot ok';
          document.getElementById('gw-status').textContent = 'Gateway Online · v' + (data.configVersion || '1.0.0');
          var rDot = document.getElementById('redis-dot');
          if (data.redis && data.redis.connected) {
            rDot.className = 'dot ok';
            document.getElementById('redis-status').textContent = 'Redis: connected';
          } else if (data.redis && data.redis.enabled) {
            rDot.className = 'dot warn';
            document.getElementById('redis-status').textContent = 'Redis: ' + data.redis.status;
          } else {
            rDot.className = 'dot';
            document.getElementById('redis-status').textContent = 'Mode: local memory';
          }
        })
        .catch(function () {
          document.getElementById('gw-dot').className = 'dot err';
          document.getElementById('gw-status').textContent = 'Gateway unreachable';
        });
    })();
  </script>
</body>
</html>
`;

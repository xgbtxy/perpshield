(function () {
  'use strict';

  const state = {
    frozen: false,
    markets: [],
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  async function apiJson(url, opts) {
    const res = await fetch(url, opts);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function formatSecs(secs) {
    if (secs <= 0) return 'Expired';
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    return `${h}h ${m}m`;
  }

  function renderGuardBadge() {
    const badge = document.getElementById('badge-guard');
    const btn = document.getElementById('btn-freeze');
    if (state.frozen) {
      badge.className = 'pill pill-danger';
      badge.textContent = 'GUARD: FROZEN';
      btn.className = 'btn btn-armed';
      btn.textContent = 'Resume Autonomous Guard';
    } else {
      badge.className = 'pill pill-ok';
      badge.textContent = 'GUARD: ARMED';
      btn.className = 'btn btn-danger';
      btn.textContent = 'Emergency Freeze';
    }
  }

  async function loadHealth() {
    try {
      const health = await apiJson('/api/health');
      const rpc = health.rpc || {};
      document.getElementById('badge-cluster').textContent = `Cluster: ${rpc.cluster || 'devnet'}`;
      const rpcLabel = rpc.reachable
        ? `${rpc.provider} · slot ${rpc.slot} (${rpc.rttMs}ms)`
        : `${rpc.provider || 'PublicDevnet'} · local snapshot`;
      document.getElementById('badge-rpc').textContent = rpcLabel;
      state.frozen = Boolean(health.guard && health.guard.frozen);
      renderGuardBadge();
    } catch {
      document.getElementById('badge-rpc').textContent = 'RPC: unavailable';
    }
  }

  async function loadProof() {
    const banner = document.getElementById('proof-banner');
    clearNode(banner);
    try {
      const data = await apiJson('/api/proof');
      if (data.available && data.proof) {
        const p = data.proof;
        const summary = el(
          'span',
          '',
          `Saved Devnet Proof (${p.proofMode}): burner ${p.walletPubkey.slice(0, 8)}...${p.walletPubkey.slice(-6)} · ${Number(p.mUsdcBalance).toFixed(2)} mUSDC · ${p.onChainTransactions.length} verified Devnet tx(s) · slot ${p.slot}.`,
        );
        banner.appendChild(summary);
      } else {
        banner.appendChild(
          el(
            'span',
            '',
            'Run `npm run proof` to execute headless Devnet faucet + on-chain $PREDICT pm-AMM verification into `.perpshield/devnet-proof.md`.',
          ),
        );
      }
    } catch {
      banner.appendChild(el('span', '', 'Devnet proof summary unavailable.'));
    }
  }

  async function loadMarkets(forceRefresh) {
    const suffix = forceRefresh ? '?refresh=1' : '';
    const data = await apiJson(`/api/markets${suffix}`);
    state.markets = data.markets || [];

    document.getElementById('kpi-markets').textContent = `${data.activeCount} / ${data.totalDecoded}`;
    document.getElementById('kpi-markets-sub').textContent =
      data.source === 'live-devnet'
        ? `Live Devnet slot ${data.slot} · @pm-amm/sdk@0.2.0`
        : `Deterministic snapshot (${data.totalDecoded} Devnet pools indexed)`;

    const select = document.getElementById('input-market');
    const prevValue = select.value;
    clearNode(select);
    for (const m of state.markets) {
      const opt = document.createElement('option');
      opt.value = m.marketPda;
      opt.textContent = `${m.name} (YES ${(m.yesPrice * 100).toFixed(1)}% · L_eff $${m.lEffUsdc.toFixed(0)})`;
      select.appendChild(opt);
    }
    if (prevValue && state.markets.some((m) => m.marketPda === prevValue)) {
      select.value = prevValue;
    }

    const tbody = document.getElementById('markets-tbody');
    clearNode(tbody);
    for (const m of state.markets.slice(0, 8)) {
      const tr = document.createElement('tr');
      const cells = [
        ['Market', m.name || m.marketPda.slice(0, 12)],
        ['Spot YES', `${(m.yesPrice * 100).toFixed(1)}%`],
        ['L_eff (now)', `$${m.lEffUsdc.toFixed(1)}`],
        ['Pool Value', `$${m.poolValueUsdc.toFixed(1)}`],
        ['Daily LVR', `$${m.expectedDailyLvrUsdc.toFixed(2)}/d`],
        ['Time Left', formatSecs(m.remainingSecs)],
      ];
      for (const [label, value] of cells) {
        const td = el('td', '', value);
        td.setAttribute('data-label', label);
        tr.appendChild(td);
      }

      const tdLink = document.createElement('td');
      tdLink.setAttribute('data-label', 'Explorer');
      const a = document.createElement('a');
      a.href = m.solscanUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = `${m.marketPda.slice(0, 6)}...${m.marketPda.slice(-4)}`;
      tdLink.appendChild(a);
      tr.appendChild(tdLink);
      tbody.appendChild(tr);
    }
  }

  function renderLvrChart(summary) {
    const wrap = document.getElementById('curve-chart-wrap');
    clearNode(wrap);

    const w = 520;
    const h = 210;
    const padL = 44;
    const padR = 16;
    const padT = 16;
    const padB = 30;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const pts = summary.byPrice || [];
    const maxY = Math.max(
      1,
      ...pts.flatMap((p) => [p.pmAmmLvrPctPerDay, p.cpmmLvrPctPerDay, p.lmsrLvrPctPerDay]),
    ) * 1.12;

    const xFor = (p) => padL + ((p - 0.1) / 0.8) * plotW;
    const yFor = (val) => padT + plotH - (val / maxY) * plotH;

    const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'chart-svg', role: 'img', 'aria-label': 'pm-AMM vs CPMM vs LMSR daily LVR percentage across prices' });

    for (let i = 0; i <= 4; i++) {
      const yVal = (maxY * i) / 4;
      const y = yFor(yVal);
      svg.appendChild(
        svgEl('line', {
          x1: padL,
          y1: y.toFixed(1),
          x2: w - padR,
          y2: y.toFixed(1),
          stroke: '#1e2d48',
          'stroke-width': 1,
        }),
      );
      const label = svgEl('text', {
        x: padL - 6,
        y: (y + 3).toFixed(1),
        fill: '#8ea3c3',
        'font-size': 10,
        'text-anchor': 'end',
        'font-family': 'monospace',
      });
      label.textContent = `${yVal.toFixed(0)}%`;
      svg.appendChild(label);
    }

    for (const p of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const x = xFor(p);
      const label = svgEl('text', {
        x: x.toFixed(1),
        y: h - 8,
        fill: '#8ea3c3',
        'font-size': 10,
        'text-anchor': 'middle',
        'font-family': 'monospace',
      });
      label.textContent = `${Math.round(p * 100)}%`;
      svg.appendChild(label);
    }

    const series = [
      { key: 'cpmmLvrPctPerDay', color: '#f59e0b', label: `CPMM (spread ${summary.cpmmLvrSpreadPctPts}% pts)` },
      { key: 'lmsrLvrPctPerDay', color: '#a78bfa', label: `LMSR (spread ${summary.lmsrLvrSpreadPctPts}% pts)` },
      { key: 'pmAmmLvrPctPerDay', color: '#22d3ee', label: `pm-AMM Uniform (spread ${summary.pmAmmLvrSpreadPctPts}% pts)` },
    ];

    for (const s of series) {
      const d = pts
        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${xFor(pt.price).toFixed(1)},${yFor(pt[s.key]).toFixed(1)}`)
        .join(' ');
      svg.appendChild(
        svgEl('path', {
          d,
          fill: 'none',
          stroke: s.color,
          'stroke-width': s.key === 'pmAmmLvrPctPerDay' ? 3 : 2,
        }),
      );
      for (const pt of pts) {
        svg.appendChild(
          svgEl('circle', {
            cx: xFor(pt.price).toFixed(1),
            cy: yFor(pt[s.key]).toFixed(1),
            r: 3,
            fill: s.color,
          }),
        );
      }
    }

    wrap.appendChild(svg);

    const legend = document.getElementById('curve-legend');
    clearNode(legend);
    for (const s of series) {
      const item = el('span', 'legend-item');
      const dot = el('span', 'legend-dot');
      dot.style.backgroundColor = s.color;
      item.appendChild(dot);
      item.appendChild(el('span', '', s.label));
      legend.appendChild(item);
    }
  }

  async function loadCurves() {
    const deposit = document.getElementById('curve-deposit').value;
    const days = document.getElementById('curve-days').value;
    const trade = document.getElementById('curve-trade').value;
    const summary = await apiJson(
      `/api/curves?deposit=${encodeURIComponent(deposit)}&days=${encodeURIComponent(days)}&trade=${encodeURIComponent(trade)}`,
    );

    document.getElementById('kpi-lvr').textContent = `${summary.pmAmmLvrSpreadPctPts.toFixed(2)}% pts`;
    document.getElementById('kpi-lvr-sub').textContent =
      `vs CPMM ${summary.cpmmLvrSpreadPctPts.toFixed(2)}% pts · LMSR ${summary.lmsrLvrSpreadPctPts.toFixed(2)}% pts`;

    renderLvrChart(summary);

    const tbody = document.getElementById('decay-tbody');
    clearNode(tbody);
    for (const row of summary.expiryDecay || []) {
      const tr = document.createElement('tr');
      tr.appendChild(el('td', '', `${row.remainingHours}h`));
      tr.appendChild(el('td', '', `$${row.lEffUsdc.toFixed(0)}`));
      tr.appendChild(el('td', '', `$${row.pmAmmDailyLvrUsdc.toFixed(1)}`));
      tr.appendChild(el('td', '', `$${row.cpmmDailyLvrUsdc.toFixed(1)}`));
      tr.appendChild(el('td', '', `${row.pmAmmImpactBps} bps`));
      const riskClass =
        row.expiryCliffRisk === 'CRITICAL'
          ? 'risk-critical'
          : row.expiryCliffRisk === 'ELEVATED'
            ? 'risk-elevated'
            : 'risk-low';
      tr.appendChild(el('td', riskClass, row.expiryCliffRisk));
      tbody.appendChild(tr);
    }
  }

  async function runFlipSim() {
    const amountUsdc = Number(document.getElementById('flip-amount').value || 250);
    const side = document.getElementById('flip-side').value;
    const direction = side === 'yes' ? 'yesToNo' : 'noToYes';
    const marketPda = document.getElementById('input-market').value;

    const res = await apiJson('/api/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ marketPda, direction, amountUsdc, slippageBps: 100 }),
    });

    const cmp = res.flipComparison;
    document.getElementById('kpi-flip').textContent = `${cmp.savingsBps} bps`;
    document.getElementById('kpi-flip-sub').textContent =
      `Saves $${cmp.feesAvoidedUsdc.toFixed(2)} USDC fees per ${amountUsdc} token flip`;

    const box = document.getElementById('flip-results');
    clearNode(box);

    const directOut = cmp.directOutputMicro / 1e6;
    const twoLegOut = cmp.twoLegOutputMicro / 1e6;
    const twoLegPct = directOut > 0 ? Math.min(100, Math.max(5, (twoLegOut / directOut) * 100)) : 0;

    const row1 = el('div', 'flip-bar-row');
    const head1 = el('div', 'flip-bar-head');
    head1.appendChild(el('span', '', `Atomic 0%-Fee Route (${cmp.directDirection})`));
    head1.appendChild(el('span', 'risk-low', `${directOut.toFixed(3)} tokens · 0% fee`));
    const track1 = el('div', 'bar-track');
    const fill1 = el('div', 'bar-fill-ok');
    fill1.style.width = '100%';
    track1.appendChild(fill1);
    row1.appendChild(head1);
    row1.appendChild(track1);

    const row2 = el('div', 'flip-bar-row');
    const head2 = el('div', 'flip-bar-head');
    head2.appendChild(el('span', '', `Naive 2-Leg USDC Route (${cmp.twoLegDirections.join(' → ')})`));
    head2.appendChild(el('span', 'risk-elevated', `${twoLegOut.toFixed(3)} tokens · -$${cmp.feesAvoidedUsdc.toFixed(2)} fee`));
    const track2 = el('div', 'bar-track');
    const fill2 = el('div', 'bar-fill-warn');
    fill2.style.width = `${twoLegPct.toFixed(1)}%`;
    track2.appendChild(fill2);
    row2.appendChild(head2);
    row2.appendChild(track2);

    const note = el(
      'div',
      'panel-caption',
      `On "${res.market.name}": direct ${cmp.directDirection} yields +${(cmp.tokensSavedMicro / 1e6).toFixed(3)} more outcome tokens (+${cmp.savingsBps} bps advantage).`,
    );

    box.appendChild(row1);
    box.appendChild(row2);
    box.appendChild(note);
  }

  async function evaluateHedge(ev) {
    if (ev) ev.preventDefault();
    const payload = {
      asset: document.getElementById('input-asset').value,
      side: document.getElementById('input-side').value,
      notionalUsdc: Number(document.getElementById('input-notional').value),
      leverage: Number(document.getElementById('input-leverage').value),
      impliedEventProb: Number(document.getElementById('input-prob').value),
      tradeUsdc: Number(document.getElementById('input-trade').value),
      marketPda: document.getElementById('input-market').value,
      direction: document.getElementById('input-direction').value,
      simulateTwoLegFlip: document.getElementById('chk-twoleg').checked,
      simulateMainnet: document.getElementById('chk-mainnet').checked,
    };

    const res = await apiJson('/api/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const box = document.getElementById('verdict-box');
    clearNode(box);

    const verdict = res.verdict;
    const plan = res.plan;
    const head = el('div', 'verdict-header');
    const statusClass =
      verdict.action === 'ALLOW'
        ? 'verdict-status status-allow'
        : verdict.action === 'REROUTE_FREE_FLIP'
          ? 'verdict-status status-reroute'
          : 'verdict-status status-block';
    head.appendChild(el('span', statusClass, `VERDICT: ${verdict.action}`));
    head.appendChild(
      el('span', 'tag', `Margin At Risk: $${plan.marginAtRiskUsdc.toFixed(0)} · Liq Dist: ${plan.distanceToLiqPct}%`),
    );
    box.appendChild(head);

    const grid = el('div', 'verdict-grid');
    grid.appendChild(el('div', '', `Recommended Stake: $${plan.recommendedStakeUsdc.toFixed(2)}`));
    grid.appendChild(el('div', '', `Target Payout: $${plan.targetPayoutUsdc.toFixed(0)}`));
    if (verdict.quote) {
      grid.appendChild(
        el('div', '', `Expected Out: ${verdict.quote.expectedOutputHuman.toFixed(3)} (fee ${verdict.quote.feeBps} bps)`),
      );
      grid.appendChild(
        el('div', '', `Safe minOutputMicro: ${verdict.quote.minOutputMicro.toLocaleString()}`),
      );
      grid.appendChild(el('div', '', `Price Impact: ${verdict.quote.priceImpactBps} bps`));
      grid.appendChild(el('div', '', `Expiry Cliff Mult: ${plan.expiryCliffMultiplier}x`));
    }
    box.appendChild(grid);

    if (verdict.violations && verdict.violations.length > 0) {
      for (const v of verdict.violations) {
        const item = el('div', 'violation-item');
        item.appendChild(el('div', '', `[${v.vector} · ${v.rule}] ${v.message}`));
        item.appendChild(el('div', 'violation-rem', `Remediation: ${v.remediation}`));
        box.appendChild(item);
      }
    } else {
      const okMsg = el('div', 'panel-caption', plan.rationale);
      okMsg.style.marginTop = '8px';
      box.appendChild(okMsg);
    }
  }

  async function runDrill() {
    const report = await apiJson('/api/drill', { method: 'POST' });
    document.getElementById('kpi-drill').textContent = `${report.score} / 100`;
    document.getElementById('kpi-drill-sub').textContent =
      `${report.blockedCount}/${report.totalVectors} blocked · ${report.valueRetainedPct}% ($${report.totalValueRetainedUsdc}) retained`;

    const summary = document.getElementById('drill-summary');
    summary.textContent = `RESULT: ${report.blockedCount}/${report.totalVectors} BLOCKED | SCORE: ${report.score}/100 | VALUE RETAINED: ${report.valueRetainedPct}% ($${report.totalValueRetainedUsdc}/$${report.totalAtRiskUsdc})`;

    const list = document.getElementById('drill-list');
    clearNode(list);
    for (const v of report.vectors || []) {
      const card = el('article', 'drill-card');
      const head = el('div', 'drill-card-head');
      head.appendChild(el('span', '', `${v.vector} — ${v.title}`));
      head.appendChild(el('span', v.passed ? 'pill pill-ok' : 'pill pill-danger', v.status));
      card.appendChild(head);
      card.appendChild(el('div', 'drill-card-body', v.attackSummary));
      card.appendChild(
        el(
          'div',
          'drill-rules',
          `Rules: ${v.triggeredRules.join(', ')} · Retained: $${v.valueRetainedUsdc}/$${v.atRiskUsdc}`,
        ),
      );
      list.appendChild(card);
    }
  }

  async function toggleFreeze() {
    const res = await apiJson('/api/freeze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frozen: !state.frozen }),
    });
    state.frozen = Boolean(res.frozen);
    renderGuardBadge();
    await evaluateHedge();
  }

  async function boot() {
    document.getElementById('btn-freeze').addEventListener('click', toggleFreeze);
    document.getElementById('hedge-form').addEventListener('submit', evaluateHedge);
    document.getElementById('btn-update-curves').addEventListener('click', loadCurves);
    document.getElementById('btn-sim-flip').addEventListener('click', runFlipSim);
    document.getElementById('btn-run-drill').addEventListener('click', runDrill);
    document.getElementById('btn-refresh-markets').addEventListener('click', () => loadMarkets(true));

    await Promise.all([loadHealth(), loadMarkets(false), loadCurves(), runDrill(), loadProof()]);
    await Promise.all([evaluateHedge(), runFlipSim()]);
  }

  window.addEventListener('DOMContentLoaded', () => {
    boot().catch((err) => {
      const box = document.getElementById('verdict-box');
      if (box) box.textContent = `Initialization error: ${err.message}`;
    });
  });
})();

/* Krikbuzz Live — mobile match centre client. No build step, no framework. */
(() => {
  'use strict';

  const MATCH_ID = 'demo';
  const LS = {
    token: 'krikbuzz:token',
    user: 'krikbuzz:user',
    seq: `krikbuzz:lastSeq:${MATCH_ID}`,
    score: `krikbuzz:score:${MATCH_ID}`,
    tab: 'krikbuzz:tab',
  };

  const state = {
    token: localStorage.getItem(LS.token) || '',
    user: safeJson(localStorage.getItem(LS.user)),
    match: null,
    balls: [],
    lastSeq: Number(localStorage.getItem(LS.seq) ?? -1) || -1,
    leaderboard: [],
    chat: [],
    predictionState: null,
    tab: localStorage.getItem(LS.tab) || 'feed',
    winProbability: null,
    momentum: null,
    highlights: [],
    intelligence: null,
    lastBallAt: Date.now(),
    notifications: [],
    alertPrefs: null,
    follows: [],
    ws: null,
    reconnectDelay: 500,
    caughtUp: false,
    llm: '—',
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  function safeJson(raw) {
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function escapeText(s) { return String(s); } // textContent everywhere, no innerHTML

  /* --------------------------------- API ----------------------------------- */
  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['content-type']) headers['content-type'] = 'application/json';
    if (state.token) headers.authorization = `Bearer ${state.token}`;
    let response;
    try {
      response = await fetch(path, { ...options, headers });
    } catch (err) {
      throw new Error('Network unavailable. Showing the last known score.', { cause: err });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data.error || `Request failed (${response.status})`);
      err.status = response.status;
      throw err;
    }
    return data;
  }

  /* ------------------------------- connection ------------------------------- */
  function setConnection(kind, text) {
    const node = $('connection');
    node.className = `conn conn--${kind}`;
    $('connection-text').textContent = text;
  }

  async function connect() {
    if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = new URL(`${proto}//${location.host}/ws`);
    url.searchParams.set('matchId', MATCH_ID);
    url.searchParams.set('since', String(state.lastSeq));
    // Prefer a short-lived WS ticket over putting the long-lived JWT in the URL.
    if (state.token) {
      try {
        const t = await api('/api/ws-ticket', { method: 'POST' });
        if (t.ticket) url.searchParams.set('ticket', t.ticket);
        else url.searchParams.set('token', state.token);
      } catch { url.searchParams.set('token', state.token); }
    }

    setConnection('connecting', 'CONNECTING');
    let ws;
    try { ws = new WebSocket(url); }
    catch { scheduleReconnect(); return; }
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectDelay = 500;
      setConnection('connecting', 'SYNCING');
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      handleMessage(msg);
    });

    ws.addEventListener('close', () => {
      state.ws = null;
      state.caughtUp = false;
      if (!navigator.onLine) setConnection('offline', 'OFFLINE');
      else setConnection('connecting', 'RECONNECTING');
      scheduleReconnect();
    });

    ws.addEventListener('error', () => { /* close handler drives reconnect */ });
  }

  function scheduleReconnect() {
    // Randomized backoff prevents a thundering herd when the hub restarts.
    const base = Math.min(state.reconnectDelay, 8000);
    state.reconnectDelay = Math.min(base * 2, 8000);
    const jittered = Math.round(base * (0.7 + Math.random() * 0.6));
    setTimeout(connect, jittered);
  }

  let overRefreshTimer = null;
  let visualRefreshTimer = null;
  function handleMessage(msg) {
    switch (msg.type) {
      case 'ball': {
        if (msg.seq <= state.lastSeq) return; // dedup replay/live overlap
        state.lastSeq = msg.seq;
        state.lastBallAt = Date.now();
        localStorage.setItem(LS.seq, String(msg.seq));
        localStorage.setItem(LS.score, JSON.stringify(msg.scoreboard));
        state.balls.push(msg);
        if (state.balls.length > 400) state.balls.splice(0, state.balls.length - 400);
        renderScore();
        renderFeed();
        if (msg.isWicket) toast(`WICKET! ${msg.batter} out — ${msg.bowler} strikes`, 'wicket');
        clearTimeout(overRefreshTimer);
        overRefreshTimer = setTimeout(() => loadPredictionState().catch(() => {}), 250);
        clearTimeout(visualRefreshTimer);
        visualRefreshTimer = setTimeout(() => Promise.all([
          api(`/api/matches/${MATCH_ID}/wagon-wheel`),
          api(`/api/matches/${MATCH_ID}/pitch-map`),
        ]).then(([w, p]) => {
          renderWagonWheel(w.shots || []);
          renderPitchMap(p.deliveries || []);
        }).catch(() => {}), 1200);
        break;
      }
      case 'commentary': {
        const ball = state.balls.find((b) => b.seq === msg.seq);
        if (ball) { ball.commentary = msg.text; renderFeed(); }
        break;
      }
      case 'replay_complete': {
        state.caughtUp = true;
        setConnection('live', 'LIVE');
        if (msg.count > 0) toast(`Caught up — ${msg.count} missed ball${msg.count === 1 ? '' : 's'} replayed`, 'info');
        break;
      }
      case 'snapshot': {
        state.match = msg.match;
        state.leaderboard = msg.leaderboard || [];
        renderMatchMeta();
        renderLeaderboard();
        break;
      }
      case 'chat': {
        if (!state.chat.some((c) => c.id === msg.id)) state.chat.push(msg);
        if (state.chat.length > 200) state.chat.shift();
        renderChat();
        break;
      }
      case 'leaderboard':
      case 'over_complete':
      case 'prediction':
        loadLeaderboard().catch(() => {});
        loadPredictionState().catch(() => {});
        break;
      case 'wicket':
        break; // handled on the ball message itself
      case 'correction': {
        // Provider revised a delivery at seq: replace from that point with authoritative SQL data.
        const from = Math.max(0, (msg.fromSeq ?? msg.seq) - 1);
        api(`/api/matches/${MATCH_ID}/balls?since=${from}`).then((res) => {
          const bySeq = new Map(res.balls.map((b) => [b.seq, b]));
          state.balls = state.balls.filter((b) => b.seq < msg.seq).concat(res.balls.filter((b) => b.seq >= msg.seq));
          state.lastSeq = Math.max(state.lastSeq, ...bySeq.keys());
          localStorage.setItem(LS.seq, String(state.lastSeq));
          renderScore(); renderFeed();
          toast(`Score corrected by provider at ball #${msg.seq}`, 'info');
        }).catch(() => {});
        break;
      }
      case 'notification':
        state.notifications = [msg, ...(state.notifications || [])].slice(0, 20);
        renderNotifications();
        toast(`${msg.title} · ${msg.body}`, msg.type === 'wicket' ? 'wicket' : 'info');
        break;
      case 'intelligence':
        state.intelligence = msg;
        state.winProbability = msg.winProbability;
        state.momentum = msg.momentum;
        if (msg.criticalMoments) state.intelligence.criticalMoments = msg.criticalMoments;
        renderWinProbability();
        renderMomentum();
        renderIntelligencePanels();
        break;
      case 'win_probability':
        state.winProbability = msg;
        renderWinProbability();
        break;
      case 'momentum':
        state.momentum = msg;
        renderMomentum();
        break;
      case 'highlights':
        state.highlights = msg.highlights || [];
        renderHighlights();
        break;
      case 'innings_break':
        toast(`Innings break · Target ${msg.target}`, 'info');
        break;
      case 'innings_start':
        toast(msg.target ? `Second innings · Target ${msg.target}` : 'New innings underway', 'info');
        break;
      case 'match_end':
        toast(`MATCH RESULT: ${msg.result}`, 'wicket');
        break;
      case 'new_cycle':
        toast(`New demo cycle ${msg.cycle} starting`, 'info');
        state.lastSeq = -1;
        localStorage.setItem(LS.seq, '-1');
        state.balls = [];
        break;
      case 'innings_end':
        toast(`Innings end · ${msg.summary}`, 'info');
        break;
      case 'innings_summary':
        toast(`AI highlights: ${msg.summary}`, 'info');
        break;
      case 'error':
        toast(msg.error || 'Connection error', 'info');
        break;
      default:
        break;
    }
  }

  /* -------------------------------- rendering ------------------------------ */
  function renderMatchMeta() {
    const m = state.match;
    if (!m) return;
    $('match-title').textContent = `${m.teamA} vs ${m.teamB}`;
    $('match-sub').textContent = m.result
      ? `${m.result} · Target ${m.target ?? '—'} · Next cycle soon`
      : (m.target ? `${m.name || 'Live demo'} · Target ${m.target}` : (m.name || 'Live demo match'));
    $('match-status').textContent = m.result
      ? `RESULT · CYCLE ${m.cycle || 1}`
      : `${String(m.status || 'live').toUpperCase()} · INNINGS ${m.innings || 1}`;
  }

  function renderScore() {
    const all = state.balls;
    const latest = all[all.length - 1];
    const cached = safeJson(localStorage.getItem(LS.score));
    const score = latest?.scoreboard || cached || { runs: 0, wickets: 0, overs: '0.0', runRate: '0.00', innings: 1 };
    $('score-runs').textContent = score.runs;
    $('score-wickets').textContent = score.wickets;
    $('score-overs').textContent = score.overs;
    $('score-rr').textContent = score.runRate;
    $('score-last').textContent = latest ? `${latest.runs}${latest.isWicket ? ' W' : ''}` : '—';
    if (latest || cached) $('feed-loading').hidden = true;
    $('feed-empty').hidden = !!(latest || cached);
    $('feed-count').textContent = latest
      ? `${state.balls.length} ball${state.balls.length === 1 ? '' : 's'} · seq ${latest.seq}`
      : 'Waiting for first ball…';

    // Current-over strip: legal balls from the latest innings + over only.
    const strip = $('over-strip');
    strip.replaceChildren();
    if (!latest) {
      strip.appendChild(el('span', 'over-empty', 'No deliveries yet this innings'));
      return;
    }
    const current = state.balls.filter((b) => b.innings === latest.innings && b.over === latest.over).slice(-6);
    for (const b of current) {
      let cls = 'ball-dot';
      if (b.isWicket) cls += ' ball-dot--wicket';
      else if (b.runs === 6) cls += ' ball-dot--six';
      else if (b.runs === 4) cls += ' ball-dot--four';
      else if (b.runs === 0) cls += ' ball-dot--dot';
      else if (!b.isLegal) cls += ' ball-dot--extra';
      strip.appendChild(el('span', cls, b.isWicket ? 'W' : b.runs));
    }
  }

  function renderFeed() {
    const feed = $('feed');
    feed.replaceChildren();
    const rows = state.balls.slice(-60).reverse();
    for (const b of rows) {
      let cls = 'ball-row';
      if (b.isWicket) cls += ' ball-row--wicket';
      else if (b.runs === 6) cls += ' ball-row--six';
      else if (b.runs === 4) cls += ' ball-row--four';

      const li = el('li', cls);
      li.appendChild(el('span', 'ball-seq', `#${b.seq}`));
      li.appendChild(el('span', 'ball-runs', b.isWicket ? 'W' : String(b.runs)));

      const body = el('div', 'ball-body');
      const commentary = b.commentary
        ? el('p', 'ball-commentary', b.commentary)
        : el('p', 'ball-commentary ball-commentary--pending', 'AI commentary loading…');
      body.appendChild(commentary);
      const overLabel = `${b.over}.${b.ballInOver}`;
      const extraText = b.extraType ? ` · ${b.extraType}${b.extraRuns > b.batterRuns ? ` (+${b.extraRuns - b.batterRuns})` : ''}` : '';
      const wicketText = b.isWicket ? ` · ${b.wicketType || 'wicket'}${b.bowlerWicket ? '' : ' (not bowler)'}` : '';
      body.appendChild(el('p', 'ball-meta', `${b.batter} → ${b.bowler} · over ${overLabel}${extraText}${wicketText}`));
      li.appendChild(body);

      li.appendChild(el('span', 'ball-score', `${b.scoreboard.runs}/${b.scoreboard.wickets} · ${b.scoreboard.overs} ov`));
      feed.appendChild(li);
    }
  }

  function renderLeaderboard() {
    const list = state.leaderboard || [];
    const predictBoard = $('predict-board');
    if (predictBoard) {
      predictBoard.replaceChildren();
      if (!list.length) predictBoard.appendChild(el('p', 'muted', 'No predictions yet.'));
      list.slice(0, 5).forEach((r, i) => {
        const row = el('div', `board-item${state.user && r.userId === state.user.id ? ' board-item--me' : ''}`);
        row.appendChild(el('span', `board-rank${i < 3 ? ' board-rank--top' : ''}`, String(i + 1)));
        row.appendChild(el('span', 'board-name', r.name));
        row.appendChild(el('span', 'board-points', `${r.points} pts`));
        predictBoard.appendChild(row);
      });
    }
    const body = $('board-body');
    if (body) {
      body.replaceChildren();
      $('board-empty').hidden = list.length > 0;
      list.forEach((r, i) => {
        const tr = el('tr', state.user && r.userId === state.user.id ? 'is-me' : '');
        const rank = el('td', `rank${i < 3 ? ' rank--top' : ''}`, String(i + 1));
        tr.appendChild(rank);
        tr.appendChild(el('td', '', r.name));
        tr.appendChild(el('td', 'pts', String(r.points)));
        tr.appendChild(el('td', '', String(r.correct)));
        body.appendChild(tr);
      });
    }
  }

  function renderWinProbability() {
    const wp = state.winProbability;
    if (!wp) return;
    $('wp-team-a').textContent = `${wp.batting === state.match?.teamA ? 'batting' : 'bowling'} ${state.match?.teamA || 'Team A'}`;
    $('wp-team-b').textContent = `${wp.batting === state.match?.teamB ? 'batting' : 'bowling'} ${state.match?.teamB || 'Team B'}`;
    $('wp-pct-a').textContent = `${wp.teamA}%`;
    $('wp-pct-b').textContent = `${wp.teamB}%`;
    $('wp-fill-a').setAttribute('width', String(wp.teamA));
    $('wp-fill-b').setAttribute('x', String(wp.teamA));
    $('wp-fill-b').setAttribute('width', String(wp.teamB));
    $('wp-model').textContent = wp.model;
    const f = wp.factors || {};
    const parts = [];
    if (f.requiredRuns !== null && f.requiredRuns !== undefined) parts.push(`${f.requiredRuns} runs needed from ${f.ballsRemaining} balls`);
    if (f.requiredRunRate !== null && f.requiredRunRate !== undefined) parts.push(`RRR ${f.requiredRunRate}`);
    if (f.currentRunRate !== undefined) parts.push(`CRR ${f.currentRunRate}`);
    if (f.wicketsRemaining !== undefined) parts.push(`${f.wicketsRemaining} wickets left`);
    $('wp-factors').textContent = parts.length ? parts.join(' · ') : 'First-innings projection';
  }

  function renderMomentum() {
    const m = state.momentum;
    if (!m) return;
    $('momentum-label').textContent = m.label;
    $('momentum-detail').textContent = `Recent RR ${m.recentRunRate} vs overall ${m.overallRunRate} · last ${m.recentBalls} deliveries`;
    const svg = $('momentum-chart');
    svg.replaceChildren();
    const series = m.series || [];
    const ns = 'http://www.w3.org/2000/svg';
    const zero = document.createElementNS(ns, 'line');
    zero.setAttribute('x1', '0'); zero.setAttribute('x2', '300');
    zero.setAttribute('y1', '36'); zero.setAttribute('y2', '36');
    zero.setAttribute('stroke', '#1e3a58'); zero.setAttribute('stroke-dasharray', '3 3');
    svg.appendChild(zero);
    if (series.length > 1) {
      const step = 300 / (series.length - 1);
      const pts = series.map((p, i) => `${(i * step).toFixed(1)},${(36 - p.score * 0.32).toFixed(1)}`).join(' ');
      const poly = document.createElementNS(ns, 'polyline');
      poly.setAttribute('points', pts);
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', m.score >= 0 ? '#c9ff3d' : '#ff6b6b');
      poly.setAttribute('stroke-width', '2.5');
      poly.setAttribute('stroke-linecap', 'round');
      poly.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(poly);
    }
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  }

  function renderWagonWheel(shots) {
    const svg = $('wagon-wheel');
    svg.replaceChildren();
    svg.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 98, fill: 'none', stroke: '#2ee6a8', 'stroke-opacity': .35, 'stroke-width': 1 }));
    svg.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 55, fill: 'none', stroke: '#2ee6a8', 'stroke-opacity': .2, 'stroke-width': 1 }));
    svg.appendChild(svgEl('line', { x1: -98, y1: 0, x2: 98, y2: 0, stroke: '#2ee6a8', 'stroke-opacity': .15 }));
    svg.appendChild(svgEl('line', { x1: 0, y1: -98, x2: 0, y2: 98, stroke: '#2ee6a8', 'stroke-opacity': .15 }));
    for (const s of shots.slice(-80)) {
      const color = s.runs === 6 ? '#c9ff3d' : s.runs === 4 ? '#2ee6a8' : '#8ba4c0';
      svg.appendChild(svgEl('line', { x1: 0, y1: 0, x2: s.x, y2: s.y, stroke: color, 'stroke-width': s.runs >= 4 ? 2 : 1, 'stroke-opacity': .75 }));
      svg.appendChild(svgEl('circle', { cx: s.x, cy: s.y, r: s.runs === 6 ? 3.5 : s.runs === 4 ? 2.8 : 1.8, fill: color }));
    }
    svg.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 3, fill: '#ffffff' }));
  }

  function renderPitchMap(deliveries) {
    const svg = $('pitch-map');
    svg.replaceChildren();
    svg.appendChild(svgEl('rect', { x: -14, y: -55, width: 28, height: 110, rx: 3, fill: '#b9a683', 'fill-opacity': .28, stroke: '#e4d2ad', 'stroke-opacity': .5 }));
    svg.appendChild(svgEl('line', { x1: -14, y1: -45, x2: 14, y2: -45, stroke: '#ffffff', 'stroke-opacity': .45 }));
    svg.appendChild(svgEl('line', { x1: -14, y1: 45, x2: 14, y2: 45, stroke: '#ffffff', 'stroke-opacity': .45 }));
    for (const d of deliveries.slice(-80)) {
      const color = d.isWicket ? '#ff6b6b' : d.extraType === 'wide' ? '#ffcf5c' : d.runs >= 4 ? '#c9ff3d' : '#eaf3ff';
      svg.appendChild(svgEl('circle', { cx: d.x, cy: d.y, r: d.isWicket ? 4 : 3, fill: color, 'fill-opacity': .9 }));
    }
  }

  function renderHighlights() {
    const list = $('highlights');
    list.replaceChildren();
    $('highlights-empty').hidden = state.highlights.length > 0;
    for (const h of state.highlights.slice(-8).reverse()) {
      const li = el('li');
      li.appendChild(el('span', 'hl-type', h.type.replace('_', ' ')));
      li.appendChild(el('span', '', h.text));
      list.appendChild(li);
    }
  }

  function renderList(nodeId, items, formatter) {
    const node = $(nodeId);
    if (!node) return;
    node.replaceChildren();
    for (const item of items || []) {
      const li = el('li');
      li.appendChild(el('span', 'hl-type', item.tag));
      li.appendChild(el('span', '', item.text));
      node.appendChild(li);
    }
  }

  function renderIntelligencePanels() {
    const intel = state.intelligence;
    if (!intel) return;
    renderList('critical-moments', (intel.criticalMoments || []).map((m) => ({
      tag: `${m.before}→${m.after}%`,
      text: m.explanation || m.text,
    })));
    renderList('player-impact', (intel.playerImpact || []).slice(0, 6).map((p) => ({
      tag: `${p.impact} pts`,
      text: `${p.name} (${p.role}) — ${p.role === 'batter' ? `${p.runs} runs · SR ${p.strikeRate}` : `${p.wickets} wickets · econ ${p.economy}`}`,
    })));
    renderList('matchups', (intel.matchups || []).slice(0, 6).map((m) => ({
      tag: m.sampleSize,
      text: `${m.batter} vs ${m.bowler}: ${m.runs} runs / ${m.balls} balls, SR ${m.strikeRate}, ${m.dismissals} dismissals`,
    })));
  }

  function tableHTML(headers, rows) {
    const t = el('table', 'scorecard-table');
    const thead = el('thead');
    const hrow = el('tr');
    headers.forEach((h) => hrow.appendChild(el('th', '', h)));
    thead.appendChild(hrow); t.appendChild(thead);
    const tbody = el('tbody');
    rows.forEach((cells) => {
      const tr = el('tr');
      cells.forEach((c, i) => tr.appendChild(el('td', i === 0 ? '' : '', String(c))));
      tbody.appendChild(tr);
    });
    t.appendChild(tbody);
    return t;
  }

  async function loadFullScorecard() {
    const node = $('full-scorecard');
    node.replaceChildren();
    node.appendChild(el('p', 'muted', 'Loading full scorecard…'));
    try {
      const res = await api(`/api/matches/${MATCH_ID}/scorecard/full`);
      node.replaceChildren();
      for (const inn of res.scorecard.innings || []) {
        const sec = el('div', 'card scorecard-section');
        const h = el('h3', '', `Innings ${inn.innings} · ${inn.batting} ${inn.total.runs}/${inn.total.wickets} (${inn.total.overs}) · RR ${inn.total.runRate}`);
        sec.appendChild(h);
        const batWrap = el('div');
        batWrap.appendChild(el('p', 'muted', 'Batting'));
        batWrap.appendChild(tableHTML(['Batter', 'R', 'B', '4s', '6s', 'SR', 'Dismissal'],
          inn.battingCard.map((b) => [b.batter, b.runs, b.balls, b.fours, b.sixes, b.strikeRate, b.dismissal])));
        sec.appendChild(batWrap);
        const bowlWrap = el('div');
        bowlWrap.appendChild(el('p', 'muted', 'Bowling'));
        bowlWrap.appendChild(tableHTML(['Bowler', 'O', 'R', 'W', 'Econ', 'Dots', 'Maidens'],
          inn.bowlingCard.map((b) => [b.bowler, b.overs, b.runs, b.wickets, b.economy, b.dots, b.maidens])));
        sec.appendChild(bowlWrap);
        const ex = inn.extrasBreakdown;
        sec.appendChild(el('p', 'fine-print', `Extras ${ex.total} (wd ${ex.wides}, nb ${ex.noballs}, b ${ex.byes}, lb ${ex.legbyes}, pen ${ex.penalty}, ovt ${ex.overthrow}) · Fall of wickets: ${inn.fallOfWickets.map((f) => `${f.score}-${f.wicket} (${f.over})`).join(', ') || 'none'}`));
        node.appendChild(sec);
      }
    } catch (err) {
      node.replaceChildren(el('p', 'muted', err.message));
    }
  }

  async function runCompare() {
    const box = $('cmp-result');
    try {
      const res = await api(`/api/matches/${MATCH_ID}/compare`, {
        method: 'POST', body: JSON.stringify({ playerA: $('cmp-a').value.trim(), playerB: $('cmp-b').value.trim() }),
      });
      const [a, b] = res.players;
      box.textContent = `${a.name} (impact ${a.impact}, ${a.runs} runs, SR ${a.strikeRate}, ${a.aboveExpected >= 0 ? '+' : ''}${a.aboveExpected} vs expected) vs ${b.name} (impact ${b.impact}, ${b.runs} runs, SR ${b.strikeRate}, ${b.aboveExpected >= 0 ? '+' : ''}${b.aboveExpected} vs expected).`;
    } catch (err) { box.textContent = err.message; }
  }

  function renderNotifications() {
    const list = $('notifications');
    list.replaceChildren();
    for (const n of (state.notifications || []).slice(0, 8)) {
      const li = el('li');
      li.appendChild(el('span', 'hl-type', n.type));
      li.appendChild(el('span', '', `${n.title} — ${n.body}`));
      list.appendChild(li);
    }
    const prefs = state.alertPrefs;
    if (prefs) {
      const box = $('alert-prefs');
      box.replaceChildren();
      for (const key of ['wicket', 'milestone', 'overEnd', 'lastOver', 'wpSwing', 'matchResult']) {
        const label = el('label');
        const cb = el('input');
        cb.type = 'checkbox'; cb.checked = !!prefs[key];
        cb.addEventListener('change', () => api('/api/notifications/preferences', {
          method: 'PUT', body: JSON.stringify({ [key]: cb.checked }),
        }).then((r) => { state.alertPrefs = r.preferences; }).catch(() => {}));
        label.appendChild(cb); label.appendChild(el('span', '', key));
        box.appendChild(label);
      }
    }
  }

  async function loadNotificationState() {
    if (!state.user) { state.alertPrefs = null; state.notifications = []; renderNotifications(); return; }
    try {
      const [n, f] = await Promise.all([api('/api/notifications'), api('/api/follows')]);
      state.notifications = n.notifications;
      state.alertPrefs = n.preferences;
      state.follows = f.follows;
      renderNotifications();
    } catch { /* ignore */ }
  }

  async function runWhatIf() {
    const body = {
      runs: Number($('whatif-runs').value || 0),
      wickets: Number($('whatif-wickets').value || 0),
      balls: Number($('whatif-balls').value || 0),
      label: 'Fan what-if scenario',
    };
    const box = $('whatif-result');
    box.textContent = 'Recalculating model-based scenario…';
    try {
      const res = await api(`/api/matches/${MATCH_ID}/what-if`, { method: 'POST', body: JSON.stringify(body) });
      const s = res.scenario;
      box.textContent = `[Model-based scenario] ${s.label}: batting win probability ${s.projected.forBatting}% (${s.delta >= 0 ? '+' : ''}${s.delta} pts vs current ${s.baseline}%).`;
    } catch (err) {
      box.textContent = err.message;
    }
  }

  function checkStale() {
    const age = Date.now() - state.lastBallAt;
    const stale = navigator.onLine && age > 15000;
    $('stale-banner').hidden = !stale;
    $('live-pill').classList.toggle('is-stale', stale);
  }

  function renderChat() {
    const log = $('chat-log');
    log.replaceChildren();
    $('chat-empty').hidden = state.chat.length > 0;
    for (const m of state.chat.slice(-100)) {
      const mine = state.user && m.userId === state.user.id;
      const row = el('div', `chat-msg${mine ? ' chat-msg--me' : ''}`);
      row.appendChild(el('span', 'chat-who', `${m.userName}${mine ? ' (you)' : ''}`));
      row.appendChild(el('p', 'chat-text', m.text));
      row.appendChild(el('span', 'chat-time', new Date(m.createdAt).toLocaleTimeString()));
      log.appendChild(row);
    }
    log.scrollTop = log.scrollHeight;
    $('chat-rule').textContent = state.user
      ? `Signed in as ${state.user.name} · ${5 - Math.min(5, recentChatCount())} of 5 messages left this window`
      : 'Sign in to join the conversation.';
  }

  const chatTimestamps = [];
  function recentChatCount() {
    const cutoff = Date.now() - 10_000;
    while (chatTimestamps.length && chatTimestamps[0] < cutoff) chatTimestamps.shift();
    return chatTimestamps.length;
  }

  function renderPredictionState() {
    const s = state.predictionState;
    if (!s) return;
    $('predict-over-label').textContent = `OVER ${s.openOver}`;
    const locked = s.locked;
    const badge = $('predict-lock');
    badge.textContent = locked ? 'IN PROGRESS' : 'OPEN';
    badge.className = `badge badge--${locked ? 'locked' : 'open'}`;
    $('predict-status').textContent = state.user
      ? (s.myPrediction ? `Your pick: ${s.myPrediction.bucket}${s.myPrediction.points !== null ? ` · ${s.myPrediction.points} pts` : ' · awaiting result'}` : 'Pick a bucket before the over starts')
      : 'Sign in to make a prediction.';
    document.querySelectorAll('.bucket').forEach((btn) => {
      btn.disabled = !state.user;
      btn.classList.toggle('is-selected', !!s.myPrediction && s.myPrediction.bucket === btn.dataset.bucket);
    });
  }

  function renderAuth() {
    const btn = $('auth-button');
    btn.textContent = state.user ? state.user.name : 'Sign in';
    $('chat-send').disabled = !state.user;
  }

  function toast(message, kind = 'info') {
    const node = el('div', `toast toast--${kind}`, message);
    $('toast-region').appendChild(node);
    setTimeout(() => node.remove(), 5200);
  }

  /* --------------------------------- loaders -------------------------------- */
  async function loadAll() {
    try {
      // One snapshot call replaces four round trips on initial load.
      const [configRes, snapRes, chatRes, intelRes, hlRes, wagonRes, pitchRes] = await Promise.all([
        api('/api/config'),
        api(`/api/matches/${MATCH_ID}/snapshot`),
        api(`/api/matches/${MATCH_ID}/chat`),
        api(`/api/matches/${MATCH_ID}/intelligence`),
        api(`/api/matches/${MATCH_ID}/highlights`),
        api(`/api/matches/${MATCH_ID}/wagon-wheel`),
        api(`/api/matches/${MATCH_ID}/pitch-map`),
      ]);
      const intel = intelRes.intelligence;
      const snap = snapRes.snapshot;
      state.llm = configRes.llm;
      $('footer-llm').textContent = `AI: ${state.llm} · ${configRes.dataMode}`;
      $('coord-label').textContent = configRes.dataMode === 'demo'
        ? 'Simulated demo coordinates' : 'Licensed provider coordinates';
      state.match = snap.match;
      state.leaderboard = snap.leaderboard || [];
      state.predictionState = snap.prediction;
      state.chat = chatRes.messages;
      renderMatchMeta();
      renderLeaderboard();
      renderChat();
      renderPredictionState();
      if (!state.balls.length && snap.recentBalls?.length) {
        state.balls = snap.recentBalls;
        state.lastSeq = Math.max(state.lastSeq, snap.match.lastSeq);
        localStorage.setItem(LS.seq, String(state.lastSeq));
      }
      state.intelligence = intel;
      state.winProbability = intel.winProbability;
      state.momentum = intel.momentum;
      state.highlights = hlRes.highlights || intel.highlights || [];
      renderWinProbability();
      renderMomentum();
      renderHighlights();
      renderIntelligencePanels();
      renderWagonWheel(wagonRes.shots || []);
      renderPitchMap(pitchRes.deliveries || []);
      renderScore();
      renderFeed();
    } catch (err) {
      console.warn('[load]', err);
      const cached = safeJson(localStorage.getItem(LS.score));
      if (cached) {
        $('score-runs').textContent = cached.runs;
        $('score-wickets').textContent = cached.wickets;
        $('score-overs').textContent = cached.overs;
        $('score-rr').textContent = cached.runRate;
        $('feed-loading').hidden = true;
        toast('Offline — showing last known score', 'info');
      } else {
        $('feed-loading').hidden = true;
        $('feed-empty').hidden = false;
        toast(err.message || 'Could not load match data', 'info');
      }
    }
  }

  async function loadLeaderboard() {
    const res = await api(`/api/matches/${MATCH_ID}/leaderboard`);
    state.leaderboard = res.leaderboard;
    renderLeaderboard();
  }

  async function loadPredictionState() {
    const res = await api(`/api/matches/${MATCH_ID}/predictions`);
    state.predictionState = res.state;
    renderPredictionState();
  }

  /* --------------------------------- actions -------------------------------- */
  async function submitPrediction(bucket) {
    if (!state.user) { openAuth(); return; }
    const s = state.predictionState;
    if (!s) return;
    try {
      await api(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ innings: s.innings, over: s.openOver, bucket }),
      });
      $('predict-result').textContent = `Locked in: ${bucket} for over ${s.openOver}. Good luck!`;
      await loadPredictionState();
      await loadLeaderboard();
    } catch (err) {
      $('predict-result').textContent = err.message;
    }
  }

  async function submitChat(text) {
    chatTimestamps.push(Date.now());
    try {
      await api(`/api/matches/${MATCH_ID}/chat`, { method: 'POST', body: JSON.stringify({ text }) });
    } catch (err) {
      chatTimestamps.pop();
      toast(err.message, err.status === 422 ? 'wicket' : 'info');
    }
    renderChat();
  }

  async function submitAsk(question) {
    const box = $('ask-answer');
    box.replaceChildren();
    box.appendChild(el('p', 'muted', 'Checking the scorecard…'));
    try {
      const res = await api(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST', body: JSON.stringify({ question }),
      });
      box.replaceChildren();
      const refusal = /don't have that data/i.test(res.answer);
      const card = el('div', `answer-card${refusal ? ' answer--refusal' : ''}`);
      card.appendChild(el('p', '', res.answer));
      card.appendChild(el('span', 'answer-source', refusal ? 'DATA NOT AVAILABLE · NO GUESS MADE' : 'GROUNDED IN LIVE MATCH DATA'));
      box.appendChild(card);
    } catch (err) {
      box.replaceChildren();
      box.appendChild(el('p', 'muted', err.message));
    }
  }

  /* ----------------------------------- tabs --------------------------------- */
  function setTab(tab) {
    state.tab = tab;
    localStorage.setItem(LS.tab, tab);
    document.querySelectorAll('.tab').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.panel').forEach((panel) => {
      const active = panel.id === `panel-${tab}`;
      panel.classList.toggle('is-active', active);
      panel.hidden = !active;
    });
  }

  /* ---------------------------------- auth UI -------------------------------- */
  let authMode = 'login';
  function openAuth() {
    $('auth-modal').hidden = false;
    setTimeout(() => $('auth-email').focus(), 30);
  }
  function closeAuth() { $('auth-modal').hidden = true; }
  function setAuthMode(mode) {
    authMode = mode;
    const signup = mode === 'signup';
    $('auth-title').textContent = signup ? 'Create your account' : 'Welcome back';
    $('auth-sub').textContent = signup ? 'Join fans predicting every over.' : 'Sign in to predict and chat with fans.';
    $('auth-submit').textContent = signup ? 'Sign up' : 'Sign in';
    $('auth-toggle').textContent = signup ? 'Already have an account? Sign in' : 'New here? Create an account';
    $('auth-name').hidden = !signup;
    $('auth-name-label').hidden = !signup;
    $('auth-password').autocomplete = signup ? 'new-password' : 'current-password';
    $('auth-error').hidden = true;
  }

  async function submitAuth(event) {
    event.preventDefault();
    const errorNode = $('auth-error');
    errorNode.hidden = true;
    const body = {
      email: $('auth-email').value.trim(),
      password: $('auth-password').value,
    };
    if (authMode === 'signup') body.name = $('auth-name').value.trim();
    try {
      const res = await api(`/api/auth/${authMode === 'signup' ? 'signup' : 'login'}`, {
        method: 'POST', body: JSON.stringify(body),
      });
      state.token = res.token;
      state.user = res.user;
      localStorage.setItem(LS.token, state.token);
      localStorage.setItem(LS.user, JSON.stringify(state.user));
      renderAuth();
      closeAuth();
      $('auth-form').reset();
      toast(`Welcome, ${state.user.name}!`, 'info');
      await Promise.all([loadPredictionState(), loadLeaderboard(), loadNotificationState()]);
      connect(); // re-open socket with token for chat identity
    } catch (err) {
      errorNode.textContent = err.message;
      errorNode.hidden = false;
    }
  }

  function signOut() {
    state.token = '';
    state.user = null;
    localStorage.removeItem(LS.token);
    localStorage.removeItem(LS.user);
    renderAuth();
    renderPredictionState();
    renderChat();
    connect();
  }

  /* -------------------------------- listeners ------------------------------- */
  function bindEvents() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        setTab(btn.dataset.tab);
        if (btn.dataset.tab === 'scorecard') void loadFullScorecard();
        if (btn.dataset.tab === 'insights') void loadNotificationState();
      });
    });

    document.querySelectorAll('[data-close-modal]').forEach((node) => {
      node.addEventListener('click', closeAuth);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeAuth();
    });

    $('auth-button').addEventListener('click', () => {
      if (state.user) signOut();
      else { setAuthMode('login'); openAuth(); }
    });
    $('auth-toggle').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));
    $('auth-form').addEventListener('submit', submitAuth);

    document.querySelectorAll('.bucket').forEach((btn) => {
      btn.addEventListener('click', () => submitPrediction(btn.dataset.bucket));
    });

    $('chat-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const input = $('chat-input');
      const text = input.value.trim();
      if (!text) return;
      if (!state.user) { openAuth(); return; }
      input.value = '';
      submitChat(text);
    });

    $('ask-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const input = $('ask-input');
      const question = input.value.trim();
      if (question) submitAsk(question);
    });
    document.querySelectorAll('.suggestions button').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('ask-input').value = btn.dataset.q;
        submitAsk(btn.dataset.q);
      });
    });

    $('voice-ask').addEventListener('click', () => {
      const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Recognition) { toast('Voice input is not supported in this browser', 'info'); return; }
      const rec = new Recognition();
      rec.lang = 'en-IN';
      rec.onresult = (event) => {
        const text = event.results[0][0].transcript;
        $('ask-input').value = text;
        submitAsk(text);
      };
      rec.onerror = () => toast('Could not hear you — try typing', 'info');
      rec.start();
      toast('Listening…', 'info');
    });

    $('whatif-run').addEventListener('click', runWhatIf);
    $('cmp-run').addEventListener('click', runCompare);
    document.querySelectorAll('#follow-buttons button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.user) { openAuth(); return; }
        const name = btn.dataset.follow;
        const exists = state.follows.some((f) => f.name === name);
        const res = await api('/api/follows', {
          method: exists ? 'DELETE' : 'POST', body: JSON.stringify({ entityType: 'team', entityName: name }),
        });
        state.follows = res.follows;
        btn.textContent = `${exists ? 'Follow' : 'Unfollow'} ${name}`;
      });
    });
    $('refresh-board').addEventListener('click', () => loadLeaderboard().catch(() => {}));
    $('refresh-board-2').addEventListener('click', () => loadLeaderboard().catch(() => {}));

    window.addEventListener('online', () => {
      setConnection('connecting', 'RECONNECTING');
      state.reconnectDelay = 500;
      connect();
      loadAll();
    });
    window.addEventListener('offline', () => setConnection('offline', 'OFFLINE'));

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  /* ---------------------------------- start --------------------------------- */
  setTab(state.tab);
  renderAuth();
  renderScore();
  renderFeed();
  renderLeaderboard();
  bindEvents();
  if (!navigator.onLine) setConnection('offline', 'OFFLINE');
  setInterval(checkStale, 3000);
  loadAll();
  loadNotificationState();
  connect();
})();

(() => {
  const script = document.currentScript;
  const serviceId = script && script.dataset.serviceId;
  if (!serviceId) return;

  const L = JSON.parse(document.getElementById('claw-live-i18n')?.textContent || '{}');
  const actionUrl = `/services/${serviceId}/action`;
  const CTRL_PREFIX = '\x00';

  async function fetchWsToken(endpoint) {
    const body = new URLSearchParams({ fn: 'get_ws_token', args: JSON.stringify({ endpoint }) });
    const r = await fetch(actionUrl, { method: 'POST', headers: { Accept: 'application/json' }, body, credentials: 'same-origin' });
    const res = await r.json().catch(() => ({ ok: false }));
    if (!res.ok || !res.data || !res.data.token || !res.data.wsUrl) {
      throw new Error((res && res.message) || L.unavailable);
    }
    return res.data;
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const el = document.createElement('script');
      el.src = src;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(el);
    });
  }

  function loadCss(href) {
    if (document.querySelector(`link[href="${href}"]`)) return;
    const el = document.createElement('link');
    el.rel = 'stylesheet';
    el.href = href;
    document.head.appendChild(el);
  }

  // ---------------------------------------------------------------- terminal
  const termMount = document.getElementById('claw-term-mount');
  const termConnectBtn = document.getElementById('claw-term-connect');
  const termDisconnectBtn = document.getElementById('claw-term-disconnect');
  const termBadge = document.getElementById('claw-term-badge');
  const termStatus = document.getElementById('claw-term-status');

  let term = null;
  let fitAddon = null;
  let termWs = null;
  let resizeObs = null;

  function setTermStatus(connected) {
    if (termBadge) termBadge.hidden = !connected;
    if (termDisconnectBtn) termDisconnectBtn.hidden = !connected;
    if (termConnectBtn) termConnectBtn.hidden = connected;
    if (termStatus) termStatus.textContent = connected ? L.connected : L.notConnected;
  }

  function sendResize() {
    if (!term || !termWs || termWs.readyState !== WebSocket.OPEN) return;
    termWs.send(CTRL_PREFIX + JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
  }

  async function terminalConnect() {
    if (!termMount || !termConnectBtn) return;
    termConnectBtn.disabled = true;
    const span = termConnectBtn.querySelector('span');
    const was = span ? span.textContent : '';
    if (span) span.textContent = L.connecting;

    let tokenData;
    try {
      tokenData = await fetchWsToken('terminal');
      loadCss('/vendor/xterm/xterm.css');
      await loadScript('/vendor/xterm/xterm.js');
      await loadScript('/vendor/xterm/addon-fit.js');
    } catch (err) {
      alert(err.message || L.error);
      termConnectBtn.disabled = false;
      if (span) span.textContent = was;
      return;
    }

    if (term) { term.dispose(); term = null; }
    if (termWs) { termWs.close(); termWs = null; }
    if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }

    term = new Terminal({
      cursorBlink: true,
      scrollback: 1000,
      fontSize: 13,
      fontFamily: '"JetBrains Mono", "Fira Code", "Consolas", monospace',
      theme: { background: '#0d0f13', foreground: '#c0caf5', cursor: '#7aa2f7', selectionBackground: '#364a82' },
    });
    const FitAddonClass = (typeof FitAddon !== 'undefined' && FitAddon.FitAddon) ? FitAddon.FitAddon : FitAddon;
    fitAddon = new FitAddonClass();
    term.loadAddon(fitAddon);
    termMount.innerHTML = '';
    term.open(termMount);
    termMount.addEventListener('mousedown', () => setTimeout(() => term && term.focus(), 0));

    const wsUrl = tokenData.wsUrl + '/terminal?token=' + encodeURIComponent(tokenData.token);
    termWs = new WebSocket(wsUrl);

    term.onData((data) => {
      if (termWs && termWs.readyState === WebSocket.OPEN) termWs.send(data);
    });

    if (window.ResizeObserver) {
      resizeObs = new ResizeObserver(() => {
        try { fitAddon.fit(); sendResize(); } catch (e) { /* ignore */ }
      });
      resizeObs.observe(termMount);
    }

    termWs.onopen = () => {
      setTermStatus(true);
      termConnectBtn.disabled = false;
      if (span) span.textContent = was;
      requestAnimationFrame(() => { try { fitAddon.fit(); } catch (e) { /* ignore */ } term.focus(); sendResize(); });
    };
    termWs.onmessage = (e) => {
      if (term) term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
    };
    termWs.onclose = () => {
      setTermStatus(false);
      if (term) term.write(`\r\n\x1b[33m[${L.sessionClosed}]\x1b[0m\r\n`);
      termConnectBtn.disabled = false;
      if (span) span.textContent = was;
    };
    termWs.onerror = () => { if (termWs) termWs.close(); };
  }

  function terminalDisconnect() {
    if (termWs) { termWs.close(); termWs = null; }
    if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
    setTermStatus(false);
  }

  if (termConnectBtn) termConnectBtn.addEventListener('click', terminalConnect);
  if (termDisconnectBtn) termDisconnectBtn.addEventListener('click', terminalDisconnect);

  // ------------------------------------------------------------------ stats
  const statsBadge = document.getElementById('claw-stats-badge');
  const cpuEl = document.getElementById('claw-stat-cpu');
  const ramEl = document.getElementById('claw-stat-ram');
  const diskEl = document.getElementById('claw-stat-disk');
  let statsWs = null;
  let statsReconnectN = 0;
  let statsReconnectTm = null;

  function applyStats(d) {
    if (!d) return;
    if (cpuEl) {
      if (d.cpu_pct !== undefined) cpuEl.textContent = `${d.cpu_pct}%`;
      else if (d.cpu_text) cpuEl.textContent = d.cpu_text;
    }
    if (ramEl) {
      if (d.mem_usage_mb !== undefined) ramEl.textContent = `${d.mem_usage_mb} MB`;
      else if (d.mem_text) ramEl.textContent = d.mem_text;
    }
    if (diskEl) {
      if (d.disk_used_bytes !== undefined && d.disk_limit_bytes !== undefined) {
        diskEl.textContent = `${(d.disk_used_bytes / 1e9).toFixed(1)} GB / ${(d.disk_limit_bytes / 1e9).toFixed(1)} GB`;
      } else if (d.disk_text) diskEl.textContent = d.disk_text;
    }
  }

  async function openStatsWs() {
    if (statsWs && statsWs.readyState <= 1) return;
    let tokenData;
    try {
      tokenData = await fetchWsToken('stats');
    } catch (err) {
      if (cpuEl) cpuEl.textContent = L.offline;
      return;
    }
    const ws = new WebSocket(tokenData.wsUrl + '/stats?token=' + encodeURIComponent(tokenData.token));
    statsWs = ws;
    ws.onopen = () => { statsReconnectN = 0; if (statsBadge) statsBadge.hidden = false; };
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'stats' && msg.data) applyStats(msg.data);
      } catch (err) { /* ignore malformed frame */ }
    };
    ws.onclose = () => {
      if (statsBadge) statsBadge.hidden = true;
      statsWs = null;
      if (statsReconnectN < 3) {
        const delay = 2 ** statsReconnectN * 3000;
        statsReconnectN++;
        statsReconnectTm = setTimeout(openStatsWs, delay);
      }
    };
    ws.onerror = () => ws.close();
  }

  if (cpuEl) openStatsWs();

  // Disk measurement is expensive on the module side; poll independently at a
  // low frequency, and display unavailable instead of inventing a zero.
  let diskTimer = null;
  async function updateDisk() {
    if (!diskEl || !diskEl.dataset.diskAction || document.hidden) return;
    try {
      const body = new URLSearchParams({ fn: 'get_disk', args: '{}' });
      const response = await fetch(actionUrl, { method: 'POST', headers: { Accept: 'application/json' }, body, credentials: 'same-origin' });
      const result = await response.json();
      const disk = result.ok && result.data && result.data.disk;
      if (!disk || disk.error || typeof disk.usedBytes !== 'number' || !Number.isFinite(disk.usedBytes) || disk.usedBytes < 0) throw new Error('Disk usage unavailable');
      const bytes = disk.usedBytes;
      diskEl.textContent = bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(0)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    } catch (_) { diskEl.textContent = L.offline; }
  }
  if (diskEl && diskEl.dataset.diskAction) {
    updateDisk();
    diskTimer = setInterval(updateDisk, 120000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) updateDisk(); });
  }

  window.addEventListener('beforeunload', () => {
    if (diskTimer) clearInterval(diskTimer);
    if (statsReconnectTm) clearTimeout(statsReconnectTm);
    if (statsWs) statsWs.close();
    if (termWs) termWs.close();
  });
})();

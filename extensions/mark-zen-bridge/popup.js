document.addEventListener('DOMContentLoaded', async () => {
  const statusEl = document.getElementById('status');
  const syncBtn = document.getElementById('syncBtn');
  const resultEl = document.getElementById('syncResult');

  function setStatus(connected, lastError) {
    if (!statusEl) return;
    const dot = document.createElement('span');
    dot.className = connected ? 'dot' : 'dot off';
    const label = connected
      ? 'Connected'
      : 'Offline' + (lastError ? ' — ' + String(lastError).slice(0, 120) : '');
    statusEl.replaceChildren(dot, document.createTextNode(label));
  }

  function setSyncResult(text, isError) {
    if (!resultEl) return;
    resultEl.textContent = text || '';
    resultEl.className = isError ? 'result error' : 'result';
  }

  async function refreshStatus() {
    try {
      const st = await browser.runtime.sendMessage({ type: 'get_status' });
      const connected = Boolean(st && st.connected === true);
      setStatus(connected, connected ? '' : (st && typeof st.lastError === 'string' ? st.lastError : ''));
      return connected;
    } catch {
      setStatus(false, '');
      return false;
    }
  }

  await refreshStatus();

  syncBtn?.addEventListener('click', async () => {
    syncBtn.disabled = true;
    syncBtn.textContent = 'Syncing…';
    setSyncResult('', false);
    let res = null;
    try {
      res = await browser.runtime.sendMessage({ type: 'sync_now' });
    } catch {
      res = null;
    }
    // Honest outcome only: a dead bridge or failed sync must never read as
    // "Synced ✓" (the previous popup claimed success unconditionally).
    if (res && res.ok === true) {
      setSyncResult('Synced to Mark ✓', false);
    } else {
      const detail = res && typeof res.error === 'string' && res.error ? ' — ' + res.error.slice(0, 160) : '';
      setSyncResult('Sync failed' + detail, true);
      await refreshStatus();
    }
    syncBtn.disabled = false;
    syncBtn.textContent = 'Sync Tabs & Session to Mark';
  });
});
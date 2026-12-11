document.addEventListener('DOMContentLoaded', async () => {
  const statusEl = document.getElementById('status');
  const syncBtn = document.getElementById('syncBtn');
  try {
    const st = await browser.runtime.sendMessage({ type: 'get_status' });
    statusEl.innerHTML = st?.connected
      ? '<span class="dot"></span>Connected'
      : '<span class="dot off"></span>Offline';
  } catch {
    statusEl.innerHTML = '<span class="dot off"></span>Offline';
  }
  syncBtn?.addEventListener('click', async () => {
    syncBtn.textContent = 'Syncing…';
    await browser.runtime.sendMessage({ type: 'sync_now' });
    syncBtn.textContent = 'Synced to Lark ✓';
    setTimeout(() => { syncBtn.textContent = 'Sync Tabs & Session to Lark'; }, 1600);
  });
});

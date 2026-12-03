const DEFAULTS = { enabled: true, delay: 3, muteGuard: true, showHud: true, speed: 1, guard: true };

chrome.storage.sync.get(DEFAULTS, (cfg) => {
  document.getElementById('enabled').checked = !!cfg.enabled;
  document.getElementById('guard').checked = !!cfg.guard;
  document.getElementById('delay').value = cfg.delay;
  document.getElementById('speed').value = String(cfg.speed);
  document.getElementById('hud').checked = !!cfg.showHud;
  document.getElementById('dot').style.background = cfg.enabled ? '#38d39f' : '#888';
});

const save = (patch) => chrome.storage.sync.set(patch);

document.getElementById('enabled').addEventListener('change', (e) => {
  save({ enabled: e.target.checked });
  document.getElementById('dot').style.background = e.target.checked ? '#38d39f' : '#888';
});
document.getElementById('guard').addEventListener('change', (e) => {
  save({ guard: e.target.checked });
});
document.getElementById('delay').addEventListener('change', (e) => {
  const v = Math.max(0, Math.min(60, Number(e.target.value) || 0));
  e.target.value = v;
  save({ delay: v });
});
document.getElementById('speed').addEventListener('change', (e) => {
  save({ speed: Number(e.target.value) || 1 });
});
document.getElementById('hud').addEventListener('change', (e) => save({ showHud: e.target.checked }));

document.getElementById('copyLogs').addEventListener('click', async () => {
  const keys = ['hike_logs_host', 'hike_logs_player'];
  const got = await chrome.storage.local.get(keys);
  const parts = [];
  for (const k of keys) {
    const rec = got[k];
    if (!rec) continue;
    parts.push(`=== ${k} @ ${rec.at} ===`);
    parts.push(...(rec.lines || []));
  }
  const txt = parts.length ? parts.join('\n') : '（还没有日志：先打开课程页播一会儿）';
  const btn = document.getElementById('copyLogs');
  try {
    await navigator.clipboard.writeText(txt);
    btn.textContent = '已复制 ✓';
  } catch (e) {
    btn.textContent = '复制失败，请重试';
  }
  setTimeout(() => { btn.textContent = '复制最近事件日志'; }, 1800);
});

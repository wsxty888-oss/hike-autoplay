/* 后台：转发跨 frame 消息（播放器 frame ↔ 宿主 frame 跨域，无法直接互访 DOM）
 *
 * v0.4 新增「心跳」：Chrome 对后台标签页会节流 setTimeout/setInterval（最狠到 1 分钟 1 次），
 * 挂机时前台的看门狗会变慢甚至停摆。这里用 alarms（最小 1 分钟）定期给已知标签页发 HIKE_TICK，
 * 让内容脚本在后台也能跑一次看门狗逻辑。
 */

const PLAYER_EVENTS = new Set([
  'HIKE_ENDED',
  'HIKE_PLAYER_INFO',
  'HIKE_VIDEO_ERROR',
  'HIKE_RELOAD_RESULT',
  'HIKE_UNEXPECTED_PAUSE',
  'HIKE_AUTO_CONFIRM',
]);

// 宿主 frame → 所有 frame
const HOST_EVENTS = new Set(['HIKE_TRY_PLAY', 'HIKE_HOST_STATE', 'HIKE_RELOAD']);

// 已知（见过消息的）标签页，用于发心跳；避免申请 "tabs" 权限
const knownTabs = new Set();

function ensureAlarm() {
  try {
    chrome.alarms.get('hike-tick', (a) => {
      if (!a) chrome.alarms.create('hike-tick', { periodInMinutes: 1 });
    });
  } catch (e) {}
}
ensureAlarm();

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener((a) => {
  if (!a || a.name !== 'hike-tick') return;
  const targets = new Set(knownTabs);
  // service worker 可能被回收，knownTabs 会丢；直接问一遍所有标签页更稳（不需要 tabs 权限也能拿 id）
  try {
    chrome.tabs.query({}, (tabs) => {
      for (const t of tabs || []) targets.add(t.id);
      for (const tabId of targets) {
        try {
          chrome.tabs.sendMessage(tabId, { type: 'HIKE_TICK', payload: { by: 'alarm' } }, () => void chrome.runtime.lastError);
        } catch (e) {}
      }
    });
  } catch (e) {
    for (const tabId of targets) {
      try {
        chrome.tabs.sendMessage(tabId, { type: 'HIKE_TICK', payload: { by: 'alarm' } }, () => void chrome.runtime.lastError);
      } catch (e2) {}
    }
  }
});

try {
  chrome.tabs.onRemoved.addListener((tabId) => knownTabs.delete(tabId));
} catch (e) {}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const tabId = sender.tab && sender.tab.id;
  if (tabId != null) knownTabs.add(tabId);

  if (tabId != null && (PLAYER_EVENTS.has(msg.type) || HOST_EVENTS.has(msg.type))) {
    chrome.tabs.sendMessage(tabId, { ...msg, fromFrame: sender.frameId }, () => void chrome.runtime.lastError);
    sendResponse && sendResponse({ ok: true });
    return true;
  }
});

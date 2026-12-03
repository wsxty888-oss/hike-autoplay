/* 智慧树 · 课程自动连播 v0.4
 *
 * 页面结构（实测 2026-11-08）：
 *   主页面  hike-teaching-center.polymas.com/.../stu/study/resource-detail   ← 章节/资源目录在这里（Element Plus el-tree）
 *   播放器  polymas.com/resource/online/preview/?fileId=...&courseId=...    ← iframe，<video class="media-preview__video">
 * 两个不同子域 = 跨域 iframe，只能通过 background 转发消息协作。
 *
 * v0.4 针对「挂机一会儿就断、回来看到视频是暂停的」：
 *   1) 事件日志：每一次 ended / 点击 / 催播 / 被拒 / 暂停 都带时间戳记下来，可复制回传；
 *   2) 切节自愈：点击后持续催播最多 60s；若 fileId 一直没变，7s 后换目标重点一次；
 *   3) 挂机看门狗：不由用户操作触发的暂停 → 1.2s 后自动续播（用户刚点过界面则不动）；
 *   4) 弹窗自动确认：出现「继续学习 / 是否继续 / 还在看吗」这类 Element Plus 对话框时自动点掉；
 *   5) 后台心跳：alarms 每分钟叫醒一次，绕开后台标签页定时器节流。
 */
(() => {
  'use strict';

  const IS_TOP = (() => { try { return window.top === window; } catch (e) { return false; } })();
  const ROLE = IS_TOP ? 'host' : 'player';
  const TAG = '[hike-autoplay]';

  const DEFAULTS = { enabled: true, delay: 3, muteGuard: true, showHud: true, speed: 1, netHook: false, guard: true };

  const S = {
    cfg: { ...DEFAULTS },
    playerInfo: null,       // 播放器 frame 上报的最新状态
    reloadInfo: null,
    lastEndedKey: '',
    pendingTimer: null,
    tickTimer: null,
    waitTimer: null,
    switchedAt: 0,
    lastAction: '',
    net: [],                // 网络请求日志（用于逆向平台接口）
    hooked: false,
    boot: Date.now(),
    logs: [],               // 事件日志（环形，最多 200 条）
    lastGesture: 0,         // 最近一次真实用户操作时间（两帧各自记录）
    wantPlayUntil: 0,       // 在这个时刻之前，看门狗有权限主动续播
    switchPlan: null,       // 切节自愈计划
    lastConfirmAt: 0,
    autoConfirmed: 0,
    sawPlaying: false,      // 当前这一节确实播过（用来判断「停住了」值得催播）
    lastNudgeAt: 0,
    stallSince: 0,          // 从什么时候开始「一直处于暂停」
    lastForceAt: 0,         // 上一次强制续播尝试
    resumeAttempts: [],     // 强制续播的时间点（防死循环）
    autoMuted: false,       // 是否是我们为了救画面而静的音
    persistT: 0,
    wakeLock: null,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const log = (...a) => { try { console.log(TAG, ROLE, ...a); } catch (e) {} };
  const now = () => Date.now();
  const secs = (ms) => Math.round(ms / 1000) + 's';
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const textOf = (el) => ((el && el.innerText) || '').replace(/\s+/g, ' ').trim();
  const clsOf = (el) => (el && typeof el.className === 'string' ? el.className : '') || '';
  function pathOf(el, depth = 6) {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && parts.length < depth) {
      let s = n.tagName.toLowerCase();
      if (n.id) s += '#' + n.id;
      const cls = clsOf(n).trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.');
      if (cls) s += '.' + cls;
      parts.unshift(s);
      n = n.parentElement;
    }
    return parts.join(' > ');
  }

  /* ---------------- 事件日志 ---------------- */
  function persistLogs() {
    if (S.persistT) return;
    S.persistT = setTimeout(() => {
      S.persistT = 0;
      try {
        chrome.storage.local.set({ ['hike_logs_' + ROLE]: { at: new Date().toISOString(), lines: logsTail(120) } });
      } catch (e) {}
    }, 2500);
  }
  function pushLog(ev, detail) {
    const rec = { t: new Date().toTimeString().slice(0, 8), ago: Math.round((now() - S.boot) / 1000), ev, d: String(detail == null ? '' : detail).slice(0, 160) };
    S.logs.push(rec);
    if (S.logs.length > 200) S.logs.shift();
    log(ev, rec.d);
    persistLogs();
  }
  const logsTail = (n) => S.logs.slice(-n).map((r) => `${r.t} +${r.ago}s ${r.ev} ${r.d}`.trim());

  /* ---------------- 真实用户操作追踪（区分「用户暂停」与「被暂停」） ---------------- */
  function initGesture() {
    const mark = (e) => {
      // 只认键盘/指针；程序化点击（isTrusted=false）不算用户操作
      if (e && e.isTrusted === false) return;
      S.lastGesture = now();
      keepAwake();          // 有真实操作时申请屏幕常亮（浏览器要求有用户激活）
    };
    for (const ev of ['pointerdown', 'mousedown', 'keydown', 'touchstart', 'wheel']) {
      document.addEventListener(ev, mark, { capture: true, passive: true });
    }
  }

  /* ---------------- 屏幕常亮：挂机时别让系统休眠把播放掐了 ---------------- */
  async function keepAwake() {
    if (ROLE !== 'host') return;                      // 只宿主帧申请，避免多份锁
    try {
      if (!navigator.wakeLock || document.visibilityState !== 'visible') return;
      if (S.wakeLock) return;
      S.wakeLock = await navigator.wakeLock.request('screen');
      pushLog('wakelock', '已开启屏幕常亮');
      if (S.wakeLock && S.wakeLock.addEventListener) {
        S.wakeLock.addEventListener('release', () => {
          S.wakeLock = null;
          pushLog('wakelock', '已释放');
        });
      }
    } catch (e) {
      pushLog('wakelock-fail', (e && e.message) || String(e));
    }
  }

  /* ---------------- 页面生命周期日志：定位「切后台/睡眠时发生了什么」 ---------------- */
  function initLifecycle() {
    document.addEventListener('visibilitychange', () => {
      pushLog('visibility', document.visibilityState);
      if (document.visibilityState === 'visible') {
        keepAwake();
        // 回到前台后如果停着就马上救一次
        if (ROLE === 'player' && S.cfg.guard) setTimeout(() => resumeByForce('visible-back'), 600);
      }
    }, true);
    for (const ev of ['freeze', 'resume', 'pagehide', 'pageshow', 'online', 'offline']) {
      window.addEventListener(ev, () => pushLog('life-' + ev, document.visibilityState), true);
    }
  }

  /* ---------------- 网络日志：为逆向「取下一节」接口留证据 ---------------- */
  function hookNetwork() {
    if (S.hooked) return;
    S.hooked = true;
    const SKIP = /\.(js|css|png|jpe?g|gif|svg|webp|woff2?|ttf|mp4|m4s|ts|ico|map)(\?|$)/i;
    const push = (e) => {
      if (!e.url || SKIP.test(e.url)) return;
      S.net.push(e);
      if (S.net.length > 300) S.net.shift();
    };
    const clip = (v, n) => { try { return String(v == null ? '' : v).slice(0, n); } catch (e) { return ''; } };

    const nativeFetch = window.fetch;
    if (nativeFetch) {
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = (init && init.method) || (input && input.method) || 'GET';
        const body = clip(init && init.body, 800);
        const rec = { t: Date.now(), kind: 'fetch', method, url: clip(url, 500), body };
        const p = nativeFetch.apply(this, arguments);
        p.then((res) => {
          rec.status = res.status;
          const ct = res.headers.get('content-type') || '';
          if (/json|text/i.test(ct)) res.clone().text().then((t) => { rec.resp = clip(t, 1500); push(rec); }).catch(() => push(rec));
          else push(rec);
        }).catch(() => push(rec));
        return p;
      };
    }
    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const open = XHR.prototype.open, send = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        this.__hike = { t: Date.now(), kind: 'xhr', method, url: clip(url, 500) };
        return open.apply(this, arguments);
      };
      XHR.prototype.send = function (body) {
        const rec = this.__hike;
        if (rec) {
          rec.body = clip(typeof body === 'string' ? body : '', 800);
          this.addEventListener('load', () => {
            rec.status = this.status;
            try {
              const rt = this.responseType;
              if (!rt || rt === 'text') rec.resp = clip(this.responseText, 1500);
            } catch (e) {}
            push(rec);
          });
          this.addEventListener('error', () => push(rec));
        }
        return send.apply(this, arguments);
      };
    }
  }

  /* ---------------- 配置 ---------------- */
  function loadCfg() {
    try {
      chrome.storage.sync.get(DEFAULTS, (v) => {
        S.cfg = { ...DEFAULTS, ...(v || {}) };
        renderHud();
        applySpeed();
        if (S.cfg.netHook) hookNetwork();
      });
      chrome.storage.onChanged.addListener((ch, area) => {
        if (area !== 'sync') return;
        for (const k of Object.keys(ch)) S.cfg[k] = ch[k].newValue;
        renderHud();
        applySpeed();
        paintPanelLog();
      });
    } catch (e) {}
  }
  function saveCfg(patch) {
    Object.assign(S.cfg, patch);
    try { chrome.storage.sync.set(patch); } catch (e) {}
    renderHud();
  }

  /* ---------------- 播放器（player frame） ---------------- */
  function scoreVideo(v) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    if (area < 40000) return -1;
    if (v.loop && v.muted && area < 500000) return -1;
    let score = area;
    if (Number.isFinite(v.duration) && v.duration > 5) score *= 1.6;
    if (!v.paused) score *= 1.4;
    return score;
  }
  function pickPlayer() {
    let best = null, bestScore = -1;
    for (const v of document.querySelectorAll('video')) {
      if (!isVisible(v)) continue;
      const s = scoreVideo(v);
      if (s > bestScore) { bestScore = s; best = v; }
    }
    return best;
  }
  const videoKey = (v) => (v.currentSrc || v.src || '') + '|' + Math.round(v.duration || 0);

  function fileIdOf() {
    try {
      const q = new URLSearchParams(location.search);
      return q.get('fileId') || q.get('fileid') || q.get('id') || '';
    } catch (e) { return ''; }
  }

  function sendToHost(type, payload) {
    try { chrome.runtime.sendMessage({ type, payload, frame: ROLE }); } catch (e) {}
  }

  function reportPlayer(extra) {
    if (ROLE !== 'player') return;
    const v = pickPlayer();
    sendToHost('HIKE_PLAYER_INFO', {
      fileId: fileIdOf(),
      href: location.href.slice(0, 300),
      title: document.title,
      hasVideo: !!v,
      src: v ? (v.currentSrc || v.src || '').slice(0, 200) : '',
      duration: v ? Math.round(v.duration || 0) : 0,
      currentTime: v ? Math.round(v.currentTime || 0) : 0,
      paused: v ? v.paused : null,
      readyState: v ? v.readyState : -1,
      muted: v ? v.muted : null,
      errorCode: v && v.error ? v.error.code : null,
      errorMessage: v && v.error ? String(v.error.message || '') : '',
      stateText: (document.querySelector('.media-preview__state') || {}).innerText || '',
      idle: Math.round((now() - S.lastGesture) / 1000),
      logsTail: logsTail(6),
      ...extra,
    });
  }

  function playerEnded(v) {
    const key = videoKey(v);
    if (key === S.lastEndedKey) return;
    S.lastEndedKey = key;
    pushLog('ended', key.slice(-60));
    reportPlayer({ ended: true });
    sendToHost('HIKE_ENDED', { fileId: fileIdOf(), src: (v.currentSrc || v.src || '').slice(0, 200), duration: Math.round(v.duration || 0) });
  }

  /** 真正开播；被自动播放策略拦了就静音重试，成功后再把声音放回来 */
  function startPlay(v, reason) {
    if (!v || !v.isConnected) return false;
    if (!v.paused) return true;
    S.wantPlayUntil = now() + 25000;
    pushLog('play', `${reason} rs=${v.readyState} t=${Math.round(v.currentTime || 0)}`);
    let p;
    try { p = v.play(); } catch (e) { pushLog('play-throw', e && e.message); return false; }
    if (p && p.catch) {
      p.catch((err) => {
        pushLog('play-rejected', (err && err.name) || String(err));
        if (!S.cfg.muteGuard) return;
        try {
          v.muted = true;
          const p2 = v.play();
          if (p2 && p2.then) {
            p2.then(() => {
              pushLog('play-muted-ok', reason);
              // 静音只是过自动播放的门槛，播起来后把声音放回来
              setTimeout(() => { try { if (v.isConnected && !v.paused) { v.muted = false; pushLog('unmute', 'ok'); } } catch (e) {} }, 1500);
            }).catch((e2) => pushLog('play-muted-fail', (e2 && e2.name) || ''));
          }
        } catch (e2) { pushLog('play-muted-throw', e2 && e2.message); }
      });
    }
    return true;
  }

  /** 切节时 <video> 常被销毁重建，这里等新元素出现再播（最多 25s） */
  function tryPlayInFrame(reason) {
    const tag = reason || 'host';
    const v = pickPlayer();
    if (v) {
      if (!v.paused) { S.wantPlayUntil = now() + 5000; return; }
      if (v.readyState >= 2) {
        startPlay(v, tag);
        // 催了还不播 → 升级为强制续播（点平台按钮 / 重载）
        setTimeout(() => {
          const nv = pickPlayer();
          if (nv && nv.paused && !nv.ended && S.cfg.guard) resumeByForce(tag + '-escalate');
        }, 1800);
        return;
      }
    }
    clearInterval(S.waitTimer);
    const t0 = now();
    pushLog('play-wait', `${tag} 视频未就绪，等待…`);
    S.waitTimer = setInterval(() => {
      const nv = pickPlayer();
      if (nv && !nv.paused) { clearInterval(S.waitTimer); return; }
      if (nv && nv.readyState >= 2) { clearInterval(S.waitTimer); startPlay(nv, tag + '-wait'); return; }
      if (now() - t0 > 25000) { clearInterval(S.waitTimer); pushLog('play-wait-timeout', tag); }
    }, 700);
  }

  /** 在播放器帧里点一个可见的播放按钮（平台状态机通常只认自己的按钮） */
  function clickPlayBtn() {
    const sels = [
      '.media-preview__center-play',
      '.media-preview__control--play',
      '[class*="center-play"]',
      '[class*="controls"] [class*="play"]',
      'button[aria-label="播放"]',
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        if (/is-disabled|disabled/.test(clsOf(el)) || el.disabled) continue;
        clickEl(el);
        return sel;
      }
    }
    return '';
  }

  /**
   * 强制续播阶梯（v0.5 核心）：
   * ① 点播放器自己的播放按钮 → ② video.play() → ③ 有错/没元数据就 load() 再播
   * 不依赖诊断结论，任何"停住了"都能尝试救回来。
   */
  let forcing = false;
  async function resumeByForce(reason) {
    if (forcing) return false;
    if (!S.cfg.guard) return false;
    const v0 = pickPlayer();
    if (!v0 || !v0.isConnected) return false;
    if (!v0.paused || v0.ended) { S.stallSince = 0; return true; }
    if (Number.isFinite(v0.duration) && v0.duration - v0.currentTime < 3) return false; // 片尾交给切节
    if (now() - S.lastForceAt < 3000) return false;
    S.resumeAttempts = S.resumeAttempts.filter((t) => now() - t < 60000);
    if (S.resumeAttempts.length >= 20) {
      pushLog('resume-loop', '1 分钟内已尝试 20 次，先停 60s');
      S.lastForceAt = now() + 57000;
      return false;
    }
    forcing = true;
    S.lastForceAt = now();
    S.resumeAttempts.push(now());
    S.wantPlayUntil = now() + 25000;
    const t = Math.round(v0.currentTime || 0);
    const err = v0.error ? v0.error.code : 0;
    pushLog('resume', `${reason} t=${t} rs=${v0.readyState} err=${err}`);
    try {
      // ① 平台的播放按钮
      const hit = clickPlayBtn();
      if (hit) {
        pushLog('resume-click', hit);
        await sleep(900);
        const v1 = pickPlayer();
        if (v1 && !v1.paused) { pushLog('resume-ok', 'click'); return true; }
      }
      // ② 直接 play()
      const v2 = pickPlayer() || v0;
      if (v2 && v2.isConnected) startPlay(v2, 'force');
      await sleep(900);
      const v3 = pickPlayer() || v2;
      if (v3 && !v3.paused) { pushLog('resume-ok', 'play'); return true; }
      // ③ 有错误 / 元数据没了 → 重新 load 一遍；音频管线挂了就先静音播（挂机时听不听无所谓）
      if (v3 && v3.isConnected && (v3.error || v3.readyState < 2)) {
        const msg = v3.error ? String(v3.error.message || '') : '';
        if (/audio|pipeline|decoder|renderer/i.test(msg) && !v3.muted) {
          v3.muted = true;
          S.autoMuted = true;
          pushLog('audio-fallback', '音频管线异常，改静音播放：' + msg.slice(0, 70));
        }
        pushLog('resume-reload', `err=${v3.error ? v3.error.code : 0} rs=${v3.readyState} muted=${v3.muted}`);
        try { v3.load(); } catch (e) {}
        await sleep(1300);
        const v4 = pickPlayer() || v3;
        if (v4 && v4.isConnected) startPlay(v4, 'force-load');
        await sleep(800);
        const v5 = pickPlayer() || v4;
        if (v5 && !v5.paused) {
          pushLog('resume-ok', 'reload');
          tryUnmuteLater();
          return true;
        }
      }
      pushLog('resume-fail', `t=${t} rs=${(pickPlayer() || {}).readyState}`);
      return false;
    } catch (e) {
      pushLog('resume-throw', e && e.message);
      return false;
    } finally {
      forcing = false;
    }
  }

  /** 静音救回来后，隔几秒试一次把声音放回来；一放声音又停就继续静音 */
  function tryUnmuteLater() {
    if (!S.autoMuted) return;
    setTimeout(() => {
      const v = pickPlayer();
      if (!v || !v.isConnected || v.paused) { S.autoMuted = false; return; }
      try { v.muted = false; } catch (e) {}
      pushLog('unmute', '尝试恢复声音');
      setTimeout(() => {
        const v2 = pickPlayer();
        if (v2 && v2.isConnected && v2.paused && !v2.ended) {
          try { v2.muted = true; } catch (e) {}
          pushLog('stay-muted', '放声音又停，继续静音');
        } else {
          S.autoMuted = false;
          pushLog('unmute', 'ok');
        }
      }, 2000);
    }, 4000);
  }

  /** 排障：把当前视频重新 load 一遍并抓原始错误码 */
  function reloadVideoInFrame() {
    const vs = [...document.querySelectorAll('video')].filter((v) => v.isConnected);
    if (!vs.length) return;
    for (const v of vs) {
      const src = (v.currentSrc || v.src || '').slice(0, 200);
      const before = { src, duration: Math.round(v.duration || 0), cur: Math.round(v.currentTime || 0), err: v.error ? v.error.code : null };
      const t0 = now();
      const done = () => {
        const payload = {
          ...before,
          readyState: v.readyState,
          errorCode: v.error ? v.error.code : null,
          errorMessage: v.error ? String(v.error.message || '') : '',
          ms: now() - t0,
          stateText: (document.querySelector('.media-preview__state') || {}).innerText || '',
        };
        pushLog('reload', `rs=${payload.readyState} err=${payload.errorCode || 0}`);
        sendToHost('HIKE_RELOAD_RESULT', payload);
      };
      v.addEventListener('loadedmetadata', done, { once: true });
      v.addEventListener('error', done, { once: true });
      try { v.load(); } catch (e) {}
      setTimeout(done, 6000);
    }
  }

  /* ---------------- 倍速 ---------------- */
  const SPEED_MIN = 0.25, SPEED_MAX = 16;
  function applySpeed() {
    if (ROLE !== 'player') return;
    const target = Math.min(SPEED_MAX, Math.max(SPEED_MIN, Number(S.cfg.speed) || 1));
    for (const v of document.querySelectorAll('video')) {
      if (!v.isConnected || !v.duration) continue;
      if (Math.abs((v.playbackRate || 1) - target) > 0.01) {
        try {
          v.defaultPlaybackRate = target;
          v.playbackRate = target;
        } catch (e) { log('set speed failed', e && e.message); }
      }
    }
  }

  /* ---------------- 弹窗自动确认（防挂机提示） ---------------- */
  const CONFIRM_TEXT = /继续学习|继续观看|继续播放|是否继续|还在学习|还在看|是否还在|我还在|确定继续|知道了|继续吧/;
  const DLG_SEL = '.el-message-box, .el-dialog, .ant-modal, [role="dialog"], [class*="dialog"][class*="wrapper"], [class*="modal"][class*="wrap"]';
  function autoConfirm() {
    if (!S.cfg.guard) return;
    if (now() - S.lastConfirmAt < 8000) return;
    let box = null;
    for (const el of document.querySelectorAll(DLG_SEL)) {
      if (!isVisible(el)) continue;
      if (!CONFIRM_TEXT.test(textOf(el))) continue;
      if (el.closest && el.closest('.el-tree, .drawer-main')) continue; // 目录里的「继续学习」入口不是弹窗
      box = el;
      break;
    }
    if (!box) return;
    const btns = [...box.querySelectorAll('button, .el-button, [class*="btn"]')]
      .filter(isVisible)
      .filter((b) => /继续|确定|知道|我还在|好的|OK/i.test(textOf(b)));
    S.lastConfirmAt = now();
    if (btns.length) {
      const t = textOf(btns[0]).slice(0, 12);
      clickEl(btns[0]);
      S.autoConfirmed++;
      pushLog('auto-confirm', '点击「' + t + '」');
      setStatus('已自动点掉提示弹窗：' + t, 'ok');
      sendToHost('HIKE_AUTO_CONFIRM', { text: t });
    } else {
      pushLog('auto-confirm', '找到提示弹窗但没有按钮');
    }
  }

  /* ---------------- 播放器帧初始化 ---------------- */
  function guardTick() {
    if (!S.cfg.guard) return;
    autoConfirm();
    const v = pickPlayer();
    if (!v || !v.isConnected) return;
    if (!v.paused || v.ended) { S.stallSince = 0; return; }
    if (Number.isFinite(v.duration) && v.duration - v.currentTime < 3) { S.stallSince = 0; return; }
    if (now() - S.lastGesture < 8000) { S.stallSince = 0; return; }   // 用户刚操作过 → 尊重他的暂停
    if (!S.stallSince) S.stallSince = now();
    const stalled = now() - S.stallSince;
    const want = now() <= S.wantPlayUntil;
    // 我们本来就想让它播 → 立刻救；否则「停够 15 秒且没人动」也当挂机救
    if (!want && stalled < 15000) return;
    if (now() - S.lastForceAt < 8000) return;
    resumeByForce(want ? 'guard-want' : 'guard-stall');
  }

  function initPlayerFrame() {
    document.addEventListener('ended', (e) => {
      const t = e.target;
      if (t && t.tagName === 'VIDEO') playerEnded(t);
    }, true);

    // 核心：区分「用户自己暂停」和「被暂停/被挂机」
    document.addEventListener('pause', (e) => {
      const v = e.target;
      if (!v || v.tagName !== 'VIDEO') return;
      if (v !== pickPlayer()) return;
      if (v.ended) return;
      const idle = now() - S.lastGesture;
      const nearEnd = Number.isFinite(v.duration) && v.duration - v.currentTime < 3;
      pushLog('pause', `idle=${secs(idle)} t=${Math.round(v.currentTime || 0)}/${Math.round(v.duration || 0)}`);
      if (nearEnd) return;
      if (!S.cfg.guard || idle < 5000) return;    // 5s 内点过界面 = 用户自己按的暂停
      sendToHost('HIKE_UNEXPECTED_PAUSE', { fileId: fileIdOf(), cur: Math.round(v.currentTime || 0), duration: Math.round(v.duration || 0), idle: Math.round(idle / 1000) });
      S.wantPlayUntil = now() + 20000;
      setTimeout(() => {
        if (!S.cfg.guard) return;
        if (v.isConnected && v.paused && !v.ended) resumeByForce('auto-resume');
      }, 1200);
    }, true);

    // 兜底：某些播放器不派发 ended
    setInterval(() => {
      const v = pickPlayer();
      if (!v || !Number.isFinite(v.duration) || v.duration < 5) return;
      if (v.duration - v.currentTime < 1.2 && v.paused) playerEnded(v);
    }, 1500);

    setInterval(() => reportPlayer(), 4000);
    setTimeout(() => reportPlayer(), 1200);
    setInterval(guardTick, 3000);

    setInterval(() => applySpeed(), 2000);
    for (const evt of ['loadedmetadata', 'play', 'playing', 'seeking', 'ratechange', 'canplay']) {
      document.addEventListener(evt, (e) => {
        if (!e.target || e.target.tagName !== 'VIDEO') return;
        if (evt === 'canplay' || evt === 'loadedmetadata') pushLog('media', `${evt} t=${Math.round(e.target.currentTime || 0)}`);
        setTimeout(() => applySpeed(), 30);
      }, true);
    }
    applySpeed();
  }

  /* ---------------- 宿主（host frame）：找「下一节」 ---------------- */
  const NEXT_TEXT = /^(下一(节|课|集|个|讲|章|小节)|下一条|next|next\s*(lesson|video|item))$/i;
  // 注意：不要再匹配 checked —— el-tree 的勾选框带 is-checked，会把 checkbox 误当成「当前项」
  const ACTIVE_CLS = /(^|[-_\s])(active|current|selected|playing|is-active|is-current|is-selected|is-playing|on)($|[-_\s])/i;

  function clickEl(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, view: window, clientX: r.x + Math.max(1, r.width / 2), clientY: r.y + Math.max(1, r.height / 2) };
    for (const type of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
      try { el.dispatchEvent(new Ctor(type, opts)); } catch (e) {}
    }
  }

  /** el-tree 节点要「点内容区」，绝不能点到右侧勾选框（只会勾选，不切视频） */
  function clickCatalogItem(el) {
    if (!el) return null;
    let target = el;
    const isTree = el.matches && el.matches('.el-tree-node');
    if (isTree) {
      const content = el.querySelector(':scope > .el-tree-node__content');
      if (content) target = content.querySelector('.custom-tree-node') || content;
    }
    if (target.closest && target.closest('.el-checkbox, .node-actions, .check')) {
      const c = el.querySelector('.el-tree-node__content');
      if (c) target = c;
    }
    if (!isVisible(target)) target = el;
    clickEl(target);
    return pathOf(target).slice(0, 120);
  }

  function looksDisabled(el) {
    let n = el;
    for (let i = 0; i < 3 && n; i++, n = n.parentElement) {
      const c = clsOf(n);
      if (/disabled|is-disabled/.test(c)) return true;
      if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') return true;
    }
    return false;
  }

  function findNextButton() {
    for (const el of document.querySelectorAll('button, a, div, span, i, li')) {
      const t = textOf(el);
      if (!t || t.length > 12 || !NEXT_TEXT.test(t)) continue;
      if (!isVisible(el) || looksDisabled(el)) continue;
      const kids = [...el.children].filter(isVisible);
      if (kids.length > 2 && kids.some((c) => textOf(c).length > t.length)) continue;
      return { el, why: 'text-button' };
    }
    return null;
  }

  // 旧版资源列表（静态分析得到）——留作兼容
  function findInStudyResource() {
    const root = document.querySelector('[class*="study_resource"], [class*="study-resource"], [class*="studyResource"]');
    if (!root) return null;
    const containers = [...root.querySelectorAll('[class*="list_contain"], [class*="list-contain"], [class*="tree_contain"], [class*="tree-contain"]')];
    let items = [];
    for (const c of containers) {
      const kids = [...c.children].filter((el) => {
        if (!isVisible(el)) return false;
        const t = textOf(el);
        const r = el.getBoundingClientRect();
        return t.length >= 1 && t.length <= 120 && r.height >= 16 && r.height <= 120 && r.width >= 80;
      });
      if (kids.length >= 2) { items = kids; break; }
    }
    if (items.length < 2) return null;
    let cur = items.findIndex((el) => ACTIVE_CLS.test(clsOf(el)));
    if (cur < 0 || cur >= items.length - 1) return null;
    return { el: items[cur + 1], why: 'study_resource-next', from: cur, total: items.length };
  }

  /** el-tree 专用：直接按 .is-current 找当前节点，取同级的下一个可见节点 */
  function findInElTree() {
    const tree = document.querySelector('.el-tree, [class*="el-tree"]');
    if (!tree) return null;
    let cur = tree.querySelector('.el-tree-node.is-current') || tree.querySelector('.el-tree-node__content.is-current');
    if (!cur) {
      const fid = S.playerInfo && S.playerInfo.fileId;
      if (fid) {
        for (const n of tree.querySelectorAll('.el-tree-node')) {
          if ((n.outerHTML || '').includes(fid) || (n.getAttribute('data-id') || '') === fid) { cur = n; break; }
        }
      }
    }
    if (!cur) return null;
    const node = cur.closest('.el-tree-node') || cur;
    const siblings = [...(node.parentElement ? node.parentElement.children : [])].filter((el) => el.classList && el.classList.contains('el-tree-node'));
    const idx = siblings.indexOf(node);
    for (let i = idx + 1; i < siblings.length; i++) {
      if (isVisible(siblings[i])) return { el: siblings[i], why: 'el-tree-next', from: idx, total: siblings.length, name: (textOf(siblings[i]) || '').slice(0, 40) };
    }
    // 同级没有了 → 往上找父节点的下一个兄弟（跨章节）
    let up = node.parentElement && node.parentElement.closest('.el-tree-node');
    while (up) {
      const sibs = [...up.parentElement.children].filter((el) => el.classList && el.classList.contains('el-tree-node'));
      const j = sibs.indexOf(up);
      for (let k = j + 1; k < sibs.length; k++) {
        if (isVisible(sibs[k])) return { el: sibs[k], why: 'el-tree-next-sibling-group', name: (textOf(sibs[k]) || '').slice(0, 40) };
      }
      up = up.parentElement && up.parentElement.closest('.el-tree-node');
    }
    return null;
  }

  function collectItems(root = document) {
    const all = [...root.querySelectorAll('li, [role="treeitem"], [role="option"], a, div, span')];
    const byParent = new Map();
    for (const el of all) {
      if (el.closest && el.closest('.el-checkbox')) continue;
      const p = el.parentElement;
      if (!p) continue;
      const sig = el.tagName + '|' + clsOf(el).trim().split(/\s+/).filter(Boolean).slice(0, 2).sort().join('.');
      if (!byParent.has(p)) byParent.set(p, new Map());
      const m = byParent.get(p);
      if (!m.has(sig)) m.set(sig, []);
      m.get(sig).push(el);
    }
    let best = null;
    for (const [parent, groups] of byParent) {
      for (const [, els] of groups) {
        if (els.length < 2) continue;
        const good = els.filter(isVisible).filter((el) => {
          const t = textOf(el);
          const r = el.getBoundingClientRect();
          return t.length >= 2 && t.length <= 100 && r.height >= 16 && r.height <= 100 && r.width >= 80;
        });
        if (good.length < 2) continue;
        const hasActive = good.some((el) => ACTIVE_CLS.test(clsOf(el)));
        const score = good.length * (hasActive ? 3 : 1);
        if (!best || score > best.score) best = { parent, els: good, score, hasActive };
      }
    }
    return best;
  }

  function findNextTarget() {
    return findNextButton() || findInElTree() || findInStudyResource() || (() => {
      const cat = collectItems();
      if (!cat) return null;
      const idx = cat.els.findIndex((el) => ACTIVE_CLS.test(clsOf(el)));
      if (idx < 0 || idx >= cat.els.length - 1) return null;
      return { el: cat.els[idx + 1], why: 'generic-catalog-next' };
    })();
  }

  function scheduleNext() {
    clearTimeout(S.pendingTimer);
    clearInterval(S.tickTimer);
    let left = Math.max(0, Number(S.cfg.delay) || 0);
    if (left === 0) { doNext(); return; }
    setStatus(`本节播放完毕，${left} 秒后播放下一节…`, 'warn');
    S.tickTimer = setInterval(() => {
      left -= 1;
      if (left > 0) setStatus(`本节播放完毕，${left} 秒后播放下一节…`, 'warn');
    }, 1000);
    S.pendingTimer = setTimeout(() => { clearInterval(S.tickTimer); doNext(); }, left * 1000);
  }

  function cancelPending(msg) {
    clearTimeout(S.pendingTimer);
    clearInterval(S.tickTimer);
    S.pendingTimer = null;
    if (msg) setStatus(msg, 'info');
  }

  function doNext() {
    const target = findNextTarget();
    if (!target) {
      pushLog('next-not-found', '没定位到下一节');
      setStatus('未找到「下一节」——请点「复制诊断报告」反馈', 'err');
      return;
    }
    const name = (textOf(target.el) || '').slice(0, 30);
    S.lastAction = `click:${target.why}:${pathOf(target.el)}`;
    S.switchedAt = now();
    S.sawPlaying = false;
    S.switchPlan = {
      at: now(),
      why: target.why,
      name,
      fileIdBefore: S.playerInfo ? S.playerInfo.fileId : '',
      retried: false,
      clicked: '',
    };
    pushLog('switch', `${target.why} → ${name}`);
    setStatus(`切换到下一节：${name.slice(0, 22)}`, 'ok');
    try { target.el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    S.switchPlan.clicked = clickCatalogItem(target.el) || '';
    setTimeout(() => tryPoke('host+1.2s'), 1200);
    setTimeout(() => tryPoke('host+3.5s'), 3500);
  }

  function tryPoke(by) {
    try { chrome.runtime.sendMessage({ type: 'HIKE_TRY_PLAY', payload: { by }, frame: ROLE }); } catch (e) {}
  }

  /** 宿主看门狗：切节后持续催播 / 失效就重点一次 / 成功就收工 */
  function hostTick() {
    autoConfirm();
    const plan = S.switchPlan;
    if (!plan) { guardNudge(); return; }
    const age = now() - plan.at;
    const p = S.playerInfo;
    // 同一个 fileId 还在播 = 其实没切过去（旧视频被续播了），不能算成功
    const sameFile = !!(p && p.fileId && plan.fileIdBefore && p.fileId === plan.fileIdBefore);
    const ok = !!(p && p.hasVideo && p.duration > 5 && !p.paused && (p.currentTime || 0) > 0.5 && (!sameFile || age > 15000));
    if (ok) {
      pushLog('switch-ok', `${secs(age)} ${plan.name}`);
      setStatus(`已开始播放：${plan.name.slice(0, 20)}`, 'ok');
      S.switchPlan = null;
      return;
    }
    if (age > 60000) {
      pushLog('switch-timeout', `${plan.name} 60s 未播起来`);
      setStatus('下一节没能播起来（已记日志，可复制报告反馈）', 'err');
      S.switchPlan = null;
      return;
    }
    if (age > 2000) tryPoke('host-tick' + Math.round(age / 1000));
    if (age > 7000 && !plan.retried) {
      plan.retried = true;
      pushLog('switch-retry', 'fileId 没变化，重新定位并再点一次');
      const t = findNextTarget();
      if (t) {
        plan.name = (textOf(t.el) || plan.name).slice(0, 30);
        plan.clicked = clickCatalogItem(t.el) || '';
        plan.at = now();
        plan.retried = true;
      }
    }
    return;
  }

  /** 常态守护：视频停住了、而且没人在操作 → 催播
   *  覆盖「播放器 iframe 被重载」「平台自己把视频暂停」这类事件驱动抓不到的情况。
   *  判定要件：这一节确实播过（sawPlaying）、播放器帧和本帧都 20s 没人点过东西、不在结尾附近。
   *  v0.5：不再因为有错误码就放弃（AUDIO_RENDERER_ERROR 之类的错也能靠重载救）。 */
  function guardNudge() {
    if (!S.cfg.guard) return;
    const q = S.playerInfo;
    if (!q || !q.hasVideo || !S.sawPlaying) return;
    if (!q.paused) return;
    if (!(q.duration > 5) || q.duration - (q.currentTime || 0) < 5) return;
    if ((q.idle || 0) < 20) return;
    if (now() - S.lastGesture < 20000) return;
    if (now() - (S.lastNudgeAt || 0) < 12000) return;
    S.lastNudgeAt = now();
    pushLog('host-nudge', `paused@${q.currentTime}s idle=${q.idle}s err=${q.errorCode || 0}`);
    setStatus('视频停住了，正在自动续播…', 'warn');
    tryPoke('host-nudge');
  }

  /* ---------------- HUD（仅宿主 frame） ---------------- */
  let hud = null;
  function ensureHud() {
    if (hud && hud.isConnected) return hud;
    if (!document.body) return null;
    hud = document.createElement('div');
    hud.id = 'hike-autoplay-hud';
    hud.innerHTML = `<div class="hud-row"><span class="hud-dot"></span><span class="hud-text">自动连播</span><span class="hud-speed">1×</span><span class="hud-loop">开</span></div>`;
    hud.querySelector('.hud-row').addEventListener('click', (e) => {
      if (e.shiftKey) { saveCfg({ enabled: !S.cfg.enabled }); setStatus(S.cfg.enabled ? '自动连播已开启' : '自动连播已关闭', 'info'); return; }
      togglePanel();
    });
    document.documentElement.appendChild(hud);
    return hud;
  }
  function setStatus(msg, kind = 'info') {
    if (ROLE !== 'host') return;
    const h = ensureHud();
    if (!h) return;
    const row = h.querySelector('.hud-row');
    row.className = 'hud-row show ' + kind;
    h.querySelector('.hud-text').textContent = msg;
    pushLog('hud', msg);
    clearTimeout(setStatus._t);
    setStatus._t = setTimeout(() => row.classList.remove('show'), 7000);
  }
  function renderHud() {
    if (ROLE !== 'host') return;
    if (!S.cfg.showHud) { if (hud) hud.style.display = 'none'; return; }
    const h = ensureHud();
    if (!h) return;
    h.style.display = '';
    h.querySelector('.hud-loop').textContent = S.cfg.enabled ? '开' : '关';
    const sp = h.querySelector('.hud-speed');
    if (sp) sp.textContent = (Number(S.cfg.speed) || 1) + '×';
    h.classList.toggle('off', !S.cfg.enabled);
  }

  /* ---------------- 诊断面板 ---------------- */
  let panel = null;
  function togglePanel() {
    if (panel && panel.isConnected) { panel.remove(); panel = null; return; }
    if (!document.body) return;
    panel = document.createElement('div');
    panel.id = 'hike-autoplay-panel';
    panel.innerHTML = `
      <div class="p-head"><b>自动连播 · 诊断</b><span class="p-close">×</span></div>
      <div class="p-body">
        <label class="p-row"><span>总开关</span><input type="checkbox" id="p-enabled"></label>
        <label class="p-row"><span>挂机守护（暂停自动续播）</span><input type="checkbox" id="p-guard"></label>
        <label class="p-row"><span>播完后等待(秒)</span><input type="number" id="p-delay" min="0" max="60" step="1"></label>
        <div class="p-row"><span>播放倍速</span><div class="p-chips" id="p-speed"></div></div>
        <label class="p-row"><span>显示状态条</span><input type="checkbox" id="p-hud"></label>
        <label class="p-row"><span>抓接口日志（排障用，需刷新）</span><input type="checkbox" id="p-net"></label>
        <div class="p-btns">
          <button id="p-test">测试：跳过本节</button>
          <button id="p-resume">立即续播</button>
          <button id="p-reload">重载当前视频</button>
          <button id="p-dump">复制诊断报告</button>
        </div>
        <div class="p-info" id="p-info"></div>
        <div class="p-log-title">事件日志（最近 12 条）</div>
        <div class="p-log" id="p-log"></div>
      </div>`;
    document.documentElement.appendChild(panel);
    panel.querySelector('.p-close').onclick = () => { panel.remove(); panel = null; };
    const en = panel.querySelector('#p-enabled'), gd = panel.querySelector('#p-guard');
    const dl = panel.querySelector('#p-delay'), hu = panel.querySelector('#p-hud');
    en.checked = !!S.cfg.enabled; gd.checked = !!S.cfg.guard; dl.value = S.cfg.delay; hu.checked = !!S.cfg.showHud;
    en.onchange = () => saveCfg({ enabled: en.checked });
    gd.onchange = () => { saveCfg({ guard: gd.checked }); setStatus(gd.checked ? '挂机守护已开启' : '挂机守护已关闭', 'info'); };
    dl.onchange = () => saveCfg({ delay: Number(dl.value) || 0 });
    hu.onchange = () => saveCfg({ showHud: hu.checked });
    const nt = panel.querySelector('#p-net');
    nt.checked = !!S.cfg.netHook;
    nt.onchange = () => { saveCfg({ netHook: nt.checked }); setStatus('刷新页面后生效', 'info'); };
    panel.querySelector('#p-test').onclick = () => doNext();
    panel.querySelector('#p-resume').onclick = () => {
      setStatus('正在强制续播…', 'info');
      S.wantPlayUntil = now() + 30000;
      S.lastForceAt = 0;
      try { chrome.runtime.sendMessage({ type: 'HIKE_TRY_PLAY', payload: { why: 'manual-resume' }, frame: ROLE }); } catch (e) {}
    };
    panel.querySelector('#p-reload').onclick = () => {
      setStatus('正在重载视频…', 'info');
      try { chrome.runtime.sendMessage({ type: 'HIKE_RELOAD', payload: {}, frame: ROLE }); } catch (e) {}
      setTimeout(() => { if (!S.reloadInfo) setStatus('没收到播放器回复：可能视频不在页面里', 'warn'); }, 7000);
    };
    const chips = panel.querySelector('#p-speed');
    const SPEEDS = [0.75, 1, 1.25, 1.5, 2, 3, 4, 6];
    const paintChips = () => {
      chips.innerHTML = '';
      const cur = Number(S.cfg.speed) || 1;
      for (const s of SPEEDS) {
        const b = document.createElement('button');
        b.textContent = s + '×';
        b.className = 'chip' + (Math.abs(s - cur) < 0.001 ? ' on' : '');
        b.onclick = () => { saveCfg({ speed: s }); paintChips(); updatePanelInfo(); };
        chips.appendChild(b);
      }
    };
    paintChips();
    panel.querySelector('#p-dump').onclick = async () => {
      const txt = JSON.stringify(buildReport(), null, 2);
      try {
        await navigator.clipboard.writeText(txt);
        setStatus('诊断报告已复制到剪贴板', 'ok');
      } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = txt; ta.style.cssText = 'width:100%;height:220px;margin-top:8px';
        panel.querySelector('.p-body').appendChild(ta); ta.select();
        setStatus('请手动复制下方文本', 'warn');
      }
    };
    updatePanelInfo();
    paintPanelLog();
  }
  function paintPanelLog() {
    if (!panel || !panel.isConnected) return;
    const box = panel.querySelector('#p-log');
    if (!box) return;
    const lines = logsTail(12).reverse();
    box.textContent = lines.length ? lines.join('\n') : '（暂无）';
  }
  function updatePanelInfo() {
    if (!panel || !panel.isConnected) return;
    const p = S.playerInfo;
    const nxt = findNextTarget();
    panel.querySelector('#p-info').textContent =
      `v0.5.0　播放器帧：${p ? (p.hasVideo ? `${p.duration}s ${p.paused ? '暂停' : '播放中'} @${p.currentTime}s fileId=${p.fileId || '?'}` : '无 video') : '未上报'}\n` +
      `倍速：${Number(S.cfg.speed) || 1}×　守护：${S.cfg.guard ? '开' : '关'}\n` +
      `错误：${p && p.errorCode ? p.errorCode + ' ' + p.errorMessage : (p && p.stateText ? p.stateText : '无')}\n` +
      `下一节：${nxt ? nxt.why + ' ' + ((nxt.name || textOf(nxt.el)) || '').slice(0, 18) : '未定位'}\n` +
      `自动确认弹窗：${S.autoConfirmed} 次`;
    paintPanelLog();
  }
  setInterval(() => { if (panel && panel.isConnected) updatePanelInfo(); }, 2000);

  /* ---------------- 报告 ---------------- */
  function describe(el) {
    const r = el.getBoundingClientRect();
    return { tag: el.tagName.toLowerCase(), cls: clsOf(el), id: el.id || '', text: textOf(el).slice(0, 100), path: pathOf(el), box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
  }
  function buildReport() {
    const iframes = [...document.querySelectorAll('iframe')].map((f) => ({ src: (f.src || '').slice(0, 400), cls: clsOf(f), box: (() => { const r = f.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })() }));
    const nextLike = [...document.querySelectorAll('button,a,div,span,i,li')].filter((el) => /下一|next/i.test(textOf(el)) && textOf(el).length <= 24).slice(0, 40).map(describe);
    return {
      role: ROLE,
      version: '0.5.0',
      url: location.href,
      title: document.title,
      viewport: [innerWidth, innerHeight],
      cfg: S.cfg,
      playerInfo: S.playerInfo,
      reloadInfo: S.reloadInfo || null,
      switchPlan: S.switchPlan,
      autoConfirmed: S.autoConfirmed,
      sawPlaying: S.sawPlaying,
      lastGestureSecAgo: Math.round((now() - S.lastGesture) / 1000),
      logs: S.logs.slice(-80),
      playerLogs: (S.playerInfo && S.playerInfo.logsTail) || [],
      iframes,
      nextTarget: (() => { const t = findNextTarget(); return t ? { why: t.why, ...describe(t.el) } : null; })(),
      nextLike,
      net: S.net.slice(-120),
      bodyText: (document.body ? document.body.innerText : '').slice(0, 1500),
    };
  }

  /* ---------------- 消息 ---------------- */
  function initMessaging() {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !msg.type) return;
      if (msg.type === 'HIKE_TICK') {
        if (ROLE === 'host') hostTick(); else guardTick();
        sendResponse && sendResponse({ ok: true });
        return;
      }
      if (ROLE === 'host') {
        if (msg.type === 'HIKE_PLAYER_INFO') {
          const prev = S.playerInfo;
          S.playerInfo = msg.payload;
          const cur = msg.payload || {};
          if (prev && cur.fileId && prev.fileId && prev.fileId !== cur.fileId) S.sawPlaying = false;
          if (cur.hasVideo && !cur.paused && (cur.currentTime || 0) > 0.5) S.sawPlaying = true;
          paintPanelLog();
        }
        else if (msg.type === 'HIKE_RELOAD_RESULT') {
          S.reloadInfo = msg.payload;
          const r = msg.payload;
          const msgTxt = r.errorCode
            ? `重载失败：error.code=${r.errorCode}${r.errorMessage ? ' ' + r.errorMessage.slice(0, 40) : ''}`
            : `重载成功：readyState=${r.readyState}，时长 ${r.duration}s，${r.ms}ms`;
          setStatus(msgTxt, r.errorCode ? 'warn' : 'ok');
        }
        else if (msg.type === 'HIKE_UNEXPECTED_PAUSE') {
          pushLog('player-paused', `@${msg.payload && msg.payload.cur}s idle=${msg.payload && msg.payload.idle}s`);
          setStatus('检测到视频被暂停，正在自动续播…', 'warn');
        }
        else if (msg.type === 'HIKE_AUTO_CONFIRM') {
          pushLog('player-confirm', (msg.payload && msg.payload.text) || '');
        }
        else if (msg.type === 'HIKE_ENDED') {
          if (!S.cfg.enabled) { pushLog('ended-ignored', '总开关关闭'); return; }
          pushLog('ended-recvd', `fileId=${(msg.payload && msg.payload.fileId) || '?'}`);
          scheduleNext();
        }
      }
      if (ROLE === 'player') {
        if (msg.type === 'HIKE_TRY_PLAY') tryPlayInFrame((msg.payload && msg.payload.by) || 'host');
        else if (msg.type === 'HIKE_RELOAD') reloadVideoInFrame();
      }
      sendResponse && sendResponse({ ok: true });
    });
  }

  /* ---------------- 启动 ---------------- */
  initGesture();
  initLifecycle();
  loadCfg();
  initMessaging();
  if (ROLE === 'player') {
    initPlayerFrame();
    pushLog('boot', 'player frame');
  } else {
    const boot = () => { renderHud(); if (S.cfg.showHud) setTimeout(() => ensureHud(), 800); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
    setInterval(hostTick, 2000);
    pushLog('boot', 'host frame');
    window.__hikeAutoplay = {
      dump: buildReport,
      next: () => doNext(),
      logs: () => logsTail(200),
      clearLogs: () => { S.logs.length = 0; pushLog('clear'); paintPanelLog(); },
      state: () => ({ cfg: S.cfg, playerInfo: S.playerInfo, switchPlan: S.switchPlan, net: S.net.length }),
      find: () => ({ button: findNextButton(), elTree: findInElTree(), studyResource: findInStudyResource(), generic: collectItems(), target: findNextTarget() }),
      net: () => S.net.slice(),
    };
  }
})();

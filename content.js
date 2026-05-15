// MyLoop — YouTube practice loops
// Injects an in-page panel and progress-bar handles to loop a section
// of the current video at an adjustable playback speed.

(() => {
  "use strict";

  const api = (typeof browser !== "undefined") ? browser : (typeof chrome !== "undefined" ? chrome : null);

  const STATE = {
    video: null,
    progressBar: null,
    panel: null,
    overlay: null,
    region: null,
    handleStart: null,
    handleEnd: null,
    startTime: null, // seconds, null = unset
    endTime: null,
    looping: false,
    speed: 1.0,
    rafId: null,
    resizeObserver: null,
    listeners: [], // { target, type, fn }
    mountedForVideoSrc: null,
    enabled: false,   // popup-controlled visibility
    mounting: false,  // guard against concurrent mount() calls
  };

  // ---------- utilities ----------

  function fmtTime(t) {
    if (!Number.isFinite(t)) return "--:--";
    const sign = t < 0 ? "-" : "";
    t = Math.abs(t);
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${sign}${m}:${s.toFixed(1).padStart(4, "0")}`;
  }

  // Accepts "m:ss(.s)", "h:mm:ss(.s)", or plain seconds like "85.5".
  function parseTime(str) {
    if (str == null) return null;
    const s = String(str).trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
    if (!m) return null;
    const h = m[1] ? parseInt(m[1], 10) : 0;
    const mm = parseInt(m[2], 10);
    const ss = parseFloat(m[3]);
    if (ss >= 60 || mm >= 60) return null;
    return h * 3600 + mm * 60 + ss;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function addListener(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    STATE.listeners.push({ target, type, fn, opts });
  }

  function clearListeners() {
    for (const { target, type, fn, opts } of STATE.listeners) {
      try { target.removeEventListener(type, fn, opts); } catch (_) {}
    }
    STATE.listeners = [];
  }

  function waitFor(predicate, { timeout = 15000, interval = 150 } = {}) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        let v;
        try { v = predicate(); } catch (_) { v = null; }
        if (v) return resolve(v);
        if (Date.now() - t0 > timeout) return reject(new Error("waitFor timeout"));
        setTimeout(tick, interval);
      };
      tick();
    });
  }

  // ---------- panel ----------

  function buildPanel() {
    const panel = document.createElement("div");
    panel.className = "myloop-panel";
    panel.innerHTML = `
      <span class="myloop-panel__brand">MyLoop</span>

      <div class="myloop-group">
        <span class="myloop-label">Start</span>
        <input class="myloop-time myloop-time--input" data-myloop="startTime"
               type="text" inputmode="text" spellcheck="false" autocomplete="off"
               placeholder="--:--" title="m:ss(.s) or seconds — Enter to apply" />
        <button class="myloop-btn" data-myloop="setStart" title="Set start to current time">Set</button>
      </div>

      <div class="myloop-group">
        <span class="myloop-label">End</span>
        <input class="myloop-time myloop-time--input" data-myloop="endTime"
               type="text" inputmode="text" spellcheck="false" autocomplete="off"
               placeholder="--:--" title="m:ss(.s) or seconds — Enter to apply" />
        <button class="myloop-btn" data-myloop="setEnd" title="Set end to current time">Set</button>
      </div>

      <div class="myloop-divider"></div>

      <button class="myloop-btn myloop-btn--primary" data-myloop="toggleLoop">Loop: off</button>
      <button class="myloop-btn" data-myloop="reset" title="Clear loop region">Reset</button>

      <div class="myloop-divider"></div>

      <div class="myloop-group">
        <span class="myloop-label">Speed</span>
        <input class="myloop-slider" type="range" min="0.25" max="2" step="0.05" value="1" data-myloop="speed" />
        <span class="myloop-speed-readout" data-myloop="speedReadout">1.00x</span>
      </div>
    `;

    const q = (sel) => panel.querySelector(`[data-myloop="${sel}"]`);

    addListener(q("setStart"), "click", () => {
      if (!STATE.video) return;
      setStart(STATE.video.currentTime);
    });
    addListener(q("setEnd"), "click", () => {
      if (!STATE.video) return;
      setEnd(STATE.video.currentTime);
    });
    addListener(q("toggleLoop"), "click", () => {
      setLooping(!STATE.looping);
    });
    addListener(q("reset"), "click", () => {
      STATE.startTime = null;
      STATE.endTime = null;
      setLooping(false);
      renderPanel();
      renderOverlay();
    });

    const speedEl = q("speed");
    addListener(speedEl, "input", () => {
      const v = parseFloat(speedEl.value);
      setSpeed(v);
    });

    // Editable start/end fields — commit on Enter or blur.
    const wireTimeInput = (el, kind) => {
      const commit = () => {
        const t = parseTime(el.value);
        if (t == null) {
          // Restore previous valid value.
          renderPanel();
          return;
        }
        if (kind === "start") setStart(t);
        else setEnd(t);
      };
      addListener(el, "keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
          el.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          renderPanel();
          el.blur();
        }
        e.stopPropagation(); // don't let YT shortcuts fire while typing
      });
      addListener(el, "keyup", (e) => e.stopPropagation());
      addListener(el, "keypress", (e) => e.stopPropagation());
      addListener(el, "blur", commit);
      addListener(el, "focus", () => el.select());
    };
    wireTimeInput(q("startTime"), "start");
    wireTimeInput(q("endTime"), "end");

    return panel;
  }

  function renderPanel() {
    if (!STATE.panel) return;
    const q = (sel) => STATE.panel.querySelector(`[data-myloop="${sel}"]`);
    const startEl = q("startTime");
    const endEl = q("endTime");
    // Don't clobber the field the user is currently typing into.
    if (document.activeElement !== startEl) {
      startEl.value = STATE.startTime != null ? fmtTime(STATE.startTime) : "";
    }
    if (document.activeElement !== endEl) {
      endEl.value = STATE.endTime != null ? fmtTime(STATE.endTime) : "";
    }
    const toggle = q("toggleLoop");
    toggle.textContent = STATE.looping ? "Loop: on" : "Loop: off";
    toggle.classList.toggle("myloop-btn--active", STATE.looping);
    toggle.classList.toggle("myloop-btn--primary", !STATE.looping);
    q("speedReadout").textContent = `${STATE.speed.toFixed(2)}x`;
    const speedEl = q("speed");
    if (parseFloat(speedEl.value) !== STATE.speed) speedEl.value = String(STATE.speed);
  }

  // ---------- overlay & handles ----------

  function buildOverlay() {
    const overlay = document.createElement("div");
    overlay.className = "myloop-overlay";

    const region = document.createElement("div");
    region.className = "myloop-region";
    overlay.appendChild(region);

    const handleStart = document.createElement("div");
    handleStart.className = "myloop-handle myloop-handle--start";
    handleStart.title = "Drag to set loop start";
    overlay.appendChild(handleStart);

    const handleEnd = document.createElement("div");
    handleEnd.className = "myloop-handle myloop-handle--end";
    handleEnd.title = "Drag to set loop end";
    overlay.appendChild(handleEnd);

    STATE.region = region;
    STATE.handleStart = handleStart;
    STATE.handleEnd = handleEnd;

    attachHandleDrag(handleStart, "start");
    attachHandleDrag(handleEnd, "end");

    return overlay;
  }

  function attachHandleDrag(handle, kind) {
    let dragging = false;
    let pointerId = null;

    const onDown = (e) => {
      if (!STATE.video || !Number.isFinite(STATE.video.duration)) return;
      dragging = true;
      pointerId = e.pointerId;
      handle.setPointerCapture(pointerId);
      handle.classList.add("myloop-handle--dragging");
      e.stopPropagation();
      e.preventDefault();
    };

    const onMove = (e) => {
      if (!dragging) return;
      const t = pixelToTime(e.clientX);
      if (kind === "start") setStart(t, { keepEnd: true });
      else setEnd(t, { keepStart: true });
      e.stopPropagation();
      e.preventDefault();
    };

    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      try { handle.releasePointerCapture(pointerId); } catch (_) {}
      handle.classList.remove("myloop-handle--dragging");
      e.stopPropagation();
    };

    addListener(handle, "pointerdown", onDown);
    addListener(handle, "pointermove", onMove);
    addListener(handle, "pointerup", onUp);
    addListener(handle, "pointercancel", onUp);
  }

  function pixelToTime(clientX) {
    const rect = STATE.progressBar.getBoundingClientRect();
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    return ratio * STATE.video.duration;
  }

  function timeToPercent(t) {
    if (!STATE.video || !Number.isFinite(STATE.video.duration) || STATE.video.duration <= 0) return 0;
    return clamp(t / STATE.video.duration, 0, 1) * 100;
  }

  function renderOverlay() {
    if (!STATE.overlay || !STATE.video || !STATE.progressBar) return;
    const dur = STATE.video.duration;
    const hasRange = STATE.startTime != null && STATE.endTime != null && Number.isFinite(dur);

    // Keep handle fully inside the progress bar so the cursor never leaves the
    // player's hover region (which would auto-hide the controls).
    const barWidth = STATE.progressBar.getBoundingClientRect().width || 0;
    const handleHalf = 9; // half of .myloop-handle width (18px)

    const placeHandle = (handle, t) => {
      const ratio = clamp(t / dur, 0, 1);
      const px = clamp(ratio * barWidth, handleHalf, Math.max(handleHalf, barWidth - handleHalf));
      handle.style.left = `${px}px`;
    };

    if (STATE.startTime != null && Number.isFinite(dur)) {
      STATE.handleStart.style.display = "block";
      placeHandle(STATE.handleStart, STATE.startTime);
    } else {
      STATE.handleStart.style.display = "none";
    }

    if (STATE.endTime != null && Number.isFinite(dur)) {
      STATE.handleEnd.style.display = "block";
      placeHandle(STATE.handleEnd, STATE.endTime);
    } else {
      STATE.handleEnd.style.display = "none";
    }

    if (hasRange) {
      const a = timeToPercent(Math.min(STATE.startTime, STATE.endTime));
      const b = timeToPercent(Math.max(STATE.startTime, STATE.endTime));
      STATE.region.style.display = "block";
      STATE.region.style.left = `${a}%`;
      STATE.region.style.width = `${b - a}%`;
    } else {
      STATE.region.style.display = "none";
    }
  }

  // ---------- state setters ----------

  function setStart(t, opts = {}) {
    if (!STATE.video) return;
    const dur = STATE.video.duration;
    if (!Number.isFinite(dur)) return;
    t = clamp(t, 0, dur);
    if (STATE.endTime != null && !opts.keepEnd && t >= STATE.endTime) {
      // Avoid inverted range from "Set" button — push end out a bit.
      STATE.endTime = clamp(t + 1, 0, dur);
    } else if (STATE.endTime != null && t >= STATE.endTime - 0.1) {
      // While dragging, clamp to just before end.
      t = Math.max(0, STATE.endTime - 0.1);
    }
    STATE.startTime = t;
    renderPanel();
    renderOverlay();
  }

  function setEnd(t, opts = {}) {
    if (!STATE.video) return;
    const dur = STATE.video.duration;
    if (!Number.isFinite(dur)) return;
    t = clamp(t, 0, dur);
    if (STATE.startTime != null && !opts.keepStart && t <= STATE.startTime) {
      STATE.startTime = clamp(t - 1, 0, dur);
    } else if (STATE.startTime != null && t <= STATE.startTime + 0.1) {
      t = Math.min(dur, STATE.startTime + 0.1);
    }
    STATE.endTime = t;
    renderPanel();
    renderOverlay();
  }

  function setLooping(on) {
    if (on && (STATE.startTime == null || STATE.endTime == null)) {
      // Need a region to loop.
      on = false;
    }
    STATE.looping = on;
    renderPanel();
    if (on) startLoopWatch();
    else stopLoopWatch();
  }

  function setSpeed(v) {
    if (!Number.isFinite(v)) return;
    v = clamp(v, 0.25, 2);
    STATE.speed = v;
    if (STATE.video && STATE.video.playbackRate !== v) {
      STATE.video.playbackRate = v;
    }
    renderPanel();
  }

  // ---------- loop enforcement ----------

  function startLoopWatch() {
    if (STATE.rafId != null) return;
    const tick = () => {
      STATE.rafId = requestAnimationFrame(tick);
      if (!STATE.looping || !STATE.video) return;
      if (STATE.startTime == null || STATE.endTime == null) return;
      const v = STATE.video;
      // Re-apply speed if YT clobbered it.
      if (Math.abs(v.playbackRate - STATE.speed) > 0.001) {
        v.playbackRate = STATE.speed;
      }
      if (v.currentTime >= STATE.endTime || v.currentTime < STATE.startTime - 0.05) {
        v.currentTime = STATE.startTime;
      }
    };
    STATE.rafId = requestAnimationFrame(tick);
  }

  function stopLoopWatch() {
    if (STATE.rafId != null) {
      cancelAnimationFrame(STATE.rafId);
      STATE.rafId = null;
    }
  }

  // ---------- mount / unmount ----------

  function isWatchPage() {
    return location.pathname === "/watch";
  }

  function isAdShowing() {
    const player = document.querySelector(".html5-video-player");
    return !!(player && player.classList.contains("ad-showing"));
  }

  async function mount() {
    if (!isWatchPage()) return;
    if (!STATE.enabled) return;
    if (STATE.panel || STATE.mounting) return; // already mounted or mounting
    STATE.mounting = true;

    let video, progressBar, mountPoint;
    try {
      [video, progressBar, mountPoint] = await Promise.all([
        waitFor(() => {
          const v = document.querySelector("video.html5-main-video, video.video-stream");
          if (v && Number.isFinite(v.duration) && v.duration > 0 && !isAdShowing()) return v;
          return null;
        }),
        waitFor(() => document.querySelector(".ytp-progress-bar")),
        waitFor(() => document.querySelector("#below") || document.querySelector("#primary-inner")),
      ]);
    } catch (e) {
      console.warn("[MyLoop] mount failed:", e);
      STATE.mounting = false;
      return;
    }

    // The user may have toggled off (or navigated away) while we were waiting.
    if (!STATE.enabled || !isWatchPage()) {
      STATE.mounting = false;
      return;
    }

    STATE.video = video;
    STATE.progressBar = progressBar;

    // Panel
    STATE.panel = buildPanel();
    mountPoint.insertBefore(STATE.panel, mountPoint.firstChild);

    // Overlay on progress bar
    // The progress bar must be a positioned ancestor for absolute children.
    const pbStyle = getComputedStyle(progressBar);
    if (pbStyle.position === "static") {
      progressBar.style.position = "relative";
    }
    STATE.overlay = buildOverlay();
    progressBar.appendChild(STATE.overlay);

    // Default region: full video.
    STATE.startTime = 0;
    STATE.endTime = video.duration;

    // Apply current speed setting.
    setSpeed(STATE.speed);

    renderPanel();
    renderOverlay();

    // React to player resizes (theater mode, fullscreen, window).
    STATE.resizeObserver = new ResizeObserver(() => renderOverlay());
    STATE.resizeObserver.observe(progressBar);
    addListener(window, "resize", renderOverlay);

    // Keep overlay accurate as video metadata updates / seeks.
    addListener(video, "loadedmetadata", () => {
      // If user hasn't customized, snap end to new duration.
      if (STATE.endTime == null || STATE.endTime > video.duration) STATE.endTime = video.duration;
      renderOverlay();
      renderPanel();
    });
    addListener(video, "durationchange", () => {
      if (STATE.endTime != null && STATE.endTime > video.duration) STATE.endTime = video.duration;
      renderOverlay();
      renderPanel();
    });
    addListener(video, "ratechange", () => {
      // If YouTube's UI changed playbackRate while looping, snap it back.
      if (STATE.looping && Math.abs(video.playbackRate - STATE.speed) > 0.001) {
        video.playbackRate = STATE.speed;
      }
    });

    STATE.mountedForVideoSrc = video.src || location.href;
    STATE.mounting = false;
  }

  function unmount() {
    stopLoopWatch();
    clearListeners();

    if (STATE.resizeObserver) {
      try { STATE.resizeObserver.disconnect(); } catch (_) {}
      STATE.resizeObserver = null;
    }
    if (STATE.overlay && STATE.overlay.parentNode) {
      STATE.overlay.parentNode.removeChild(STATE.overlay);
    }
    if (STATE.panel && STATE.panel.parentNode) {
      STATE.panel.parentNode.removeChild(STATE.panel);
    }

    STATE.video = null;
    STATE.progressBar = null;
    STATE.panel = null;
    STATE.overlay = null;
    STATE.region = null;
    STATE.handleStart = null;
    STATE.handleEnd = null;
    STATE.startTime = null;
    STATE.endTime = null;
    STATE.looping = false;
    STATE.mountedForVideoSrc = null;
    // Keep STATE.speed across navigations as a user preference.
  }

  // ---------- SPA navigation handling ----------

  function onNavigate() {
    if (!isWatchPage() || !STATE.enabled) {
      unmount();
      return;
    }
    // If we're already mounted but on a new video, remount.
    if (STATE.panel) {
      unmount();
    }
    mount();
  }

  function applyEnabled(enabled) {
    STATE.enabled = !!enabled;
    if (!STATE.enabled) {
      unmount();
    } else if (isWatchPage() && !STATE.panel && !STATE.mounting) {
      mount();
    }
  }

  // ---------- popup-controlled visibility ----------
  if (api && api.storage && api.storage.local) {
    api.storage.local.get({ myloopEnabled: false }).then((res) => {
      applyEnabled(res.myloopEnabled);
    }).catch(() => {});
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.myloopEnabled) return;
      applyEnabled(changes.myloopEnabled.newValue);
    });
  }

  // YouTube fires this on SPA navigations.
  document.addEventListener("yt-navigate-finish", onNavigate);
  // Fallback: watch <title> changes (covers cases where the YT event fires
  // before the player is ready, or doesn't fire on initial load).
  let lastHref = location.href;
  const navObserver = new MutationObserver(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      onNavigate();
    }
  });
  const titleEl = document.querySelector("title");
  if (titleEl) navObserver.observe(titleEl, { childList: true });
})();

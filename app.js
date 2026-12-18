/* Phonetic Label Validation Quiz (Static GitHub Pages App)
 * - Web Audio API lossless FLAC playback (zoomed ±0.45 s target window + full utterance + 0.5x slow mode)
 * - Live Canvas oscillogram + Praat-style 0-8 kHz wideband spectrogram with shaded target segment
 * - Automatic browser localStorage persistence + Save/Load JSON backup + CSV/JSON download + optional online upload
 */
(function () {
  "use strict";

  const ZOOM_HALF = 0.45; // seconds on each side of t_mid
  const STORAGE_PREFIX = "stellasaurus_phonetic_quiz_v52_300:";
  const META_KEY = "stellasaurus_phonetic_quiz_v52_300_meta";

  const state = {
    data: null,
    itemsById: new Map(),
    roundsByIdx: new Map(),
    currentIdx: 0, // 0..499
    annotator: "",
    answers: {}, // item_id -> { choice, note, ts, replays_zoom, replays_full }
    slowMode: false,
    autoAdvance: true,
    audioCtx: null,
    bufferCache: new Map(), // audio path -> { buf: AudioBuffer, blobUrl: string }
    activeSource: null,
    activeHtmlAudio: null,
    playAnimId: null,
    playInfo: null, // { startCtxTime, offsetSec, rate, endSec, htmlAudio }
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg, ms = 2600) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove("show"), ms);
  }

  function storageKey() {
    const name = (state.annotator || "default").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "default";
    return STORAGE_PREFIX + name;
  }

  function loadLocalProgress() {
    try {
      const raw = localStorage.getItem(storageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.answers === "object") {
          state.answers = parsed.answers;
          if (typeof parsed.currentIdx === "number" && parsed.currentIdx >= 0 && parsed.currentIdx < state.data.items.length) {
            state.currentIdx = parsed.currentIdx;
          }
          return;
        }
      }
    } catch (e) {
      console.warn("Could not read localStorage:", e);
    }
    state.answers = {};
  }

  function saveLocalProgress() {
    try {
      localStorage.setItem(
        storageKey(),
        JSON.stringify({
          version: state.data ? state.data.version : "v5.2",
          annotator: state.annotator,
          currentIdx: state.currentIdx,
          updatedAt: new Date().toISOString(),
          answers: state.answers,
        })
      );
      localStorage.setItem(META_KEY, JSON.stringify({ annotator: state.annotator, autoAdvance: state.autoAdvance }));
      const ind = $("savedIndicator");
      ind.classList.remove("hidden");
      $("autosaveStatus").textContent = "Saved locally at " + new Date().toLocaleTimeString();
    } catch (e) {
      console.warn("localStorage save failed:", e);
      $("autosaveStatus").textContent = "Browser storage full — please click Save Backup.";
    }
  }

  function ensureAudioCtx() {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new AC();
    }
    if (state.audioCtx.state === "suspended") {
      state.audioCtx.resume();
    }
    return state.audioCtx;
  }

  function stopPlayback() {
    if (state.activeSource) {
      try { state.activeSource.stop(); } catch (_) {}
      try { state.activeSource.disconnect(); } catch (_) {}
      state.activeSource = null;
    }
    if (state.activeHtmlAudio) {
      try { state.activeHtmlAudio.pause(); } catch (_) {}
      state.activeHtmlAudio = null;
    }
    if (state.playAnimId) {
      cancelAnimationFrame(state.playAnimId);
      state.playAnimId = null;
    }
    state.playInfo = null;
  }

  async function loadAudioEntry(audioPath) {
    if (state.bufferCache.has(audioPath)) {
      return state.bufferCache.get(audioPath);
    }
    const ctx = ensureAudioCtx();
    const resp = await fetch(audioPath);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${audioPath}`);
    const arr = await resp.arrayBuffer();
    const blobUrl = URL.createObjectURL(new Blob([arr], { type: "audio/wav" }));
    const buf = await ctx.decodeAudioData(arr.slice(0));
    const entry = { buf, blobUrl };
    // Keep cache bounded to ~40 clips
    if (state.bufferCache.size > 40) {
      const firstKey = state.bufferCache.keys().next().value;
      const old = state.bufferCache.get(firstKey);
      if (old && old.blobUrl) URL.revokeObjectURL(old.blobUrl);
      state.bufferCache.delete(firstKey);
    }
    state.bufferCache.set(audioPath, entry);
    return entry;
  }

  async function loadAudioBuffer(audioPath) {
    return (await loadAudioEntry(audioPath)).buf;
  }

  function getHtmlAudio() {
    if (!state._htmlAudioEl) {
      state._htmlAudioEl = new Audio();
      state._htmlAudioEl.preload = "auto";
    }
    return state._htmlAudioEl;
  }

  function prefetchAround(idx) {
    for (const off of [1, 2]) {
      const it = state.data.items[idx + off];
      if (it && !state.bufferCache.has(it.audio)) {
        loadAudioBuffer(it.audio).catch(() => {});
      }
    }
  }

  function getZoomWindow(item) {
    const dur = item.dur;
    let w0 = Math.max(0, item.t_mid - ZOOM_HALF);
    let w1 = Math.min(dur, item.t_mid + ZOOM_HALF);
    if (w1 - w0 < 0.5) {
      w0 = Math.max(0, w1 - 0.9);
      w1 = Math.min(dur, w0 + 0.9);
    }
    return [w0, w1];
  }

  // Fast radix-2 Cooley-Tukey FFT for wideband spectrogram rendering
  function fftRadix2(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let tr = re[i]; re[i] = re[j]; re[j] = tr;
        let ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wlenR = Math.cos(ang);
      const wlenI = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let wR = 1, wI = 0;
        const half = len >> 1;
        for (let j = 0; j < half; j++) {
          const uR = re[i + j], uI = im[i + j];
          const vR = re[i + j + half] * wR - im[i + j + half] * wI;
          const vI = re[i + j + half] * wI + im[i + j + half] * wR;
          re[i + j] = uR + vR;
          im[i + j] = uI + vI;
          re[i + j + half] = uR - vR;
          im[i + j + half] = uI - vI;
          const nextR = wR * wlenR - wI * wlenI;
          wI = wR * wlenI + wI * wlenR;
          wR = nextR;
        }
      }
    }
  }

  let cachedSpecImage = null;
  let cachedSpecItemId = null;

  function renderVisualization(buf, item, playheadSec = null) {
    const canvas = $("vizCanvas");
    const ctx = canvas.getContext("2d");
    const W = canvas.width;
    const H = canvas.height;
    const waveH = 62;
    const specY = waveH + 4;
    const specH = H - specY;
    const [w0, w1] = getZoomWindow(item);
    const sr = buf.sampleRate;
    const ch = buf.getChannelData(0);
    const s0 = Math.max(0, Math.floor(w0 * sr));
    const s1 = Math.min(ch.length, Math.ceil(w1 * sr));
    const segLen = Math.max(1, s1 - s0);

    // Recompute static waveform + spectrogram image only when item changes
    if (cachedSpecItemId !== item.id) {
      const off = document.createElement("canvas");
      off.width = W;
      off.height = H;
      const g = off.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, W, H);

      // 1. Spectrogram (Praat-style wideband: 256-pt FFT ~16 ms at 16 kHz, 0..8 kHz)
      const nfft = 256;
      const half = nfft / 2;
      const maxFreq = Math.min(8000, sr / 2);
      const maxBin = Math.min(half - 1, Math.floor((maxFreq / (sr / 2)) * half));
      const hann = new Float32Array(nfft);
      for (let i = 0; i < nfft; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (nfft - 1)));

      const nCols = Math.min(W, 420);
      const dbGrid = new Float32Array(nCols * (maxBin + 1));
      const re = new Float32Array(nfft);
      const im = new Float32Array(nfft);
      let maxDb = -120;

      for (let col = 0; col < nCols; col++) {
        const center = s0 + Math.floor(((col + 0.5) / nCols) * segLen);
        const start = center - (nfft >> 1);
        for (let k = 0; k < nfft; k++) {
          const idx = start + k;
          // Mild pre-emphasis (+6 dB/oct) for crisp Praat-like formants and fricatives
          const cur = idx >= 0 && idx < ch.length ? ch[idx] : 0;
          const prev = idx - 1 >= 0 && idx - 1 < ch.length ? ch[idx - 1] : cur;
          re[k] = (cur - 0.95 * prev) * hann[k];
          im[k] = 0;
        }
        fftRadix2(re, im);
        const base = col * (maxBin + 1);
        for (let b = 0; b <= maxBin; b++) {
          const p = re[b] * re[b] + im[b] * im[b] + 1e-12;
          const db = 10 * Math.log10(p);
          dbGrid[base + b] = db;
          if (db > maxDb) maxDb = db;
        }
      }

      const dynRange = 58.0; // Praat default ~50-60 dB dynamic range
      const imgData = g.createImageData(W, specH);
      const px = imgData.data;
      for (let x = 0; x < W; x++) {
        const col = Math.min(nCols - 1, Math.floor((x / W) * nCols));
        const base = col * (maxBin + 1);
        for (let y = 0; y < specH; y++) {
          const bin = Math.min(maxBin, Math.floor(((specH - 1 - y) / Math.max(1, specH - 1)) * maxBin));
          const v = Math.max(0, Math.min(1, (dbGrid[base + bin] - (maxDb - dynRange)) / dynRange));
          const shade = Math.round(255 * (1 - v * 0.92));
          const pIdx = (y * W + x) * 4;
          px[pIdx] = shade;
          px[pIdx + 1] = shade;
          px[pIdx + 2] = Math.min(255, shade + 6);
          px[pIdx + 3] = 255;
        }
      }
      g.putImageData(imgData, 0, specY);

      // 2. Oscillogram (Waveform)
      g.fillStyle = "#f8fafc";
      g.fillRect(0, 0, W, waveH);
      let peak = 1e-4;
      for (let i = s0; i < s1; i++) {
        const a = Math.abs(ch[i]);
        if (a > peak) peak = a;
      }
      g.strokeStyle = "#1e293b";
      g.lineWidth = 1;
      g.beginPath();
      const midY = waveH / 2;
      for (let x = 0; x < W; x++) {
        const i0 = s0 + Math.floor((x / W) * segLen);
        const i1 = Math.max(i0 + 1, s0 + Math.floor(((x + 1) / W) * segLen));
        let mn = 1, mx = -1;
        for (let i = i0; i < i1 && i < ch.length; i++) {
          const v = ch[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        g.moveTo(x + 0.5, midY - (mx / peak) * (midY - 5));
        g.lineTo(x + 0.5, midY - (mn / peak) * (midY - 5));
      }
      g.stroke();

      // Divider line
      g.fillStyle = "#cbd5e1";
      g.fillRect(0, waveH, W, 4);

      // Frequency axis labels on spectrogram
      g.font = "10.5px ui-monospace, Menlo, monospace";
      g.fillStyle = "rgba(15, 23, 42, 0.72)";
      for (const khz of [2, 4, 6]) {
        const frac = (khz * 1000) / maxFreq;
        if (frac > 0.95) continue;
        const y = specY + specH * (1 - frac);
        g.strokeStyle = "rgba(148, 163, 184, 0.45)";
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(W, y);
        g.stroke();
        g.fillText(`${khz} kHz`, 5, y - 3);
      }

      // Target segment shaded highlight + red midpoint cursor
      const tx0 = ((item.t_start - w0) / (w1 - w0)) * W;
      const tx1 = ((item.t_end - w0) / (w1 - w0)) * W;
      const tmx = ((item.t_mid - w0) / (w1 - w0)) * W;

      g.fillStyle = "rgba(245, 158, 11, 0.22)";
      g.fillRect(tx0, 0, Math.max(4, tx1 - tx0), H);
      g.strokeStyle = "rgba(217, 119, 6, 0.75)";
      g.lineWidth = 1;
      g.strokeRect(tx0, 0, Math.max(4, tx1 - tx0), H);

      g.strokeStyle = "#dc2626";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(tmx, 0);
      g.lineTo(tmx, H);
      g.stroke();

      // Target symbol tag on top
      g.fillStyle = "#dc2626";
      g.font = "bold 12px var(--ipa-font), sans-serif";
      const lbl = `[${item.target_written}]`;
      g.fillText(lbl, Math.min(W - 36, Math.max(4, tmx + 5)), 14);

      cachedSpecImage = off;
      cachedSpecItemId = item.id;
    }

    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(cachedSpecImage, 0, 0);

    // Optional live playhead line
    if (playheadSec !== null && playheadSec >= w0 && playheadSec <= w1) {
      const pxPos = ((playheadSec - w0) / (w1 - w0)) * W;
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(pxPos, 0);
      ctx.lineTo(pxPos, H);
      ctx.stroke();
    }
  }

  async function playClip(mode, customStartSec = null) {
    const item = state.data.items[state.currentIdx];
    stopPlayback();
    try {
      const entry = await loadAudioEntry(item.audio);
      const buf = entry.buf;
      const ctx = ensureAudioCtx();
      const [w0, w1] = getZoomWindow(item);
      let startSec = 0;
      let durSec = buf.duration;
      if (mode === "zoom") {
        startSec = customStartSec !== null ? customStartSec : w0;
        durSec = Math.max(0.05, w1 - startSec);
      } else if (customStartSec !== null) {
        startSec = customStartSec;
        durSec = Math.max(0.05, buf.duration - startSec);
      }
      const endSec = Math.min(buf.duration, startSec + durSec);

      // Track replay counts inside item answer slot if already answered (or temporary counter)
      item._replays = item._replays || { zoom: 0, full: 0 };
      if (mode === "zoom") item._replays.zoom += 1;
      else item._replays.full += 1;
      if (state.answers[item.id]) {
        state.answers[item.id].replays_zoom = item._replays.zoom;
        state.answers[item.id].replays_full = item._replays.full;
      }

      if (state.slowMode) {
        // Pitch- and formant-preserving 0.5x playback via browser native WSOLA / CoreAudio TimePitch
        const audioEl = getHtmlAudio();
        if (audioEl.src !== entry.blobUrl) {
          audioEl.src = entry.blobUrl;
          await new Promise((resolve, reject) => {
            audioEl.onloadedmetadata = () => resolve();
            audioEl.onerror = () => reject(new Error("Audio element load failed"));
          });
        }
        audioEl.preservesPitch = true;
        audioEl.webkitPreservesPitch = true;
        audioEl.mozPreservesPitch = true;
        audioEl.playbackRate = 0.5;
        audioEl.currentTime = startSec;
        state.activeHtmlAudio = audioEl;
        await audioEl.play();

        state.playInfo = { htmlAudio: audioEl, endSec };
        const tickSlow = () => {
          if (!state.playInfo || state.activeHtmlAudio !== audioEl) return;
          const curSec = audioEl.currentTime;
          if (audioEl.ended || audioEl.paused || curSec >= endSec - 0.005) {
            stopPlayback();
            renderVisualization(buf, item, null);
            return;
          }
          renderVisualization(buf, item, curSec);
          state.playAnimId = requestAnimationFrame(tickSlow);
        };
        state.playAnimId = requestAnimationFrame(tickSlow);
        audioEl.onended = () => {
          if (state.activeHtmlAudio === audioEl) {
            stopPlayback();
            renderVisualization(buf, item, null);
          }
        };
        return;
      }

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = 1.0;
      src.connect(ctx.destination);
      const t0 = ctx.currentTime;
      src.start(0, startSec, durSec);
      state.activeSource = src;

      state.playInfo = { startCtxTime: t0, offsetSec: startSec, rate: 1.0, endSec };
      const tick = () => {
        if (!state.playInfo) return;
        const curSec = state.playInfo.offsetSec + (ctx.currentTime - state.playInfo.startCtxTime) * state.playInfo.rate;
        if (curSec >= state.playInfo.endSec) {
          renderVisualization(buf, item, null);
          state.playInfo = null;
          state.playAnimId = null;
          return;
        }
        renderVisualization(buf, item, curSec);
        state.playAnimId = requestAnimationFrame(tick);
      };
      state.playAnimId = requestAnimationFrame(tick);
      src.onended = () => {
        if (state.activeSource === src) {
          stopPlayback();
          renderVisualization(buf, item, null);
        }
      };
    } catch (e) {
      $("audioStatus").textContent = "Audio error: " + e.message;
      showToast("Could not play audio: " + e.message);
    }
  }

  function highlightBrackets(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\[([^\]]+)\]/g, '<span class="ipa-target">$1</span>');
  }

  function highlightDoubleBrackets(str) {
    return String(str || "—")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\[\[([^\]]+)\]\]/g, '<span class="ortho-target">$1</span>');
  }

  function countAnswered() {
    let n = 0;
    for (const it of state.data.items) {
      if (state.answers[it.id] && state.answers[it.id].choice) n++;
    }
    return n;
  }

  function renderSidebar() {
    const list = $("roundList");
    list.innerHTML = "";
    const curItem = state.data.items[state.currentIdx];
    let completedRounds = 0;

    for (const rd of state.data.rounds) {
      if (state.data.rounds.length > 20 && (rd.round_idx === 1 || rd.round_idx === 21)) {
        const hdr = document.createElement("div");
        hdr.className = "sidebar-part-label";
        hdr.textContent = rd.round_idx === 1 ? "Part 1 (Rounds 01–20)" : "Part 2 (Rounds 21–40)";
        list.appendChild(hdr);
      }
      let done = 0;
      for (const id of rd.item_ids) {
        if (state.answers[id] && state.answers[id].choice) done++;
      }
      const isDone = done === rd.item_ids.length;
      if (isDone) completedRounds++;
      const btn = document.createElement("button");
      btn.className = "round-item" + (rd.round_idx === curItem.round_idx ? " current" : "") + (isDone ? " complete" : "");
      const shortTitle = `R${String(rd.round_idx).padStart(2, "0")} · ${rd.lang_name} (${rd.proposed_rule})`;
      btn.innerHTML = `<span>${shortTitle}</span><span class="rcount">${done}/${rd.item_ids.length}${isDone ? " ✓" : ""}</span>`;
      btn.onclick = () => {
        const firstUnans = rd.item_ids.find((id) => !(state.answers[id] && state.answers[id].choice));
        const targetId = firstUnans || rd.item_ids[0];
        const idx = state.data.items.findIndex((x) => x.id === targetId);
        if (idx >= 0) goToItem(idx);
      };
      list.appendChild(btn);
    }

    const totalDone = countAnswered();
    const total = state.data.items.length;
    $("overallBadge").textContent = `${totalDone} / ${total} done`;
    $("overallBadge").classList.toggle("done", totalDone === total);
    $("progressFill").style.width = `${(100 * totalDone) / Math.max(1, total)}%`;
    $("roundsDoneCount").textContent = `${completedRounds}/${state.data.rounds.length}`;
  }

  async function renderCurrentItem() {
    stopPlayback();
    const item = state.data.items[state.currentIdx];
    const round = state.roundsByIdx.get(item.round_idx);
    const ans = state.answers[item.id] || {};

    $("langPill").textContent = `${item.lang_name} (${item.lang_code})`;
    $("itemPill").textContent = `Round ${item.round_idx}/${state.data.rounds.length} · Item ${item.item_in_round}/${round.item_ids.length} (Global ${state.currentIdx + 1}/${state.data.items.length})`;
    $("ctxPill").textContent = `${item.context_label} [${item.context_cell}]`;
    $("timePill").textContent = `target @ ${item.t_mid.toFixed(2)} s / ${item.dur.toFixed(2)} s`;

    $("ruleHeader").textContent = `Proposed contrast: ${item.proposed_rule}`;
    $("ruleDesc").textContent = item.rule_description;
    if (item.text_is_excerpt) {
      $("orthoLabel").textContent = item.text_has_word_highlight
        ? "Utterance text (full sentence, 8 s audio excerpt, highlighted word contains target)"
        : "Utterance text (full sentence, 8 s audio excerpt)";
    } else if (item.text_has_word_highlight) {
      $("orthoLabel").textContent = "Utterance text (highlighted word contains target)";
    } else {
      $("orthoLabel").textContent = "Utterance text";
    }
    $("orthoText").innerHTML = highlightDoubleBrackets(item.orthographic_marked || item.orthographic_text || "—");
    $("ipaLocal").innerHTML = highlightBrackets(item.local_ipa);
    $("ipaFull").innerHTML = highlightBrackets(item.full_ipa);

    // Build choice buttons (round.choices + Other / Unclear)
    const grid = $("choicesGrid");
    grid.innerHTML = "";
    const allChoices = [...round.choices, { sym: "OTHER_UNCLEAR", desc: "neither option / too noisy / alignment off" }];
    allChoices.forEach((ch, i) => {
      const isOther = ch.sym === "OTHER_UNCLEAR";
      const keyLabel = isOther ? "0" : String(i + 1);
      const btn = document.createElement("button");
      btn.className = "choice-btn" + (ans.choice === ch.sym ? " selected" : "");
      btn.dataset.choice = ch.sym;
      btn.innerHTML = `
        <div class="choice-top">
          <span class="choice-sym">${isOther ? "Other / Unclear" : `[${ch.sym}]`}</span>
          <span class="choice-key">${keyLabel}</span>
        </div>
        <div class="choice-desc">${ch.desc}</div>
      `;
      btn.onclick = () => selectChoice(ch.sym);
      grid.appendChild(btn);
    });

    $("noteInput").value = ans.note || "";
    $("prevBtn").disabled = state.currentIdx === 0;
    $("nextBtn").disabled = state.currentIdx === state.data.items.length - 1;

    // Dot strip for current round
    const strip = $("dotStrip");
    strip.innerHTML = "";
    round.item_ids.forEach((id, k) => {
      const gIdx = state.data.items.findIndex((x) => x.id === id);
      const d = document.createElement("button");
      d.className = "dot" + (state.answers[id] && state.answers[id].choice ? " answered" : "") + (gIdx === state.currentIdx ? " current" : "");
      d.textContent = String(k + 1);
      d.title = `${id}${state.answers[id]?.choice ? ": " + state.answers[id].choice : ""}`;
      d.onclick = () => goToItem(gIdx);
      strip.appendChild(d);
    });

    renderSidebar();
    saveLocalProgress();

    // Load & draw spectrogram
    $("audioStatus").textContent = "Loading lossless audio…";
    try {
      const buf = await loadAudioBuffer(item.audio);
      if (state.data.items[state.currentIdx].id === item.id) {
        renderVisualization(buf, item, null);
        $("audioStatus").textContent = `Loaded ${item.audio} (${buf.sampleRate / 1000} kHz lossless WAV)`;
        prefetchAround(state.currentIdx);
      }
    } catch (e) {
      $("audioStatus").textContent = "Failed to load audio: " + e.message;
    }
  }

  function selectChoice(sym) {
    const item = state.data.items[state.currentIdx];
    const prev = state.answers[item.id] || {};
    item._replays = item._replays || { zoom: prev.replays_zoom || 0, full: prev.replays_full || 0 };
    state.answers[item.id] = {
      choice: sym,
      note: $("noteInput").value.trim(),
      ts: new Date().toISOString(),
      replays_zoom: item._replays.zoom,
      replays_full: item._replays.full,
    };
    saveLocalProgress();
    renderSidebar();

    // Highlight selected button immediately
    document.querySelectorAll(".choice-btn").forEach((b) => {
      b.classList.toggle("selected", b.dataset.choice === sym);
    });
    const round = state.roundsByIdx.get(item.round_idx);
    const doneInRound = round.item_ids.filter((id) => state.answers[id]?.choice).length;
    if (doneInRound === round.item_ids.length) {
      showToast(`Round ${item.round_idx} complete (${doneInRound}/${round.item_ids.length})!`);
    }

    if (state.autoAdvance && state.currentIdx < state.data.items.length - 1) {
      setTimeout(() => goToItem(state.currentIdx + 1), 180);
    } else {
      // Refresh dot strip
      const dots = $("dotStrip").querySelectorAll(".dot");
      if (dots[item.item_in_round - 1]) dots[item.item_in_round - 1].classList.add("answered");
    }
  }

  function goToItem(idx) {
    if (idx < 0 || idx >= state.data.items.length) return;
    state.currentIdx = idx;
    renderCurrentItem();
  }

  function buildExportPayload() {
    return {
      version: state.data.version,
      annotator: (state.annotator || "anonymous").trim(),
      exportedAt: new Date().toISOString(),
      answeredCount: countAnswered(),
      totalItems: state.data.items.length,
      answers: state.answers,
    };
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportBackupJson() {
    const payload = buildExportPayload();
    const slug = (payload.annotator || "anonymous").replace(/[^a-z0-9_-]+/gi, "_");
    downloadFile(`phonetic_quiz_backup_${slug}_${payload.answeredCount}of${payload.totalItems}.json`, JSON.stringify(payload, null, 2), "application/json");
    showToast("Saved backup JSON file to your computer.");
  }

  function exportFinalResults() {
    const payload = buildExportPayload();
    const slug = (payload.annotator || "anonymous").replace(/[^a-z0-9_-]+/gi, "_");
    // 1. Download JSON (exact full archive for score_annotations.py)
    downloadFile(`phonetic_annotations_${slug}_${payload.answeredCount}of${payload.totalItems}.json`, JSON.stringify(payload, null, 2), "application/json");
    // 2. Also build & download spreadsheet-friendly CSV
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["item_id", "round_id", "lang", "proposed_rule", "context_cell", "choice", "note", "replays_zoom", "replays_full", "timestamp"].join(",")];
    for (const it of state.data.items) {
      const a = state.answers[it.id] || {};
      rows.push([
        it.id, it.round_id, it.lang_code, it.proposed_rule, it.context_cell,
        a.choice || "", a.note || "", a.replays_zoom || 0, a.replays_full || 0, a.ts || "",
      ].map(esc).join(","));
    }
    setTimeout(() => {
      downloadFile(`phonetic_annotations_${slug}_${payload.answeredCount}of${payload.totalItems}.csv`, rows.join("\n") + "\n", "text/csv;charset=utf-8");
    }, 300);
    showToast(`Downloaded JSON + CSV (${payload.answeredCount}/${payload.totalItems} answered). Send either file back!`);
  }

  async function uploadOnline() {
    const cfg = window.QUIZ_CONFIG || {};
    if (!cfg.SUBMIT_URL) {
      showToast("Online submit URL is not configured; downloading local files instead.");
      exportFinalResults();
      return;
    }
    const payload = buildExportPayload();
    $("uploadOnlineBtn").disabled = true;
    $("uploadOnlineBtn").textContent = "Uploading…";
    try {
      await fetch(cfg.SUBMIT_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
      });
      showToast(`Uploaded ${payload.answeredCount}/${payload.totalItems} annotations online! Also saving a local backup.`);
      exportBackupJson();
    } catch (e) {
      showToast("Online upload failed (" + e.message + "). Downloading local results instead.");
      exportFinalResults();
    } finally {
      $("uploadOnlineBtn").disabled = false;
      $("uploadOnlineBtn").textContent = "Submit Online";
    }
  }

  function wireEvents() {
    $("playZoomBtn").onclick = () => playClip("zoom");
    $("playFullBtn").onclick = () => playClip("full");
    $("stopBtn").onclick = stopPlayback;
    $("slowBtn").onclick = () => {
      state.slowMode = !state.slowMode;
      $("slowBtn").classList.toggle("active", state.slowMode);
      $("slowBtn").textContent = state.slowMode ? "0.5× Slow · Pitch Kept (ON)" : "0.5× Slow · Pitch Kept";
    };

    $("prevBtn").onclick = () => goToItem(state.currentIdx - 1);
    $("nextBtn").onclick = () => goToItem(state.currentIdx + 1);
    $("autoAdvanceChk").onchange = (e) => {
      state.autoAdvance = e.target.checked;
      saveLocalProgress();
    };

    $("resumeBtn").onclick = () => {
      const idx = state.data.items.findIndex((it) => !(state.answers[it.id] && state.answers[it.id].choice));
      if (idx >= 0) goToItem(idx);
      else showToast(`All ${state.data.items.length} items are answered! Click Download Results.`);
    };

    $("annotatorInput").onchange = (e) => {
      state.annotator = e.target.value.trim();
      loadLocalProgress();
      renderCurrentItem();
      showToast(`Active annotator: ${state.annotator || "default"}`);
    };

    $("noteInput").oninput = () => {
      const item = state.data.items[state.currentIdx];
      if (!state.answers[item.id]) {
        state.answers[item.id] = { choice: "", note: $("noteInput").value.trim(), ts: new Date().toISOString(), replays_zoom: 0, replays_full: 0 };
      } else {
        state.answers[item.id].note = $("noteInput").value.trim();
      }
      saveLocalProgress();
    };

    $("saveFileBtn").onclick = exportBackupJson;
    $("loadFileBtn").onclick = () => $("loadFileInput").click();
    $("loadFileInput").onchange = (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const obj = JSON.parse(String(reader.result));
          if (!obj || typeof obj.answers !== "object") throw new Error("Missing answers object");
          if (obj.annotator && !state.annotator) {
            state.annotator = obj.annotator;
            $("annotatorInput").value = obj.annotator;
          }
          // Merge loaded answers cleanly
          let merged = 0;
          for (const [k, v] of Object.entries(obj.answers)) {
            if (v && v.choice) {
              state.answers[k] = v;
              merged++;
            }
          }
          saveLocalProgress();
          renderCurrentItem();
          showToast(`Loaded ${merged} saved annotations from backup.`);
        } catch (err) {
          showToast("Invalid backup file: " + err.message);
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    };

    $("exportCsvBtn").onclick = exportFinalResults;
    $("uploadOnlineBtn").onclick = uploadOnline;

    // Click spectrogram to play from clicked position inside zoom window
    $("vizCanvas").onclick = (e) => {
      const rect = e.target.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const item = state.data.items[state.currentIdx];
      const [w0, w1] = getZoomWindow(item);
      playClip("zoom", w0 + frac * (w1 - w0));
    };

    // Keyboard shortcuts (ignored when typing inside inputs)
    document.addEventListener("keydown", (e) => {
      if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
      if (e.code === "Space") {
        e.preventDefault();
        playClip("zoom");
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        playClip("full");
      } else if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        $("slowBtn").click();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToItem(state.currentIdx - 1);
      } else if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        goToItem(state.currentIdx + 1);
      } else if (e.key >= "1" && e.key <= "5") {
        const btns = Array.from(document.querySelectorAll(".choice-btn")).filter((b) => b.dataset.choice !== "OTHER_UNCLEAR");
        const idx = Number(e.key) - 1;
        if (btns[idx]) {
          e.preventDefault();
          btns[idx].click();
        }
      } else if (e.key === "0") {
        const ob = document.querySelector('.choice-btn[data-choice="OTHER_UNCLEAR"]');
        if (ob) {
          e.preventDefault();
          ob.click();
        }
      }
    });
  }

  async function init() {
    const cfg = window.QUIZ_CONFIG || {};
    if (cfg.PROJECT_TITLE) $("projectTitle").textContent = cfg.PROJECT_TITLE;
    if (cfg.SUBMIT_URL) $("uploadOnlineBtn").classList.remove("hidden");

    try {
      const meta = JSON.parse(localStorage.getItem(META_KEY) || "{}");
      if (meta.annotator) {
        state.annotator = meta.annotator;
        $("annotatorInput").value = meta.annotator;
      }
      if (typeof meta.autoAdvance === "boolean") {
        state.autoAdvance = meta.autoAdvance;
        $("autoAdvanceChk").checked = meta.autoAdvance;
      }
    } catch (_) {}

    const resp = await fetch("items.json");
    if (!resp.ok) throw new Error(`Could not load items.json (HTTP ${resp.status})`);
    state.data = await resp.json();
    for (const it of state.data.items) state.itemsById.set(it.id, it);
    for (const rd of state.data.rounds) state.roundsByIdx.set(rd.round_idx, rd);

    loadLocalProgress();
    wireEvents();
    renderCurrentItem();
  }

  init().catch((e) => {
    $("ruleDesc").textContent = "Failed to initialize quiz: " + e.message + " (If opening locally, serve with `python3 -m http.server` or host on GitHub Pages.)";
  });
})();

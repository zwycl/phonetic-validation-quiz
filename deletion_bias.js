/* Stellasaurus-L CTC Deletion Bias Explorer (Static GitHub Pages App)
 * - Synced Praat-style 0-8 kHz wideband spectrogram + 50 Hz CTC blank/phone probability trace
 * - Live threshold slider + Greedy / Marginal 0.50 / Adaptive reg:32:1.0:0.675 / Low 0.20 presets
 * - Real-time DP phonetic alignment against human reference transcriptions
 */
(function () {
  "use strict";

  const BENCH_ORDER = [
    { key: "doreco", name: "DoReCo", english: false },
    { key: "pangloss21", name: "Pangloss-21", english: false },
    { key: "tusom", name: "East Tusom", english: false },
    { key: "voxangeles", name: "VoxAngeles", english: false },
    { key: "saa", name: "SAA (Eng.)", english: true },
    { key: "l2arctic", name: "L2-ARCTIC", english: true },
    { key: "timit", name: "TIMIT", english: true },
    { key: "all7", name: "All 7 Avg", english: false },
  ];

  const CAT_LABELS = {
    recovered: "Recovered",
    split_mass: "Split-Mass",
    persistent: "Persistent",
    english_control: "English Control",
  };

  const state = {
    data: null,
    benchMode: "greedy", // "greedy" | "reg:32:1.0:0.675"
    filterCat: "all",
    visibleIndices: [],
    currentIdx: 0,
    liveMode: "marginal", // "greedy" | "marginal"
    liveTau: 0.50,
    slowMode: false,
    hoverFrame: null,
    audioCtx: null,
    bufferCache: new Map(),
    activeSource: null,
    activeHtmlAudio: null,
    playAnimId: null,
    playInfo: null,
    specCacheId: null,
    specCanvas: null,
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg, ms = 2400) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove("show"), ms);
  }

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---------- Web Audio + Pitch-Preserving 0.5x Playback ----------

  function ensureAudioCtx() {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new AC();
    }
    if (state.audioCtx.state === "suspended") state.audioCtx.resume();
    return state.audioCtx;
  }

  function getHtmlAudio() {
    if (!state._htmlAudioEl) {
      state._htmlAudioEl = new Audio();
      state._htmlAudioEl.preload = "auto";
    }
    return state._htmlAudioEl;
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

  async function loadAudioEntry(path) {
    if (state.bufferCache.has(path)) return state.bufferCache.get(path);
    const ctx = ensureAudioCtx();
    const resp = await fetch(path);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${path}`);
    const arr = await resp.arrayBuffer();
    const blobUrl = URL.createObjectURL(new Blob([arr], { type: "audio/wav" }));
    const buf = await ctx.decodeAudioData(arr.slice(0));
    const entry = { buf, blobUrl };
    state.bufferCache.set(path, entry);
    return entry;
  }

  async function playClip(mode, customStart = null) {
    const ex = state.data.examples[state.currentIdx];
    stopPlayback();
    try {
      const entry = await loadAudioEntry(ex.audio);
      const buf = entry.buf;
      const ctx = ensureAudioCtx();
      let startSec = 0;
      let endSec = buf.duration;
      if (mode === "focus") {
        startSec = Math.max(0, ex.focus_start);
        endSec = Math.min(buf.duration, ex.focus_end);
        if (endSec - startSec < 0.25) {
          startSec = 0;
          endSec = buf.duration;
        }
      } else if (customStart !== null) {
        startSec = Math.max(0, Math.min(buf.duration - 0.05, customStart));
      }
      const durSec = Math.max(0.05, endSec - startSec);

      if (state.slowMode) {
        const audioEl = getHtmlAudio();
        if (audioEl.src !== entry.blobUrl) {
          audioEl.src = entry.blobUrl;
          await new Promise((res, rej) => {
            audioEl.onloadedmetadata = () => res();
            audioEl.onerror = () => rej(new Error("Audio load failed"));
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
          const cur = audioEl.currentTime;
          if (audioEl.ended || audioEl.paused || cur >= endSec - 0.005) {
            stopPlayback();
            drawCanvas(buf, ex, null);
            return;
          }
          drawCanvas(buf, ex, cur);
          state.playAnimId = requestAnimationFrame(tickSlow);
        };
        state.playAnimId = requestAnimationFrame(tickSlow);
        audioEl.onended = () => {
          if (state.activeHtmlAudio === audioEl) {
            stopPlayback();
            drawCanvas(buf, ex, null);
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
      state.playInfo = { startCtxTime: t0, offsetSec: startSec, endSec };
      const tick = () => {
        if (!state.playInfo) return;
        const cur = state.playInfo.offsetSec + (ctx.currentTime - state.playInfo.startCtxTime);
        if (cur >= state.playInfo.endSec) {
          stopPlayback();
          drawCanvas(buf, ex, null);
          return;
        }
        drawCanvas(buf, ex, cur);
        state.playAnimId = requestAnimationFrame(tick);
      };
      state.playAnimId = requestAnimationFrame(tick);
      src.onended = () => {
        if (state.activeSource === src) {
          stopPlayback();
          drawCanvas(buf, ex, null);
        }
      };
    } catch (e) {
      $("dbAudioStatus").textContent = "Audio error: " + e.message;
      showToast("Audio playback error: " + e.message);
    }
  }

  // ---------- Exact CTC Decoding & IPA Alignment ----------

  function decodeFrames(frames, mode, tau) {
    const n = frames.n_frames;
    const pNb = frames.p_nb;
    const p1 = frames.p1;
    const s1 = frames.s1;
    const hop = frames.hop_sec;

    const events = [];
    let prev = "";
    let curEvent = null;

    for (let t = 0; t < n; t++) {
      const pb = 1.0 - pNb[t];
      const emit = mode === "greedy" ? (p1[t] > pb ? s1[t] : "") : (pNb[t] > tau ? s1[t] : "");
      if (emit !== prev) {
        if (curEvent) events.push(curEvent);
        if (emit) {
          curEvent = {
            sym: emit,
            fStart: t,
            fEnd: t,
            fPeak: t,
            peakPnb: pNb[t],
            peakP1: p1[t],
            tPeak: (t + 0.5) * hop,
            isSplit: pNb[t] > 0.50 && p1[t] <= pb,
            wasGreedy: p1[t] > pb,
          };
        } else {
          curEvent = null;
        }
        prev = emit;
      } else if (curEvent) {
        curEvent.fEnd = t;
        if (pNb[t] > curEvent.peakPnb) {
          curEvent.peakPnb = pNb[t];
          curEvent.peakP1 = p1[t];
          curEvent.fPeak = t;
          curEvent.tPeak = (t + 0.5) * hop;
        }
        if (p1[t] > pb) curEvent.wasGreedy = true;
      }
    }
    if (curEvent) events.push(curEvent);
    const rawStr = events.map((e) => e.sym).join("");
    const segs = groupIpaSegments(events.map((e) => e.sym));
    return { events, rawStr, segs };
  }

  // Attach IPA combining diacritics and spacing modifiers (ː, ʰ, ʲ, ʷ, ˤ, ˞) to the preceding base symbol
  const IPA_ATTACH_RE = /^[\u0300-\u036fːˑʰʱʲʳʴʵʶʷʸˤ˞]+$/;
  function groupIpaSegments(tokens) {
    const out = [];
    for (const raw of tokens) {
      const tok = raw.normalize("NFD").replace(/g/g, "ɡ");
      if (IPA_ATTACH_RE.test(tok) && out.length > 0) {
        out[out.length - 1] += tok;
      } else if (tok.trim()) {
        out.push(tok);
      }
    }
    return out;
  }

  function alignSeqs(refSegs, hypSegs) {
    const n = refSegs.length;
    const m = hypSegs.length;
    const dp = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
    const bt = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 0=diag, 1=del(up), 2=ins(left)
    for (let i = 1; i <= n; i++) { dp[i][0] = i; bt[i][0] = 1; }
    for (let j = 1; j <= m; j++) { dp[0][j] = j; bt[0][j] = 2; }

    for (let i = 1; i <= n; i++) {
      const rBase = refSegs[i - 1][0];
      for (let j = 1; j <= m; j++) {
        const hBase = hypSegs[j - 1][0];
        let subCost = 1.05;
        if (refSegs[i - 1] === hypSegs[j - 1]) subCost = 0.0;
        else if (rBase === hBase) subCost = 0.35; // same base phone, different diacritic/length
        const cDiag = dp[i - 1][j - 1] + subCost;
        const cDel = dp[i - 1][j] + 1.0;
        const cIns = dp[i][j - 1] + 1.0;
        if (cDiag <= cDel && cDiag <= cIns) {
          dp[i][j] = cDiag; bt[i][j] = 0;
        } else if (cDel <= cIns) {
          dp[i][j] = cDel; bt[i][j] = 1;
        } else {
          dp[i][j] = cIns; bt[i][j] = 2;
        }
      }
    }

    const ops = [];
    let i = n, j = m;
    let nOk = 0, nSub = 0, nDel = 0, nIns = 0;
    while (i > 0 || j > 0) {
      const b = bt[i][j];
      if (i > 0 && j > 0 && b === 0) {
        const isOk = refSegs[i - 1] === hypSegs[j - 1];
        ops.push({ op: isOk ? "ok" : "sub", ref: refSegs[i - 1], hyp: hypSegs[j - 1], rIdx: i - 1 });
        if (isOk) nOk++; else nSub++;
        i--; j--;
      } else if (i > 0 && (j === 0 || b === 1)) {
        ops.push({ op: "del", ref: refSegs[i - 1], hyp: "", rIdx: i - 1 });
        nDel++;
        i--;
      } else {
        ops.push({ op: "ins", ref: "", hyp: hypSegs[j - 1], rIdx: -1 });
        nIns++;
        j--;
      }
    }
    ops.reverse();
    const per = n > 0 ? (100 * (nSub + nDel + nIns)) / n : 0;
    const deletedRefIndices = new Set(ops.filter((o) => o.op === "del").map((o) => o.rIdx));
    return { ops, nOk, nSub, nDel, nIns, per, deletedRefIndices };
  }

  // ---------- Fast Radix-2 FFT + Dual-Panel Spectrogram & Probability Plot ----------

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
      const wlenR = Math.cos(ang), wlenI = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let wR = 1, wI = 0;
        const half = len >> 1;
        for (let j = 0; j < half; j++) {
          const uR = re[i + j], uI = im[i + j];
          const vR = re[i + j + half] * wR - im[i + j + half] * wI;
          const vI = re[i + j + half] * wI + im[i + j + half] * wR;
          re[i + j] = uR + vR; im[i + j] = uI + vI;
          re[i + j + half] = uR - vR; im[i + j + half] = uI - vI;
          const nextR = wR * wlenR - wI * wlenI;
          wI = wR * wlenI + wI * wlenR;
          wR = nextR;
        }
      }
    }
  }

  const PAD_L = 40;
  const PAD_R = 12;
  const WAVE_H = 38;
  const SPEC_Y = 40;
  const SPEC_H = 104;
  const AXIS_Y = 146;
  const PROB_TOP = 166;
  const SYM_LANE_H = 22;
  const PLOT_Y = PROB_TOP + SYM_LANE_H; // 188
  const PLOT_H = 158; // bottom = 346

  function buildStaticSpecCanvas(buf, ex, W, H) {
    const off = document.createElement("canvas");
    off.width = W;
    off.height = H;
    const g = off.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, W, H);

    const plotW = W - PAD_L - PAD_R;
    const sr = buf.sampleRate;
    const ch = buf.getChannelData(0);
    const segLen = ch.length;

    // 1. Wideband 0-8 kHz Spectrogram
    const nfft = 256;
    const half = nfft / 2;
    const maxFreq = Math.min(8000, sr / 2);
    const maxBin = Math.min(half - 1, Math.floor((maxFreq / (sr / 2)) * half));
    const hann = new Float32Array(nfft);
    for (let i = 0; i < nfft; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (nfft - 1)));

    const nCols = Math.min(plotW, 440);
    const dbGrid = new Float32Array(nCols * (maxBin + 1));
    const re = new Float32Array(nfft);
    const im = new Float32Array(nfft);
    let maxDb = -120;

    for (let col = 0; col < nCols; col++) {
      const center = Math.floor(((col + 0.5) / nCols) * segLen);
      const start = center - (nfft >> 1);
      for (let k = 0; k < nfft; k++) {
        const idx = start + k;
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

    const dynRange = 56.0;
    const imgData = g.createImageData(plotW, SPEC_H);
    const px = imgData.data;
    for (let x = 0; x < plotW; x++) {
      const col = Math.min(nCols - 1, Math.floor((x / plotW) * nCols));
      const base = col * (maxBin + 1);
      for (let y = 0; y < SPEC_H; y++) {
        const bin = Math.min(maxBin, Math.floor(((SPEC_H - 1 - y) / Math.max(1, SPEC_H - 1)) * maxBin));
        const v = Math.max(0, Math.min(1, (dbGrid[base + bin] - (maxDb - dynRange)) / dynRange));
        const shade = Math.round(255 * (1 - v * 0.92));
        const pIdx = (y * plotW + x) * 4;
        px[pIdx] = shade;
        px[pIdx + 1] = shade;
        px[pIdx + 2] = Math.min(255, shade + 6);
        px[pIdx + 3] = 255;
      }
    }
    g.putImageData(imgData, PAD_L, SPEC_Y);

    // 2. Oscillogram
    g.fillStyle = "#f8fafc";
    g.fillRect(PAD_L, 0, plotW, WAVE_H);
    let peak = 1e-4;
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    g.strokeStyle = "#1e293b";
    g.lineWidth = 1;
    g.beginPath();
    const midY = WAVE_H / 2;
    for (let x = 0; x < plotW; x++) {
      const i0 = Math.floor((x / plotW) * segLen);
      const i1 = Math.max(i0 + 1, Math.floor(((x + 1) / plotW) * segLen));
      let mn = 1, mx = -1;
      for (let i = i0; i < i1 && i < ch.length; i++) {
        if (ch[i] < mn) mn = ch[i];
        if (ch[i] > mx) mx = ch[i];
      }
      g.moveTo(PAD_L + x + 0.5, midY - (mx / peak) * (midY - 4));
      g.lineTo(PAD_L + x + 0.5, midY - (mn / peak) * (midY - 4));
    }
    g.stroke();

    // Focus span highlight on spectrogram
    const fx0 = PAD_L + (ex.focus_start / ex.dur) * plotW;
    const fx1 = PAD_L + (ex.focus_end / ex.dur) * plotW;
    if (ex.focus_end - ex.focus_start < ex.dur - 0.15) {
      g.fillStyle = "rgba(245, 158, 11, 0.12)";
      g.fillRect(fx0, 0, fx1 - fx0, SPEC_Y + SPEC_H);
      g.strokeStyle = "rgba(217, 119, 6, 0.55)";
      g.lineWidth = 1;
      g.strokeRect(fx0, 0.5, fx1 - fx0, SPEC_Y + SPEC_H - 1);
    }

    // Frequency axis labels
    g.font = "10px ui-monospace, Menlo, monospace";
    g.fillStyle = "#475569";
    g.textAlign = "right";
    for (const khz of [2, 4, 6]) {
      const frac = (khz * 1000) / maxFreq;
      const y = SPEC_Y + SPEC_H * (1 - frac);
      g.strokeStyle = "rgba(148, 163, 184, 0.35)";
      g.beginPath(); g.moveTo(PAD_L, y); g.lineTo(PAD_L + plotW, y); g.stroke();
      g.fillText(`${khz}k`, PAD_L - 4, y + 3);
    }
    g.fillText("Wav", PAD_L - 4, 22);

    // Time divider strip
    g.fillStyle = "#f1f5f9";
    g.fillRect(0, AXIS_Y, W, 18);
    g.strokeStyle = "#cbd5e1";
    g.beginPath(); g.moveTo(PAD_L, AXIS_Y); g.lineTo(PAD_L + plotW, AXIS_Y); g.stroke();
    g.beginPath(); g.moveTo(PAD_L, AXIS_Y + 18); g.lineTo(PAD_L + plotW, AXIS_Y + 18); g.stroke();
    g.fillStyle = "#475569";
    g.textAlign = "center";
    const step = ex.dur <= 1.8 ? 0.25 : ex.dur <= 3.5 ? 0.5 : 1.0;
    for (let t = 0; t <= ex.dur + 1e-4; t += step) {
      const x = PAD_L + (t / ex.dur) * plotW;
      if (x > PAD_L + plotW + 2) continue;
      g.fillText(`${t.toFixed(t % 1 === 0 ? 1 : 2)}s`, Math.min(W - 18, Math.max(PAD_L + 10, x)), AXIS_Y + 13);
    }

    return off;
  }

  function drawCanvas(buf, ex, playheadSec = null) {
    const canvas = $("dbCanvas");
    const ctx = canvas.getContext("2d");
    const W = canvas.width;
    const H = canvas.height;
    const plotW = W - PAD_L - PAD_R;

    if (buf && state.specCacheId !== ex.id) {
      state.specCanvas = buildStaticSpecCanvas(buf, ex, W, H);
      state.specCacheId = ex.id;
    }

    ctx.clearRect(0, 0, W, H);
    if (state.specCanvas) {
      ctx.drawImage(state.specCanvas, 0, 0);
    } else {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);
    }

    // Clear Panel B (probability trace + symbol lane)
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, PROB_TOP, W, H - PROB_TOP);

    // Light gridlines for probability 0..1
    ctx.font = "10px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    for (const val of [0, 0.25, 0.5, 0.75, 1.0]) {
      const y = PLOT_Y + PLOT_H * (1 - val);
      ctx.strokeStyle = val === 0.5 ? "#cbd5e1" : "#f1f5f9";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(PAD_L, y); ctx.lineTo(PAD_L + plotW, y); ctx.stroke();
      ctx.fillStyle = "#64748b";
      ctx.fillText(val.toFixed(2), PAD_L - 4, y + 3);
    }

    const frames = ex.frames;
    const n = frames.n_frames;
    const pNb = frames.p_nb;
    const p1 = frames.p1;
    const xOfFrame = (t) => PAD_L + ((t + 0.5) / n) * plotW;
    const yOfProb = (p) => PLOT_Y + PLOT_H * (1 - Math.max(0, Math.min(1, p)));

    // 1. Shaded amber band between P(non-blank) and P(top1): visually represents split probability mass!
    ctx.fillStyle = "rgba(245, 158, 11, 0.28)";
    ctx.beginPath();
    for (let t = 0; t < n; t++) {
      const x = xOfFrame(t);
      const y = yOfProb(pNb[t]);
      if (t === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    for (let t = n - 1; t >= 0; t--) {
      ctx.lineTo(xOfFrame(t), yOfProb(p1[t]));
    }
    ctx.closePath();
    ctx.fill();

    // 2. Soft blue fill under P(top1)
    ctx.fillStyle = "rgba(37, 99, 235, 0.11)";
    ctx.beginPath();
    ctx.moveTo(xOfFrame(0), yOfProb(0));
    for (let t = 0; t < n; t++) ctx.lineTo(xOfFrame(t), yOfProb(p1[t]));
    ctx.lineTo(xOfFrame(n - 1), yOfProb(0));
    ctx.closePath();
    ctx.fill();

    // 3. P(top1) stroke
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let t = 0; t < n; t++) {
      const x = xOfFrame(t), y = yOfProb(p1[t]);
      if (t === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 4. P(non-blank) stroke
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    for (let t = 0; t < n; t++) {
      const x = xOfFrame(t), y = yOfProb(pNb[t]);
      if (t === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 5. Amber markers on split-mass blank-dominated frames (P(non-blank) > 0.50 yet P(top1) <= P(blank))
    for (const t of ex.split_frames) {
      const x = xOfFrame(t);
      const y = yOfProb(pNb[t]);
      ctx.fillStyle = "#d97706";
      ctx.beginPath();
      ctx.arc(x, y, 3.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 6. Adaptive threshold line (green dashed)
    const yAdap = yOfProb(ex.tau_u);
    ctx.save();
    ctx.strokeStyle = "#16a34a";
    ctx.lineWidth = 1.4;
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(PAD_L, yAdap); ctx.lineTo(PAD_L + plotW, yAdap); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = "#15803d";
    ctx.font = "bold 10px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.fillText(`τ_u=${ex.tau_u.toFixed(2)}`, PAD_L + plotW - 3, yAdap - 3);

    // 7. Live threshold line (orange solid, only when in marginal mode)
    if (state.liveMode === "marginal") {
      const yLive = yOfProb(state.liveTau);
      ctx.strokeStyle = "#ea580c";
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(PAD_L, yLive); ctx.lineTo(PAD_L + plotW, yLive); ctx.stroke();
      ctx.fillStyle = "#c2410c";
      ctx.font = "bold 10.5px ui-monospace, Menlo, monospace";
      ctx.textAlign = "left";
      ctx.fillText(`live τ=${state.liveTau.toFixed(2)}`, PAD_L + 4, Math.max(PLOT_Y + 11, yLive - 4));
    } else {
      ctx.fillStyle = "#b91c1c";
      ctx.font = "bold 10.5px ui-monospace, Menlo, monospace";
      ctx.textAlign = "left";
      ctx.fillText("Greedy argmax: emits only when blue P(top1) > 1 - black P(non-blank)", PAD_L + 4, PLOT_Y + 12);
    }

    // 8. Emitted IPA symbols along the symbol lane at top of Panel B
    const liveDec = decodeFrames(frames, state.liveMode, state.liveTau);
    ctx.textAlign = "center";
    ctx.font = 'bold 12px "Charis SIL", "Gentium Plus", "Noto Sans", sans-serif';
    let lastLabelX = -999;
    let laneToggle = 0;
    for (const ev of liveDec.events) {
      const x = xOfFrame(ev.fPeak);
      const isNew = !ev.wasGreedy;
      // Subtle vertical stem from peak to symbol lane
      ctx.strokeStyle = isNew ? "rgba(22, 163, 74, 0.45)" : "rgba(148, 163, 184, 0.35)";
      ctx.lineWidth = isNew ? 1.4 : 1;
      ctx.beginPath();
      ctx.moveTo(x, PLOT_Y - 2);
      ctx.lineTo(x, yOfProb(ev.peakPnb));
      ctx.stroke();

      if (x - lastLabelX < 13) laneToggle = 1 - laneToggle;
      else laneToggle = 0;
      const ySym = PROB_TOP + (laneToggle ? 20 : 12);
      ctx.fillStyle = isNew ? "#15803d" : "#0f172a";
      ctx.fillText(ev.sym, x, ySym);
      lastLabelX = x;
    }

    // 9. Hover crosshair
    if (state.hoverFrame !== null && state.hoverFrame >= 0 && state.hoverFrame < n) {
      const hx = xOfFrame(state.hoverFrame);
      ctx.strokeStyle = "rgba(71, 85, 105, 0.7)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, PLOT_Y + PLOT_H);
      ctx.stroke();
    }

    // 10. Active playhead
    if (playheadSec !== null && playheadSec >= 0 && playheadSec <= ex.dur) {
      const px = PAD_L + (playheadSec / ex.dur) * plotW;
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, PLOT_Y + PLOT_H);
      ctx.stroke();
    }

    // Border frame for Panel B
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.strokeRect(PAD_L, PLOT_Y, plotW, PLOT_H);
  }

  // ---------- UI Renderers ----------

  function renderBenchmarks() {
    const grid = $("benchGrid");
    grid.innerHTML = "";
    const table = state.data.benchmarks[state.benchMode];
    $("benchGreedyBtn").classList.toggle("active", state.benchMode === "greedy");
    $("benchRegBtn").classList.toggle("active", state.benchMode === "reg:32:1.0:0.675");

    const maxErr = 13.0;
    for (const item of BENCH_ORDER) {
      const m = table[item.key];
      if (!m) continue;
      const card = document.createElement("div");
      card.className = "db-bench-card" + (item.english ? " english" : "");
      const delW = Math.min(100, (m.Del / maxErr) * 100);
      const insW = Math.min(100, (m.Ins / maxErr) * 100);
      const subW = Math.min(100, (m.Sub / maxErr) * 100);
      const lenStr = m.len_ratio !== undefined ? `Len ${m.len_ratio.toFixed(3)}×` : "Macro average";
      const ratioStr = m.Ins > 0 ? `Del/Ins ${(m.Del / m.Ins).toFixed(1)}×` : "";
      card.innerHTML = `
        <div class="db-bench-name">
          <span>${escHtml(item.name)}</span>
          <span class="db-bench-pfer">${m.PFER.toFixed(2)}</span>
        </div>
        <div class="db-bar-row"><span>Del</span><div class="db-bar-track"><div class="db-bar-fill del" style="width:${delW}%"></div></div><span>${m.Del.toFixed(2)}</span></div>
        <div class="db-bar-row"><span>Ins</span><div class="db-bar-track"><div class="db-bar-fill ins" style="width:${insW}%"></div></div><span>${m.Ins.toFixed(2)}</span></div>
        <div class="db-bar-row"><span>Sub</span><div class="db-bar-track"><div class="db-bar-fill sub" style="width:${subW}%"></div></div><span>${m.Sub.toFixed(2)}</span></div>
        <div class="db-bench-len"><span>${lenStr}</span><span>${ratioStr}</span></div>
      `;
      grid.appendChild(card);
    }
  }

  function renderSidebar() {
    const fRow = $("filterRow");
    fRow.innerHTML = "";
    for (const cat of state.data.categories) {
      const cnt = cat.id === "all"
        ? state.data.examples.length
        : state.data.examples.filter((e) => e.category === cat.id).length;
      const b = document.createElement("button");
      b.className = "db-filter-btn" + (state.filterCat === cat.id ? " active" : "");
      b.textContent = `${cat.label} (${cnt})`;
      b.onclick = () => {
        state.filterCat = cat.id;
        updateVisibleIndices();
        if (!state.visibleIndices.includes(state.currentIdx) && state.visibleIndices.length > 0) {
          selectExample(state.visibleIndices[0]);
        } else {
          renderSidebar();
        }
      };
      fRow.appendChild(b);
    }

    const list = $("exampleList");
    list.innerHTML = "";
    $("exCountBadge").textContent = `${state.visibleIndices.length} clips`;
    for (const idx of state.visibleIndices) {
      const ex = state.data.examples[idx];
      const mg = ex.metrics_greedy;
      const mr = ex.metrics_reg;
      const btn = document.createElement("button");
      btn.className = "db-ex-btn" + (idx === state.currentIdx ? " current" : "");
      const delta = (mr.pfer - mg.pfer).toFixed(1);
      const deltaStr = Number(delta) < 0 ? `${delta} PFER` : (Number(delta) === 0 ? "unchanged" : `+${delta}`);
      btn.innerHTML = `
        <div class="db-ex-top">
          <span>${escHtml(ex.id.toUpperCase())} · ${escHtml(ex.lang)}</span>
          <span class="cat-tag ${escHtml(ex.category)}">${escHtml(CAT_LABELS[ex.category] || ex.category)}</span>
        </div>
        <div class="db-ex-sub">
          <span>${escHtml(ex.corpus)} · Del ${mg.dl.toFixed(0)}% → ${mr.dl.toFixed(0)}%</span>
          <span>${deltaStr}</span>
        </div>
      `;
      btn.onclick = () => selectExample(idx);
      list.appendChild(btn);
    }
  }

  function updateVisibleIndices() {
    state.visibleIndices = [];
    state.data.examples.forEach((ex, i) => {
      if (state.filterCat === "all" || ex.category === state.filterCat) {
        state.visibleIndices.push(i);
      }
    });
  }

  function renderAlignmentTokens(align, greedyDelSet, markRecovered) {
    return align.ops.map((o) => {
      if (o.op === "del") {
        return `<span class="tok del" title="Deleted reference [${escHtml(o.ref)}]">∅</span>`;
      }
      if (o.op === "ins") {
        return `<span class="tok ins" title="Inserted [${escHtml(o.hyp)}]">${escHtml(o.hyp)}</span>`;
      }
      const isRec = markRecovered && greedyDelSet && greedyDelSet.has(o.rIdx);
      if (isRec) {
        return `<span class="tok rec" title="Recovered over greedy (reference [${escHtml(o.ref)}])">${escHtml(o.hyp)}</span>`;
      }
      if (o.op === "sub") {
        return `<span class="tok sub" title="Substituted for [${escHtml(o.ref)}]">${escHtml(o.hyp)}</span>`;
      }
      return `<span class="tok ok" title="Matched [${escHtml(o.ref)}]">${escHtml(o.hyp)}</span>`;
    }).join("");
  }

  function renderLiveOutputs() {
    const ex = state.data.examples[state.currentIdx];
    const mg = ex.metrics_greedy;
    const mr = ex.metrics_reg;

    const liveDec = decodeFrames(ex.frames, state.liveMode, state.liveTau);
    const grdAlign = alignSeqs(ex.ref_segs, ex.greedy_segs);
    const regAlign = alignSeqs(ex.ref_segs, ex.reg_segs);
    const liveAlign = alignSeqs(ex.ref_segs, liveDec.segs);

    // Preset highlight states
    const isGreedy = state.liveMode === "greedy";
    const isMarg50 = state.liveMode === "marginal" && Math.abs(state.liveTau - 0.50) < 0.005;
    const isAdap = state.liveMode === "marginal" && Math.abs(state.liveTau - ex.tau_u) < 0.006;
    const isLow = state.liveMode === "marginal" && Math.abs(state.liveTau - 0.20) < 0.005;
    $("presetGreedy").classList.toggle("preset-on", isGreedy);
    $("presetMarg50").classList.toggle("preset-on", isMarg50);
    $("presetAdaptive").classList.toggle("preset-on", isAdap);
    $("presetLow").classList.toggle("preset-on", isLow);

    $("tauReadout").textContent = isGreedy
      ? "Greedy argmax"
      : `Marginal τ = ${isAdap ? ex.tau_u.toFixed(3) : state.liveTau.toFixed(2)}`;

    // Metric cards
    const liveLenRatio = ex.ref_segs.length > 0 ? (liveDec.segs.length / ex.ref_segs.length).toFixed(2) : "1.00";
    $("metricGrid").innerHTML = `
      <div class="db-metric-card">
        <div class="db-metric-k">Greedy CTC</div>
        <div class="db-metric-v">PFER ${mg.pfer.toFixed(1)} · Del ${mg.dl.toFixed(1)}%</div>
      </div>
      <div class="db-metric-card">
        <div class="db-metric-k">Adaptive (τ_u = ${ex.tau_u.toFixed(2)})</div>
        <div class="db-metric-v" style="color:var(--green);">PFER ${mr.pfer.toFixed(1)} · Del ${mr.dl.toFixed(1)}%</div>
      </div>
      <div class="db-metric-card">
        <div class="db-metric-k">Length vs Reference</div>
        <div class="db-metric-v">${mg.nh} → ${mr.nh} / ${mg.nr} (${liveLenRatio}× live)</div>
      </div>
      <div class="db-metric-card">
        <div class="db-metric-k">Live Alignment (Unit)</div>
        <div class="db-metric-v">Del ${liveAlign.nDel} · Ins ${liveAlign.nIns} · Sub ${liveAlign.nSub}</div>
      </div>
    `;

    // Aligned transcript comparison rows
    const refHtml = ex.ref_segs.map((s) => `<span class="tok ref">${escHtml(s)}</span>`).join("");
    const grdHtml = renderAlignmentTokens(grdAlign, null, false);
    const regHtml = renderAlignmentTokens(regAlign, grdAlign.deletedRefIndices, true);
    const liveHtml = renderAlignmentTokens(liveAlign, grdAlign.deletedRefIndices, true);
    const liveLabel = isGreedy ? "Live (Greedy)" : `Live (τ = ${state.liveTau.toFixed(2)})`;

    $("alignRows").innerHTML = `
      <div class="db-align-row">
        <div class="db-row-label">Reference IPA<span class="db-row-sub">${ex.ref_segs.length} segments</span></div>
        <div class="db-tok-strip">${refHtml}</div>
      </div>
      <div class="db-align-row">
        <div class="db-row-label">Greedy CTC<span class="db-row-sub">${ex.greedy_segs.length} segs · Del ${mg.dl.toFixed(1)}% · Ins ${mg.ins.toFixed(1)}%</span></div>
        <div class="db-tok-strip">${grdHtml}</div>
      </div>
      <div class="db-align-row">
        <div class="db-row-label">Adaptive (τ_u=${ex.tau_u.toFixed(2)})<span class="db-row-sub">${ex.reg_segs.length} segs · Del ${mr.dl.toFixed(1)}% · Ins ${mr.ins.toFixed(1)}%</span></div>
        <div class="db-tok-strip">${regHtml}</div>
      </div>
      <div class="db-align-row">
        <div class="db-row-label" style="color:#c2410c;">${escHtml(liveLabel)}<span class="db-row-sub">${liveDec.segs.length} segs · Del ${liveAlign.nDel} · Ins ${liveAlign.nIns}</span></div>
        <div class="db-tok-strip">${liveHtml}</div>
      </div>
    `;

    // Redraw probability plot + emitted symbols
    const cached = state.bufferCache.get(ex.audio);
    drawCanvas(cached ? cached.buf : null, ex, null);
  }

  function updateHoverReadout(frameIdx) {
    const ex = state.data.examples[state.currentIdx];
    const bar = $("hoverBar");
    if (frameIdx === null || frameIdx < 0 || frameIdx >= ex.frames.n_frames) {
      bar.innerHTML = "<span>Move the cursor across the spectrogram or probability plot to inspect any 20 ms frame.</span>";
      return;
    }
    const f = ex.frames;
    const t = (frameIdx + 0.5) * f.hop_sec;
    const pNb = f.p_nb[frameIdx];
    const pb = 1.0 - pNb;
    const p1 = f.p1[frameIdx];
    const p2 = f.p2[frameIdx];
    const s1 = f.s1[frameIdx];
    const s2 = f.s2[frameIdx];
    const grdOut = p1 > pb ? `[${s1}]` : "blank";
    const adapOut = pNb > ex.tau_u ? `[${s1}]` : "blank";
    const splitBadge = (pNb > 0.50 && p1 <= pb)
      ? '<span class="cat-tag split_mass">Split-mass blank dominance</span>'
      : "";
    bar.innerHTML = `
      <span><strong>t = ${t.toFixed(2)} s</strong> (frame ${frameIdx + 1}/${f.n_frames})</span>
      <span>P(blank) = <strong>${pb.toFixed(2)}</strong> · P(non-blank) = <strong>${pNb.toFixed(2)}</strong></span>
      <span>Top 1: <strong>[${escHtml(s1)}]</strong> (${p1.toFixed(2)}) · Top 2: <strong>[${escHtml(s2)}]</strong> (${p2.toFixed(2)})</span>
      <span>Greedy → <strong>${escHtml(grdOut)}</strong> · Adaptive → <strong>${escHtml(adapOut)}</strong></span>
      ${splitBadge}
    `;
  }

  async function selectExample(idx) {
    stopPlayback();
    state.currentIdx = idx;
    state.hoverFrame = null;
    const ex = state.data.examples[idx];

    // Default live slider to exact Adaptive tau_u when opening an example
    state.liveMode = "marginal";
    state.liveTau = ex.tau_u;
    $("tauSlider").value = ex.tau_u.toFixed(2);
    $("presetAdaptive").textContent = `Adaptive reg:32:1.0:0.675 (τ_u = ${ex.tau_u.toFixed(3)})`;

    if (window.location.hash !== `#${ex.id}`) {
      history.replaceState(null, "", `#${ex.id}`);
    }

    $("exLangPill").textContent = `${ex.lang}`;
    $("exCorpusPill").textContent = `${ex.corpus} · ${ex.id.toUpperCase()}`;
    const catPill = $("exCatPill");
    catPill.textContent = CAT_LABELS[ex.category] || ex.category;
    catPill.className = "cat-tag " + ex.category;
    $("exDurPill").textContent = `${ex.dur.toFixed(2)} s`;
    $("exTauPill").textContent = `u = ${ex.u.toFixed(3)} · τ_u = ${ex.tau_u.toFixed(3)}`;

    $("exHeadline").textContent = ex.headline;
    $("exSummary").textContent = ex.summary;

    if (ex.ortho) {
      $("orthoWrap").classList.remove("hidden");
      $("exOrtho").textContent = ex.ortho;
    } else {
      $("orthoWrap").classList.add("hidden");
    }

    $("licenseBox").innerHTML = `
      <strong>Recording source and license</strong>
      &nbsp;·&nbsp; ${escHtml(ex.credit)}
      &nbsp;·&nbsp; <a href="${escHtml(ex.license_url)}" target="_blank" rel="noopener noreferrer">${escHtml(ex.license_name)}</a>
      &nbsp;·&nbsp; <a href="${escHtml(ex.source_url)}" target="_blank" rel="noopener noreferrer">Archive link</a>
      &nbsp;·&nbsp; Clip ID <code>${escHtml(ex.uid)}</code>
    `;

    const visPos = state.visibleIndices.indexOf(idx);
    $("exPrevBtn").disabled = visPos <= 0;
    $("exNextBtn").disabled = visPos < 0 || visPos >= state.visibleIndices.length - 1;

    renderSidebar();
    updateHoverReadout(null);
    renderLiveOutputs();

    $("dbAudioStatus").textContent = "Loading lossless WAV…";
    try {
      const entry = await loadAudioEntry(ex.audio);
      if (state.data.examples[state.currentIdx].id === ex.id) {
        drawCanvas(entry.buf, ex, null);
        $("dbAudioStatus").textContent = `Loaded ${ex.audio} (16 kHz lossless mono WAV)`;
      }
    } catch (e) {
      $("dbAudioStatus").textContent = "Failed to load audio: " + e.message;
    }
  }

  // ---------- Event Wiring ----------

  function bindEvents() {
    $("benchGreedyBtn").onclick = () => { state.benchMode = "greedy"; renderBenchmarks(); };
    $("benchRegBtn").onclick = () => { state.benchMode = "reg:32:1.0:0.675"; renderBenchmarks(); };

    $("playFullBtn").onclick = () => playClip("full");
    $("playFocusBtn").onclick = () => playClip("focus");
    $("stopBtn").onclick = () => {
      stopPlayback();
      const ex = state.data.examples[state.currentIdx];
      const cached = state.bufferCache.get(ex.audio);
      drawCanvas(cached ? cached.buf : null, ex, null);
    };
    $("slowBtn").onclick = () => {
      state.slowMode = !state.slowMode;
      $("slowBtn").classList.toggle("active", state.slowMode);
      showToast(state.slowMode ? "0.5× slow playback enabled (pitch preserved)" : "Normal 1.0× playback enabled");
    };

    $("tauSlider").oninput = (ev) => {
      state.liveMode = "marginal";
      state.liveTau = parseFloat(ev.target.value);
      renderLiveOutputs();
    };
    $("presetGreedy").onclick = () => {
      state.liveMode = "greedy";
      renderLiveOutputs();
    };
    $("presetMarg50").onclick = () => {
      state.liveMode = "marginal";
      state.liveTau = 0.50;
      $("tauSlider").value = "0.50";
      renderLiveOutputs();
    };
    $("presetAdaptive").onclick = () => {
      const ex = state.data.examples[state.currentIdx];
      state.liveMode = "marginal";
      state.liveTau = ex.tau_u;
      $("tauSlider").value = ex.tau_u.toFixed(2);
      renderLiveOutputs();
    };
    $("presetLow").onclick = () => {
      state.liveMode = "marginal";
      state.liveTau = 0.20;
      $("tauSlider").value = "0.20";
      renderLiveOutputs();
    };

    $("exPrevBtn").onclick = () => {
      const pos = state.visibleIndices.indexOf(state.currentIdx);
      if (pos > 0) selectExample(state.visibleIndices[pos - 1]);
    };
    $("exNextBtn").onclick = () => {
      const pos = state.visibleIndices.indexOf(state.currentIdx);
      if (pos >= 0 && pos < state.visibleIndices.length - 1) selectExample(state.visibleIndices[pos + 1]);
    };

    $("copyLinkBtn").onclick = async () => {
      try {
        await navigator.clipboard.writeText(window.location.href);
        showToast("Copied link to this example");
      } catch (_) {
        showToast(window.location.href);
      }
    };

    // Canvas hover & click-to-scrub
    const canvas = $("dbCanvas");
    function frameFromEvent(ev) {
      const rect = canvas.getBoundingClientRect();
      const xCanvas = ((ev.clientX - rect.left) / rect.width) * canvas.width;
      const plotW = canvas.width - PAD_L - PAD_R;
      const frac = Math.max(0, Math.min(1, (xCanvas - PAD_L) / plotW));
      const ex = state.data.examples[state.currentIdx];
      const fIdx = Math.min(ex.frames.n_frames - 1, Math.max(0, Math.floor(frac * ex.frames.n_frames)));
      return { frac, fIdx };
    }
    canvas.addEventListener("mousemove", (ev) => {
      if (!state.data) return;
      const { fIdx } = frameFromEvent(ev);
      if (state.hoverFrame !== fIdx) {
        state.hoverFrame = fIdx;
        updateHoverReadout(fIdx);
        const ex = state.data.examples[state.currentIdx];
        const cached = state.bufferCache.get(ex.audio);
        drawCanvas(cached ? cached.buf : null, ex, null);
      }
    });
    canvas.addEventListener("mouseleave", () => {
      if (!state.data) return;
      state.hoverFrame = null;
      updateHoverReadout(null);
      const ex = state.data.examples[state.currentIdx];
      const cached = state.bufferCache.get(ex.audio);
      drawCanvas(cached ? cached.buf : null, ex, null);
    });
    canvas.addEventListener("click", (ev) => {
      if (!state.data) return;
      const { frac } = frameFromEvent(ev);
      const ex = state.data.examples[state.currentIdx];
      playClip("full", frac * ex.dur);
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (ev) => {
      if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
      if (ev.code === "Space") { ev.preventDefault(); playClip("full"); }
      else if (ev.key === "h" || ev.key === "H") { playClip("focus"); }
      else if (ev.key === "s" || ev.key === "S") { $("slowBtn").click(); }
      else if (ev.key === "ArrowLeft") { $("exPrevBtn").click(); }
      else if (ev.key === "ArrowRight") { $("exNextBtn").click(); }
    });
  }

  async function init() {
    bindEvents();
    const resp = await fetch("deletion_bias_data.json");
    if (!resp.ok) throw new Error(`HTTP ${resp.status} loading deletion_bias_data.json`);
    state.data = await resp.json();
    renderBenchmarks();
    updateVisibleIndices();

    // Respect URL hash (#db01..#db14) for direct example sharing
    const hashId = (window.location.hash || "").replace(/^#/, "").trim();
    const startIdx = hashId
      ? Math.max(0, state.data.examples.findIndex((e) => e.id === hashId))
      : 0;
    selectExample(startIdx);
  }

  init().catch((err) => {
    console.error(err);
    $("exHeadline").textContent = "Failed to load data";
    $("exSummary").textContent = err.message;
  });
})();

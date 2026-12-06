"use strict";

const $ = id => document.getElementById(id);
const volumes = [
  ["compulsory-1", "必修第一册"],
  ["compulsory-2", "必修第二册"],
  ["compulsory-3", "必修第三册"],
  ["optional-1", "选择性必修第一册"],
  ["optional-2", "选择性必修第二册"],
  ["optional-3", "选择性必修第三册"],
  ["optional-4", "选择性必修第四册"],
].map(([id, title]) => ({ id: "pep2019-" + id, title }));
const storageKey = "classroom-reading-settings";
const knownBooks = new Set(volumes.map(b => b.id));
const syllableMap = new Map(Object.entries(globalThis.pepReadingSyllables || {}));
for (const [word, display] of [["shelter", "shel ter"], ["rescue", "res cue"], ["confident", "con fi dent"]]) {
  syllableMap.set(word, display);
}

function displaySyllables(text) {
  return text.replace(/\p{L}+(?:['’]\p{L}+)*/gu, token => {
    if (/^[A-Z]{2,}$/.test(token)) return token;
    const key = token.toLowerCase().replaceAll("’", "'");
    const pieces = syllableMap.get(key)?.split(" ");
    if (!pieces || pieces.join("") !== key) return token;
    let offset = 0;
    return pieces.map(piece => {
      const result = token.slice(offset, offset + piece.length);
      offset += piece.length;
      return result;
    }).join(" ");
  });
}
const textbook = {};
let bookId, unitId, threshold = 35;
let stream, context, analyser, samples, session, controller;
let pendingStart;

function cleanString(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function validateBook(book) {
  if (!book || !knownBooks.has(book.id) || !Array.isArray(book.units) || !book.units.length || book.units.length > 25) {
    throw Error("词表需要使用人教版高中 2019 的分册 ID，并包含 units。");
  }
  const ids = new Set();
  const units = book.units.map(unit => {
    const id = cleanString(unit?.id, 100);
    const title = cleanString(unit?.title, 120);
    if (!id || !title || ids.has(id) || !Array.isArray(unit.words) || !unit.words.length || unit.words.length > 600) {
      throw Error("单元需要唯一 ID、标题及非空单词列表。");
    }
    ids.add(id);
    const words = unit.words.map(word => {
      const en = cleanString(word?.en, 150);
      const zh = cleanString(word?.zh, 500);
      if (!en || !zh) throw Error("每条单词至少需要 en 和 zh。");
      return { en, zh, phonetic: cleanString(word.phonetic, 250) };
    });
    return { id, title, words };
  });
  return {
    ...volumes.find(b => b.id === book.id),
    units,
  };
}

if (Array.isArray(globalThis.pepTextbookVocabulary)) {
  for (const book of globalThis.pepTextbookVocabulary) {
    try { textbook[book.id] = validateBook(book); } catch { /* Keep other volumes available if a file is invalid. */ }
  }
}
bookId = volumes.find(v => textbook[v.id])?.id;
try {
  const saved = JSON.parse(localStorage.getItem(storageKey) || localStorage.getItem("classroom-reading-v1") || "{}");
  threshold = Number.isFinite(saved.threshold) ? Math.max(5, Math.min(95, saved.threshold)) : 35;
  if (knownBooks.has(saved.bookId) && textbook[saved.bookId]) {
    bookId = saved.bookId;
    unitId = typeof saved.unitId === "string" ? saved.unitId : undefined;
  }
} catch { /* Storage may be unavailable in private mode. */ }

function save() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ threshold, bookId, unitId }));
  } catch { /* Continue without persistence. */ }
}
function selectedBook() { return textbook[bookId]; }
function selectedUnit() { return selectedBook()?.units.find(u => u.id === unitId); }

function choices(id, entries, selected, change) {
  const list = $(id);
  const restore = list.contains(document.activeElement);
  list.replaceChildren(...entries.map(({ id, title, available = true }) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "option";
    b.disabled = !available || !!pendingStart;
    b.setAttribute("aria-pressed", String(id === selected));
    b.append(title);
    b.addEventListener("click", () => { change(id); });
    return b;
  }));
  if (restore) list.querySelector('[aria-pressed="true"]')?.focus();
}

function renderSetup() {
  choices("books", volumes.map(v => ({ ...v, available: !!textbook[v.id] })), bookId, id => {
    if (id === bookId) return;
    bookId = id;
    unitId = selectedBook()?.units[0]?.id || "";
    $("start-message").textContent = "";
    save();
    renderSetup();
  });
  const units = selectedBook()?.units || [];
  if (!units.some(u => u.id === unitId)) unitId = units[0]?.id || "";
  choices("units", units, unitId, id => {
    if (id === unitId) return;
    unitId = id;
    $("start-message").textContent = "";
    save();
    renderSetup();
  });
  $("start").disabled = !!pendingStart || !selectedUnit();
  if (!bookId) $("start-message").textContent = "教材词表未加载，请刷新页面。";
}

function screen(id) {
  for (const name of ["setup", "practice", "result"]) $(name).hidden = name !== id;
  $(id).querySelector("h1").focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function updateThreshold() {
  $("threshold").value = threshold;
  $("threshold-value").value = threshold;
  $("marker").style.left = threshold + "%";
}
$("threshold").addEventListener("input", event => {
  threshold = Number(event.target.value);
  updateThreshold();
  save();
});
function setMeter(value) { $("fill").style.width = value.toFixed(1) + "%"; }
function phase(name, label, symbol, guidance) {
  $("card").dataset.phase = name;
  $("phase").textContent = label;
  $("signal").textContent = symbol;
  $("guidance").textContent = guidance;
}

function resetAudio() {
  controller?.abort();
  controller = null;
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  if (context && context.state !== "closed") void context.close().catch(() => {});
  context = analyser = samples = null;
}

function errorText(error) {
  if (["NotAllowedError", "PermissionDeniedError"].includes(error.name)) return "麦克风未授权。请在浏览器地址栏允许麦克风，再点开始。";
  if (error.name === "NotFoundError") return "没找到麦克风，请检查教室设备的音频输入。";
  if (error.name === "NotReadableError") return "无法读取麦克风，请检查设备是否被占用。";
  return error.message || "设备未就绪，请重试。";
}

async function start(snapshot) {
  if (pendingStart || !snapshot?.words.length) return;
  const message = $($("result").hidden ? "start-message" : "result-message");
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.speechSynthesis) {
    message.textContent = "请用 Chrome 或 Edge 打开本机网页，并允许麦克风。";
    return;
  }
  const attempt = pendingStart = {};
  $("again").disabled = $("back").disabled = true;
  message.textContent = "正在连接麦克风…";
  renderSetup();
  try {
    context = new AudioContext();
    const opening = context.resume().then(() => null, error => error);
    const input = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, autoGainControl: false, noiseSuppression: false },
    });
    if (pendingStart !== attempt) {
      input.getTracks().forEach(track => track.stop());
      return;
    }
    stream = input;
    if (document.hidden) throw Error("请返回早读页面后再开始。");
    const resumeError = await opening;
    if (pendingStart !== attempt) return;
    if (document.hidden) throw Error("请返回早读页面后再开始。");
    if (resumeError) throw resumeError;
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    samples = new Float32Array(analyser.fftSize);
    context.createMediaStreamSource(stream).connect(analyser);
    stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (stream !== input || $("practice").hidden) return;
      resetAudio();
      phase("error", "麦克风已断开", "", "请检查设备后重新开始。");
      setMeter(0);
      $("replay").disabled = true;
    });
    startSession(snapshot);
    message.textContent = "";
  } catch (e) {
    if (pendingStart === attempt) {
      resetAudio();
      message.textContent = errorText(e);
    }
  } finally {
    if (pendingStart === attempt) {
      pendingStart = null;
      $("again").disabled = $("back").disabled = false;
      renderSetup();
      if (message.textContent) (message.id === "result-message" ? $("again") : $("start")).focus();
    }
  }
}

function speak(text, signal) {
  return new Promise((resolve, reject) => {
    const synth = window.speechSynthesis;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "en-US";
    utterance.rate = 0.88;
    const english = synth.getVoices().filter(v => /^en(?:-|_|$)/i.test(v.lang));
    const voice = english.find(v => v.localService && /^en-US$/i.test(v.lang)) ||
      english.find(v => v.localService) || english.find(v => /^en-US$/i.test(v.lang)) || english[0];
    if (voice) utterance.voice = voice;
    const timer = setTimeout(() => {
      done(Error("领读未完成，请检查系统英语语音和扬声器。"));
      synth.cancel();
    }, 14000);
    const cancel = () => { done(signal.reason); synth.cancel(); };
    function done(error) {
      clearTimeout(timer);
      utterance.onend = utterance.onerror = null;
      signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve();
    }
    signal.addEventListener("abort", cancel, { once: true });
    utterance.onend = () => done();
    utterance.onerror = () => done(Error("无法播放英文。请检查浏览器或系统的英语语音，再重听本词。"));
    try { synth.speak(utterance); } catch (e) { done(e); }
  });
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", cancel, { once: true });
  });
}
function readLevel() {
  if (!analyser || context?.state !== "running" || !stream?.active) throw Error("麦克风暂停或断开，请检查后重试。");
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const x of samples) sum += x * x;
  const dbfs = 20 * Math.log10(Math.max(0.00001, Math.sqrt(sum / samples.length)));
  return Math.min(100, Math.max(0, (dbfs + 66) * 100 / 66));
}

function listen(signal) {
  const duration = 3000;
  const start = performance.now();
  phase("follow", "请跟读", "3", "");
  return new Promise((resolve, reject) => {
    let frame, last = start, shown = 3, level = 0, aboveLineMs = 0, previousThreshold = threshold;
    const cancel = () => done(signal.reason);
    function done(error, passed) {
      cancelAnimationFrame(frame);
      signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve(passed);
    }
    function tick(now) {
      const elapsed = now - start;
      const delta = Math.max(0, Math.min(35, now - last, duration - (last - start)));
      last = now;
      try {
        if (elapsed <= duration) {
          const input = readLevel();
          level = input > level ? input : level * 0.8 + input * 0.2;
          setMeter(level);
          // Use raw samples for scoring so the animated meter's decay cannot cause a pass.
          if (previousThreshold !== threshold) { aboveLineMs = 0; previousThreshold = threshold; }
          if (input >= threshold) aboveLineMs += delta;
        }
      } catch (e) { done(e); return; }
      if (elapsed >= duration) {
        // Require 120 ms total above the line within the 3-second window.
        done(null, previousThreshold === threshold && aboveLineMs >= 120);
        return;
      }
      const count = Math.ceil((duration - elapsed) / 1000);
      if (shown !== count) { shown = count; $("signal").textContent = count; }
      frame = requestAnimationFrame(tick);
    }
    signal.addEventListener("abort", cancel, { once: true });
    frame = requestAnimationFrame(tick);
  });
}

function startSession(snapshot) {
  session = { ...snapshot, index: 0, retries: 0, passedRounds: 0 };
  $("replay").disabled = false;
  $("session-title").textContent = snapshot.title;
  $("progress").max = snapshot.words.length;
  setProgress();
  updateThreshold();
  screen("practice");
  run();
}
function setProgress() {
  $("position").textContent = Math.min(session.index + 1, session.words.length) + " / " + session.words.length;
  $("progress").value = session.index;
}
async function run() {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  const current = session;
  try {
    if (document.hidden) {
      phase("error", "练习已暂停", "", "请将页面放到前台，再点「重听本词」。");
      return;
    }
    while (current.index < current.words.length && !signal.aborted) {
      const word = current.words[current.index];
      const shown = displaySyllables(word.en);
      $("english").textContent = shown;
      $("english-original").textContent = word.en;
      $("english").classList.toggle("long", word.en.length > 19 || shown.length > 22);
      $("phonetic").textContent = word.phonetic;
      $("phonetic").hidden = !word.phonetic;
      $("chinese").textContent = word.zh;
      setProgress();
      setMeter(0);
      phase("lead", "领读中", "", "");
      await speak(word.en, signal);
      await delay(230, signal); // Don't score loudspeaker echo during the example.
      const passed = await listen(signal);
      if (signal.aborted) return;
      if (passed) {
        current.passedRounds += 1;
        if (current.passedRounds < 2) continue;
        current.passedRounds = 0;
        current.index += 1;
        $("progress").value = current.index;
        $("replay").disabled = true;
        phase("pass", "音量达标", "✓", "");
        await delay(480, signal);
        $("replay").disabled = false;
      } else {
        current.retries += 1;
        phase("fail", "音量未达标", "↻", "");
        await delay(850, signal);
      }
    }
    if (!signal.aborted) finish();
  } catch (e) {
    if (!signal.aborted) {
      setMeter(0);
      phase("error", "练习已暂停", "", errorText(e));
    }
  }
}
function finish() {
  resetAudio();
  if (!session) return;
  const complete = session.index === session.words.length;
  $("result-title").textContent = complete ? "早读完成" : "练习已结束";
  document.querySelector(".result-mark").textContent = complete ? "✓" : "·";
  $("result-detail").textContent = session.title + " · 已通过 " + session.index + " / " + session.words.length + " 词 · 重试 " + session.retries + " 次";
  $("result-message").textContent = "";
  screen("result");
}

$("start").addEventListener("click", () => {
  const unit = selectedUnit();
  if (unit) void start({ title: selectedBook().title + " · " + unit.title, words: unit.words });
});
$("again").addEventListener("click", () => {
  if (session) void start({ title: session.title, words: session.words });
});
$("replay").addEventListener("click", () => {
  if (session && stream?.active && !document.hidden) void run();
});
$("stop").addEventListener("click", finish);
$("back").addEventListener("click", () => screen("setup"));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden || $("practice").hidden || !controller || controller.signal.aborted) return;
  if (session.index === session.words.length) { finish(); return; }
  controller.abort();
  $("replay").disabled = !stream?.active;
  setProgress();
  setMeter(0);
  phase("error", "练习已暂停", "", "点「重听本词」继续。");
});
window.addEventListener("pagehide", () => {
  pendingStart = null;
  resetAudio();
});
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  $("again").disabled = $("back").disabled = false;
  $("start-message").textContent = $("result-message").textContent = "";
  renderSetup();
  screen("setup");
});
renderSetup();
updateThreshold();

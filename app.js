/* @Author Bin */
"use strict";

const audio = document.querySelector("#audioPlayer");
const songInput = document.querySelector("#songInput");
const songName = document.querySelector("#songName");
const trackTitle = document.querySelector("#trackTitle");
const trackSubtitle = document.querySelector("#trackSubtitle");
const trackTime = document.querySelector("#trackTime");
const playButton = document.querySelector("#playButton");
const progressTrack = document.querySelector("#progressTrack");
const progressFill = document.querySelector("#progressFill");
const progressThumb = document.querySelector("#progressThumb");
const bpmRange = document.querySelector("#bpmRange");
const bpmValue = document.querySelector("#bpmValue");
const cueVisual = document.querySelector("#cueVisual");
const cueWord = document.querySelector("#cueWord");
const sessionStage = document.querySelector("#sessionStage");

// 记录音频文件地址，替换曲目后及时释放旧资源。
let currentAudioUrl = null;
// 记录上一次音节提示步点，按实际播放进度修正动画漂移。
let previousBeat = -1;
// 记录当前歌曲识别到的拍速，换歌后重新估算。
let detectedBpm = null;
// 记录用户手动设定的速度，零表示跟随自动识别结果。
let manualBpm = 0;
// 记录本轮练习的歌曲起始点和练习目标时长。
let sessionStartedAt = null;
let sessionLimit = 180;
// 记录节拍动画循环标识，页面离开播放状态后停止更新。
let animationFrame = 0;
// 记录提示音是否静音，默认播出柔和的节奏提示。
let cuesMuted = false;
// 记录音效上下文，待用户点击后再创建以符合手机浏览器策略。
let cueAudioContext = null;
// 记录提示音增益控制，始终保持较低的提示音量。
let cueGain = null;

/** 按秒数生成适合显示的分钟和秒时间。 */
function formatTime(seconds) {
  // 音频元数据尚未载入时，避免显示无效数字。
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return `${String(Math.floor(safeSeconds / 60)).padStart(2, "0")}:${String(Math.floor(safeSeconds % 60)).padStart(2, "0")}`;
}

/** 根据音频文件名去掉常见扩展名后更新曲目提示。 */
function setSongLabel(file) {
  // 保留用户选择的原始文件名，仅在界面中隐藏音频扩展名。
  const cleanName = file.name.replace(/\.(mp3|m4a|wav|aac|ogg|flac|opus|weba)$/i, "");
  songName.textContent = "已选歌曲 · 点此更换";
  trackTitle.textContent = cleanName;
  trackSubtitle.textContent = "";
}

/** 在浏览器允许时读取本地音频并估算稳定节拍。 */
async function detectTempo(file) {
  // 音频分析只使用本地文件，文件体积过大时跳过，以免手机内存紧张。
  if (file.size > 48 * 1024 * 1024) return null;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  let context;
  try {
    context = new AudioContextClass();
    const decoded = await context.decodeAudioData(await file.arrayBuffer());
    // 均匀抽取声道采样，降低分析计算量并避免压垮手机浏览器。
    const channel = decoded.getChannelData(0);
    const sampleRate = decoded.sampleRate;
    const frameSize = Math.max(256, Math.round(sampleRate * 0.022));
    const frameCount = Math.floor(channel.length / frameSize);
    if (frameCount < 16) return null;
    // 将短时能量差作为节奏脉冲近似，音乐前奏和静音会自然降低得分。
    const envelope = new Float32Array(frameCount);
    let running = 0;
    for (let frame = 0; frame < frameCount; frame += 1) {
      let energy = 0;
      const start = frame * frameSize;
      const end = Math.min(channel.length, start + frameSize);
      for (let sample = start; sample < end; sample += 4) {
        energy += channel[sample] * channel[sample];
      }
      const level = Math.sqrt(energy / Math.max(1, Math.ceil((end - start) / 4)));
      envelope[frame] = Math.max(0, level - running);
      running = running * 0.94 + level * 0.06;
    }
    const envelopeRate = sampleRate / frameSize;
    const minLag = Math.floor(envelopeRate * 60 / 180);
    const maxLag = Math.ceil(envelopeRate * 60 / 55);
    const scores = [];
    for (let lag = minLag; lag <= Math.min(maxLag, Math.floor(frameCount / 3)); lag += 1) {
      let score = 0;
      let weight = 0;
      for (let frame = lag; frame < frameCount; frame += 1) {
        score += envelope[frame] * envelope[frame - lag];
        weight += envelope[frame];
      }
      scores.push({ bpm: 60 * envelopeRate / lag, score: score / (weight + 1e-8) });
    }
    scores.sort((left, right) => right.score - left.score);
    const top = scores.slice(0, 6);
    if (!top.length || top[0].score < 0.00001) return null;
    const best = top[0];
    // 半拍和双拍容易被相关性误判；优先选择常见训练速度范围内的稳定拍。
    const candidate = [best.bpm / 2, best.bpm, best.bpm * 2]
      .filter((value) => value >= 60 && value <= 170)
      .sort((left, right) => Math.abs(left - 108) - Math.abs(right - 108))[0];
    return Math.round(candidate || best.bpm);
  } catch {
    return null;
  } finally {
    // 每次曲目分析完成后立即释放浏览器创建的音频上下文。
    if (context && context.state !== "closed") await context.close();
  }
}

/** 播放轻柔的短音，帮助无声环境下听见每拍提示。 */
function playCueTone() {
  // 支持静音偏好；浏览器尚未解锁音频时等待用户点击开始播放。
  if (cuesMuted || !cueAudioContext || !cueGain || cueAudioContext.state !== "running") return;
  const oscillator = cueAudioContext.createOscillator();
  const toneGain = cueAudioContext.createGain();
  oscillator.type = "sine";
  oscillator.frequency.value = 780;
  toneGain.gain.setValueAtTime(0.0001, cueAudioContext.currentTime);
  toneGain.gain.exponentialRampToValueAtTime(0.075, cueAudioContext.currentTime + 0.012);
  toneGain.gain.exponentialRampToValueAtTime(0.0001, cueAudioContext.currentTime + 0.09);
  oscillator.connect(toneGain);
  toneGain.connect(cueGain);
  oscillator.start();
  oscillator.stop(cueAudioContext.currentTime + 0.1);
}

/** 同步主按钮播放状态和按钮文案。 */
function setPlaybackButton(isPlaying, label) {
  playButton.classList.toggle("is-playing", isPlaying);
  playButton.setAttribute("aria-label", label);
  document.querySelector("#playLabel").textContent = label;
  playButton.querySelector("svg").innerHTML = isPlaying
    ? "<path d=\"M7 5v14M17 5v14\"/>"
    : "<path d=\"m9 5 11 7-11 7V5Z\"/>";
}

/** 按歌曲拍点轮换长音、短音和快音提示，并更新跟练进度。 */
function updateSession() {
  animationFrame = 0;
  if (audio.paused || !Number.isFinite(audio.duration)) return;
  const now = audio.currentTime;
  const beatLength = 60 / (manualBpm || detectedBpm || 110);
  // 每轮用八拍慢长音、四拍短音、四拍半拍快音，让节奏层次跟着歌曲反复变化。
  const halfBeatNumber = Math.floor(now / beatLength * 2);
  const beatInPhrase = Math.floor(halfBeatNumber / 2) % 16;
  const mode = beatInPhrase < 8 ? "长音" : beatInPhrase < 12 ? "短音" : "快音";
  const pulseNumber = mode === "快音" ? halfBeatNumber : Math.floor(halfBeatNumber / 2);
  if (pulseNumber !== previousBeat) {
    previousBeat = pulseNumber;
    const isLift = mode === "长音"
      ? beatInPhrase < 4
      : mode === "短音"
        ? beatInPhrase % 2 === 0
        : halfBeatNumber % 2 === 0;
    cueVisual.classList.toggle("lift", isLift);
    cueVisual.classList.toggle("release", !isLift);
    cueWord.textContent = isLift ? "提" : "放";
    cueWord.className = `cue-word ${isLift ? "lift-word" : "release-word"}`;
    document.querySelector("#cueEyebrow").textContent = mode;
    document.querySelector("#beatStatus").textContent = `${manualBpm || detectedBpm || 110} BPM`;
    document.querySelector("#beatCount").textContent = `${formatTime(now)} / ${formatTime(audio.duration)}`;
    playCueTone();
  }
  const progress = Math.min(100, (now / audio.duration) * 100);
  progressFill.style.width = `${progress}%`;
  progressThumb.style.left = `${progress}%`;
  progressTrack.setAttribute("aria-valuenow", String(Math.round(progress)));
  trackTime.textContent = `${formatTime(now)} / ${formatTime(audio.duration)}`;
  if (sessionStartedAt !== null && now - sessionStartedAt >= sessionLimit) {
    // 训练到目标时长就暂停，避免一首长歌让锻炼无意间过量。
    audio.pause();
    sessionStartedAt = null;
    // 练习结束时同步切换按钮和状态灯，避免暂停后仍显示正在播放。
    sessionStage.classList.remove("is-active");
    document.querySelector("#beatStatus").textContent = "练习完成";
    cueWord.textContent = "放";
    cueWord.className = "cue-word release-word";
    cueVisual.classList.remove("lift");
    cueVisual.classList.add("release");
    document.querySelector("#cueEyebrow").textContent = "完成";
    setPlaybackButton(false, "再练一遍");
  }
  if (!audio.paused) animationFrame = window.requestAnimationFrame(updateSession);
}

/** 根据用户播放操作解锁音频提示并启动当前训练计时。 */
async function togglePlayback() {
  if (!audio.src) return;
  if (audio.paused) {
    const playbackUrl = currentAudioUrl;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    // 浏览器限制自动播放，声音提示上下文须在用户明确点击后创建。
    if (AudioContextClass && !cueAudioContext) {
      cueAudioContext = new AudioContextClass();
      cueGain = cueAudioContext.createGain();
      cueGain.gain.value = 0.25;
      cueGain.connect(cueAudioContext.destination);
    }
    try {
      // 先在用户点击当下请求播放，再异步恢复节拍提示音上下文。
      const playRequest = audio.play();
      if (cueAudioContext?.state === "suspended") void cueAudioContext.resume().catch(() => {});
      await playRequest;
    } catch (error) {
      if (playbackUrl !== currentAudioUrl || error.name === "AbortError") return;
      trackSubtitle.textContent = "无法播放，请更换歌曲";
      return;
    }
    if (playbackUrl !== currentAudioUrl || audio.paused) return;
    trackSubtitle.textContent = "";
    // 新一轮从当前播放位置重新计时；暂停后续播则沿用原练习起点。
    if (sessionStartedAt === null) sessionStartedAt = audio.currentTime;
    sessionStage.classList.add("is-active");
    document.querySelector("#beatStatus").textContent = "正在跟随音乐";
    setPlaybackButton(true, "暂停跟练");
    previousBeat = -1;
    window.cancelAnimationFrame(animationFrame);
    updateSession();
  } else {
    audio.pause();
    setPlaybackButton(false, "继续跟练");
    sessionStage.classList.remove("is-active");
    document.querySelector("#beatStatus").textContent = "已暂停";
    cueVisual.classList.remove("lift");
    cueVisual.classList.add("release");
    cueWord.textContent = "放";
    cueWord.className = "cue-word release-word";
    document.querySelector("#cueEyebrow").textContent = "暂停";
    window.cancelAnimationFrame(animationFrame);
  }
}

/** 导入本地歌曲后立即播放，同时异步识别拍速并隔离过期结果。 */
async function handleSongSelection(event) {
  const file = event.currentTarget.files?.[0];
  if (!file) return;
  songInput.value = "";
  if (/\.ncm$/i.test(file.name) || !file.type.startsWith("audio/") && !/\.(mp3|m4a|wav|aac|ogg|flac|opus|weba)$/i.test(file.name)) {
    trackSubtitle.textContent = "请选择 MP3、WAV 或其他常见音频，NCM 暂不支持";
    return;
  }
  audio.pause();
  window.cancelAnimationFrame(animationFrame);
  if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
  currentAudioUrl = URL.createObjectURL(file);
  // 每个异步任务绑定当次文件，避免快速换歌后旧结果覆盖新曲目。
  const selectedUrl = currentAudioUrl;
  audio.src = currentAudioUrl;
  audio.load();
  sessionStartedAt = null;
  previousBeat = -1;
  detectedBpm = null;
  manualBpm = 0;
  bpmRange.value = "110";
  bpmRange.disabled = true;
  bpmValue.textContent = "分析中…";
  setSongLabel(file);
  trackTime.textContent = "00:00 / 00:00";
  progressFill.style.width = "0%";
  progressThumb.style.left = "0%";
  playButton.disabled = false;
  setPlaybackButton(true, "暂停跟练");
  cueVisual.classList.remove("lift");
  cueVisual.classList.add("release");
  cueWord.textContent = "放";
  cueWord.className = "cue-word release-word";
  document.querySelector("#cueEyebrow").textContent = "准备";
  document.querySelector("#beatStatus").textContent = "正在识别节奏";
  sessionStage.classList.add("is-active");
  // 选歌来自用户手势，必须立即开始播放，不能等后台节拍分析结束。
  sessionStartedAt = 0;
  const playbackRequest = audio.play();
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (AudioContextClass && !cueAudioContext) {
    cueAudioContext = new AudioContextClass();
    cueGain = cueAudioContext.createGain();
    cueGain.gain.value = 0.25;
    cueGain.connect(cueAudioContext.destination);
  }
  if (cueAudioContext?.state === "suspended") void cueAudioContext.resume().catch(() => {});
  playbackRequest.then(() => {
    // 歌曲播放时持续刷新进度；手机浏览器加载元数据后会启动节拍动画。
    if (selectedUrl !== currentAudioUrl || audio.paused) return;
    window.cancelAnimationFrame(animationFrame);
    updateSession();
  }).catch((error) => {
    if (selectedUrl !== currentAudioUrl || error.name === "AbortError") return;
    sessionStartedAt = null;
    sessionStage.classList.remove("is-active");
    setPlaybackButton(false, "开始跟练");
    const blocked = error.name === "NotAllowedError";
    trackSubtitle.textContent = blocked ? "浏览器限制自动播放，点播放继续" : "无法播放，请更换歌曲";
    document.querySelector("#beatStatus").textContent = blocked ? "点播放开始" : "无法播放";
  });
  const tempo = await detectTempo(file);
  // 结果回来前用户可能已换歌；只接收当前文件的节拍结果。
  if (selectedUrl !== currentAudioUrl) return;
  detectedBpm = tempo;
  bpmRange.disabled = false;
  bpmValue.textContent = tempo ? `${tempo} BPM` : "手动选择";
  bpmRange.value = String(tempo || 110);
  // 识别结果返回时重置节拍相位，接上正在播放的歌曲。
  previousBeat = -1;
  if (!audio.paused) {
    window.cancelAnimationFrame(animationFrame);
    updateSession();
  }
}

/** 跳转到歌曲的指定时间并同步训练节奏动画。 */
function seekToPosition(clientX) {
  if (!Number.isFinite(audio.duration) || !audio.src) return;
  const bounds = progressTrack.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (clientX - bounds.left) / bounds.width));
  audio.currentTime = audio.duration * ratio;
  previousBeat = -1;
  updateSession();
}

/** 恢复当次训练起点和节拍动画到初始状态。 */
function resetWorkout() {
  audio.pause();
  audio.currentTime = 0;
  sessionStartedAt = null;
  previousBeat = -1;
  window.cancelAnimationFrame(animationFrame);
  progressFill.style.width = "0%";
  progressThumb.style.left = "0%";
  progressTrack.setAttribute("aria-valuenow", "0");
  trackTime.textContent = `00:00 / ${formatTime(audio.duration)}`;
  cueWord.textContent = "放";
  cueWord.className = "cue-word release-word";
  document.querySelector("#beatStatus").textContent = audio.src ? "准备跟练" : "选歌开始";
  document.querySelector("#beatCount").textContent = "— / —";
  document.querySelector("#cueEyebrow").textContent = "提 / 放";
  sessionStage.classList.remove("is-active");
  cueVisual.classList.remove("lift");
  cueVisual.classList.add("release");
  setPlaybackButton(false, audio.src ? "开始跟练" : "选好歌曲后开始");
}

// 选歌后在设备端分析节奏，不将音频或文件信息传给外部服务。
songInput.addEventListener("change", handleSongSelection);
// 训练主按钮同时控制歌曲播放和提放动画。
playButton.addEventListener("click", togglePlayback);
// 元数据加载后更新总时长；旧曲目事件不会重置用户选择的练习时长。
audio.addEventListener("loadedmetadata", () => {
  trackTime.textContent = `00:00 / ${formatTime(audio.duration)}`;
  document.querySelector("#beatCount").textContent = `00:00 / ${formatTime(audio.duration)}`;
  if (!audio.paused && animationFrame === 0) updateSession();
});
// 歌曲自然播放结束后恢复主按钮和可重新开始状态。
audio.addEventListener("ended", () => {
  sessionStartedAt = null;
  window.cancelAnimationFrame(animationFrame);
  setPlaybackButton(false, "再练一遍");
  sessionStage.classList.remove("is-active");
  document.querySelector("#beatStatus").textContent = "歌曲播放完成";
  cueWord.textContent = "放";
  cueWord.className = "cue-word release-word";
  cueVisual.classList.remove("lift");
  cueVisual.classList.add("release");
  document.querySelector("#cueEyebrow").textContent = "完成";
  trackTime.textContent = `${formatTime(audio.duration)} / ${formatTime(audio.duration)}`;
  document.querySelector("#beatCount").textContent = trackTime.textContent;
  progressFill.style.width = "100%";
  progressThumb.style.left = "100%";
  progressTrack.setAttribute("aria-valuenow", "100");
});
// 进度条支持触摸拖动、鼠标点击和键盘左右键微调。
progressTrack.addEventListener("pointerdown", (event) => {
  if (progressTrack.setPointerCapture) progressTrack.setPointerCapture(event.pointerId);
  seekToPosition(event.clientX);
});
progressTrack.addEventListener("pointermove", (event) => {
  if (event.buttons === 1) seekToPosition(event.clientX);
});
progressTrack.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  audio.currentTime = Math.min(audio.duration || 0, Math.max(0, audio.currentTime + (event.key === "ArrowRight" ? 5 : -5)));
  previousBeat = -1;
  updateSession();
});
// 手动调速覆盖自动拍点，也可一键退回自动识别结果。
bpmRange.addEventListener("input", () => {
  manualBpm = Number(bpmRange.value) === detectedBpm ? 0 : Number(bpmRange.value);
  bpmValue.textContent = `${Number(bpmRange.value)} BPM`;
  previousBeat = -1;
});
// 用户首次选歌前禁用速度调节，提示节奏识别正在准备。
bpmRange.disabled = true;
// 切换训练时长只影响这一轮练习，不修改原始歌曲。
document.querySelector("#durationOptions").addEventListener("click", (event) => {
  const option = event.target.closest("button[data-minutes]");
  if (!option) return;
  document.querySelectorAll("#durationOptions button").forEach((button) => button.classList.toggle("selected", button === option));
  sessionLimit = Number(option.dataset.minutes) * 60;
  if (sessionStartedAt !== null) sessionStartedAt = audio.currentTime;
});
// 拖入本地音频文件也能直接换歌，便于桌面浏览器使用。
const uploadZone = document.querySelector("#uploadZone");
uploadZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  uploadZone.classList.add("drag-over");
});
uploadZone.addEventListener("dragleave", () => uploadZone.classList.remove("drag-over"));
uploadZone.addEventListener("drop", (event) => {
  event.preventDefault();
  uploadZone.classList.remove("drag-over");
  const file = event.dataTransfer.files?.[0];
  if (file) handleSongSelection({ currentTarget: { files: [file] } });
});
// 静音开关只控制节拍音效，界面动画和音乐播放仍正常工作。
document.querySelector("#soundToggle").addEventListener("click", (event) => {
  cuesMuted = !cuesMuted;
  const button = event.currentTarget;
  button.setAttribute("aria-label", cuesMuted ? "开启轻柔节拍提示" : "静音动作提示");
  button.setAttribute("title", cuesMuted ? "开启轻柔提示" : "静音提示");
  button.style.color = cuesMuted ? "#7c7b73" : "";
  button.querySelector("svg").innerHTML = cuesMuted ? "<path d=\"M11 5 6 9H3v6h3l5 4V5Z\"/>" : "<path d=\"M11 5 6 9H3v6h3l5 4V5Zm4 4 5 6m0-6-5 6\"/>";
});
// 重新开始保留当前歌曲、BPM 和时长设置，方便立即重练。
document.querySelector("#resetButton").addEventListener("click", resetWorkout);
// 释放本地音频对象，避免页面关闭后保留大文件引用。
window.addEventListener("pagehide", () => {
  window.cancelAnimationFrame(animationFrame);
  if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
  if (cueAudioContext && cueAudioContext.state !== "closed") void cueAudioContext.close();
});

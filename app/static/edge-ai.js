/* Camera frames and audio samples stay on the device until an evidence or live-watch event. */
(() => {
  "use strict";
  const cdn =
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304";
  const models = "https://storage.googleapis.com/mediapipe-models/";
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const percent = (n) => Math.round(n * 100) + "%";
  const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const snapshotTypes = new Set([
    "phone_detected",
    "multiple_faces",
    "multiple_persons",
    "no_face_detected",
    "book_detected",
    "head_turn",
    "sustained_speech",
    "tab_switch",
    "fullscreen_exit",
    "copy_paste",
  ]);
  const cooldown = {
    phone_detected: 12,
    multiple_faces: 15,
    multiple_persons: 15,
    no_face_detected: 20,
    book_detected: 15,
    head_turn: 25,
    eye_gaze_away: 20,
    sustained_speech: 35,
    brief_ambient_sound: 45,
    tab_switch: 4,
    window_blur: 15,
    fullscreen_exit: 5,
    copy_paste: 5,
    context_menu: 10,
    blocked_shortcut: 5,
    camera_lost: 20,
    microphone_lost: 30,
    monitoring_gap: 15,
  };
  const stamp = (date) => {
    const pad = (n) => String(n).padStart(2, "0");
    return (
      date.getFullYear() +
      "-" +
      pad(date.getMonth() + 1) +
      "-" +
      pad(date.getDate()) +
      " " +
      [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":")
    );
  };
  function captureAnnotatedSnapshot(video, boxes = [], title = "") {
    if (!video || !video.videoWidth || video.readyState < 2) return null;
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(480, video.videoWidth);
    const scale = canvas.width / video.videoWidth;
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    ctx.font = "bold 13px sans-serif";
    for (const box of boxes) {
      const x = box.x * scale,
        y = box.y * scale;
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 3;
      ctx.strokeRect(x, y, box.w * scale, box.h * scale);
      const width = ctx.measureText(box.label).width + 10;
      const left = Math.max(0, Math.min(x, canvas.width - width));
      const top = Math.max(
        title ? 25 : 0,
        Math.min(y - 20, canvas.height - 20),
      );
      ctx.fillStyle = "#ef4444";
      ctx.fillRect(left, top, width, 20);
      ctx.fillStyle = "#fff";
      ctx.fillText(box.label, left + 5, top + 15);
    }
    if (title) {
      ctx.fillStyle = "rgba(12,18,32,.88)";
      ctx.fillRect(0, 0, canvas.width, 24);
      ctx.fillStyle = "#fff";
      ctx.fillText(title + "  " + stamp(new Date()), 6, 17, canvas.width - 12);
    }
    for (const quality of [0.72, 0.6, 0.45, 0.3]) {
      const url = canvas.toDataURL("image/jpeg", quality);
      if (url.length - url.indexOf(",") - 1 <= (150 * 1024 * 4) / 3) return url;
    }
    return null;
  }
  function bounds(points, video) {
    const xs = points.map((p) => p.x),
      ys = points.map((p) => p.y);
    const x = Math.min(...xs),
      y = Math.min(...ys);
    return {
      x: x * video.videoWidth,
      y: y * video.videoHeight,
      w: (Math.max(...xs) - x) * video.videoWidth,
      h: (Math.max(...ys) - y) * video.videoHeight,
    };
  }
  function irisHorizontalRatio(lm) {
    if (!lm || lm.length <= 473) return null;
    const rDen = lm[133].x - lm[33].x;
    const lDen = lm[263].x - lm[362].x;
    if (Math.abs(rDen) < 1e-4 || Math.abs(lDen) < 1e-4) return null;
    const rRatio = (lm[468].x - lm[33].x) / rDen;
    const lRatio = (lm[473].x - lm[362].x) / lDen;
    return (rRatio + lRatio) / 2;
  }
  function faceMetrics(result) {
    const m = result.facialTransformationMatrixes?.[0]?.data;
    if (!m) return null;
    const deg = 180 / Math.PI;
    const yaw = Math.atan2(-m[2], Math.hypot(m[6], m[10])) * deg;
    const pitch = Math.atan2(m[6], m[10]) * deg;
    const irisX = irisHorizontalRatio(result.faceLandmarks?.[0]);
    const cats = result.faceBlendshapes?.[0]?.categories || [];
    const downL =
      cats.find((c) => c.categoryName === "eyeLookDownLeft")?.score || 0;
    const downR =
      cats.find((c) => c.categoryName === "eyeLookDownRight")?.score || 0;
    return { yaw, pitch, irisX: irisX ?? 0.5, lookDown: (downL + downR) / 2 };
  }
  function duplicatePerson(a, b) {
    const width = Math.max(
      0,
      Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
    );
    const height = Math.max(
      0,
      Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y),
    );
    const both = width * height;
    return (
      both / (a.w * a.h + b.w * b.h - both || 1) > 0.4 ||
      both / Math.min(a.w * a.h, b.w * b.h) > 0.65
    );
  }
  function showCalDot(position, label) {
    let el = document.getElementById("calTargetDot");
    if (!el) {
      el = document.createElement("div");
      el.id = "calTargetDot";
      el.style.cssText =
        "position:fixed;z-index:9999;pointer-events:none;background:#175b48;color:#fff;padding:10px 18px;border-radius:999px;font:600 15px/1.2 sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.28);border:3px solid #fff;";
      document.body.appendChild(el);
    }
    if (position === "bottom") {
      el.style.top = "auto";
      el.style.bottom = "18px";
      el.style.left = "50%";
      el.style.transform = "translateX(-50%)";
    } else {
      el.style.bottom = "auto";
      el.style.top = "50%";
      el.style.left = "50%";
      el.style.transform = "translate(-50%,-50%)";
    }
    el.textContent = label;
  }
  function removeCalDot() {
    document.getElementById("calTargetDot")?.remove();
  }
  class ExamEdge {
    constructor(video, options = {}) {
      this.video = video;
      this.options = options;
      this.sensitive = options.sensitivity === "sensitive";
      this.controller = new AbortController();
      this.timers = [];
      this.last = {};
      this.photoLast = {};
      this.counts = {};
      this.objHits = {};
      this.objBoxes = {};
      this.poseSmooth = null;
      this.lastPrimaryFaceBox = null;
      this.lastFullscreenChange = 0;
      this.lastObjectSeen = 0;
      this.locks = new Set();
      this.flags = [];
      this.trackBad = {};
      this.paused = false;
      this.startedAt = 0;
      this.lastTyping = 0;
      this.lastActivity = 0;
      this.lastKey = 0;
      this.sample = document.createElement("canvas");
      this.sample.width = 32;
      this.sample.height = 24;
      this.sampleCtx = this.sample.getContext("2d", {
        willReadFrequently: true,
      });
    }
    progress(message) {
      this.options.onProgress?.(message);
    }
    pause() {
      this.paused = true;
    }
    resume() {
      this.paused = false;
    }
    async attach(video) {
      this.video = video;
      video.muted = true;
      video.playsInline = true;
      video.srcObject = this.stream;
      await video.play();
    }
    async devices() {
      if (!navigator.mediaDevices?.getUserMedia)
        throw Error(
          "Open the examination over HTTPS or localhost to enable camera access.",
        );
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: "user",
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (this.controller.signal.aborted) {
        stream.getTracks().forEach((t) => t.stop());
        throw Error("Check cancelled");
      }
      this.releaseDevices();
      this.stream = stream;
      await this.attach(this.video);
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.audio = new AudioCtx({ sampleRate: 16000 });
      } catch {
        this.audio = new AudioCtx();
      }
      await this.audio.resume();
      const [module] = await Promise.all([
        fetch("/vendor/libfvad/libfvad.wasm", {
          signal: this.controller.signal,
        }).then(async (r) => {
          if (!r.ok) throw Error("Could not load the microphone check.");
          return WebAssembly.compile(await r.arrayBuffer());
        }),
        this.audio.audioWorklet.addModule("/speech-monitor.js"),
      ]);
      this.controller.signal.throwIfAborted();
      this.voiceNode = new AudioWorkletNode(this.audio, "exam-speech-monitor", {
        processorOptions: { module, mode: this.sensitive ? 2 : 3 },
      });
      this.inputHistory = [];
      this.flags = [];
      this.burst = 0;
      this.burstPeak = 0;
      this.lastVoice = 0;
      this.sustained = false;
      this.lastPacket = performance.now();
      this.voiceNode.port.onmessage = ({ data }) => {
        this.lastPacket = performance.now();
        this.inputHistory.push(data);
        if (this.inputHistory.length > 40) this.inputHistory.shift();
        if (this.running && !this.recovering && !this.paused)
          this.audioCheck(data);
      };
      this.source = this.audio.createMediaStreamSource(stream);
      this.source.connect(this.voiceNode);
      this.voiceNode.connect(this.audio.destination);
      this.objHits = {};
      this.lastObjectFrame = null;
      this.lastFaceFrame = null;
      this.lastPrimaryFaceBox = null;
      this.previousPixels = null;
      this.frameBad = null;
      this.frameLost = false;
      this.trackBad = {};
    }
    releaseDevices() {
      this.stream?.getTracks().forEach((track) => track.stop());
      this.source?.disconnect();
      this.voiceNode?.port.close();
      this.voiceNode?.disconnect();
      if (this.audio && this.audio.state !== "closed")
        this.audio.close().catch(() => {});
    }
    pixels() {
      this.sampleCtx.drawImage(this.video, 0, 0, 32, 24);
      const data = this.sampleCtx.getImageData(0, 0, 32, 24).data;
      let luma = 0,
        diffSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        luma += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        if (this.previousPixels) {
          diffSum +=
            Math.abs(data[i] - this.previousPixels[i]) +
            Math.abs(data[i + 1] - this.previousPixels[i + 1]) +
            Math.abs(data[i + 2] - this.previousPixels[i + 2]);
        }
      }
      const same = !!this.previousPixels && diffSum / (32 * 24 * 3) < 0.1;
      this.previousPixels = data;
      return { luma: luma / (32 * 24), same };
    }
    async calibrateAudio() {
      this.inputHistory = [];
      await sleep(1200);
      this.controller.signal.throwIfAborted();
      const levels = this.inputHistory.map((p) => p.rms).sort((a, b) => a - b);
      if (levels.length < 4)
        throw Error(
          "No microphone samples received. Select a working input device and retry.",
        );
      const noiseMed = levels[Math.floor(levels.length * 0.5)];
      const noiseP75 = levels[Math.floor(levels.length * 0.75)];
      this.noiseRms = noiseMed;
      this.voiceNode.port.postMessage({
        floor: Math.max(
          0.012,
          Math.min(0.08, Math.max(noiseMed * 3.0, noiseP75 * 1.8)),
        ),
      });
    }
    async verifyMicrophone() {
      this.progress("Microphone check: say a short sentence aloud.");
      this.inputHistory = [];
      const until = performance.now() + 15000;
      while (performance.now() < until) {
        this.controller.signal.throwIfAborted();
        if (this.inputHistory.reduce((sum, p) => sum + p.voiceMs, 0) >= 300)
          return;
        await sleep(100);
      }
      throw Error(
        "Speech was not picked up. Check your microphone selection and input volume, then repeat the check.",
      );
    }
    async collectFaceSamples(count, position, promptText) {
      const samples = [];
      const start = performance.now();
      let lastFrame = -1,
        multipleVisible = false;
      showCalDot(position, promptText + " (0/" + count + ")");
      await sleep(450);
      while (samples.length < count) {
        this.controller.signal.throwIfAborted();
        if (performance.now() - start > 45000)
          throw Error("Face the camera in good light and repeat the check.");
        if (this.video.currentTime !== lastFrame && this.pixels().luma >= 8) {
          lastFrame = this.video.currentTime;
          const result = this.face.detectForVideo(
            this.video,
            performance.now(),
          );
          if (result.faceLandmarks.length > 1) multipleVisible = true;
          if (result.faceLandmarks.length === 1) {
            multipleVisible = false;
            const metrics = faceMetrics(result);
            if (metrics) samples.push(metrics);
          }
        }
        const msg = multipleVisible
          ? "Only one person must be visible in front of the camera."
          : promptText + " (" + samples.length + "/" + count + ")";
        this.progress(msg);
        showCalDot(position, msg);
        await sleep(220);
      }
      return samples;
    }
    async loadTask(Task, modelAssetPath, options, signal) {
      const response = await fetch(models + modelAssetPath, { signal });
      if (!response.ok)
        throw Error("Model download failed (" + response.status + ")");
      const modelAssetBuffer = new Uint8Array(await response.arrayBuffer());
      for (const delegate of ["GPU", "CPU"]) {
        signal.throwIfAborted();
        let task;
        try {
          task = await Task.createFromOptions(this.vision, {
            ...options,
            runningMode: "VIDEO",
            baseOptions: { modelAssetBuffer, delegate },
          });
          signal.throwIfAborted();
          task.detectForVideo(this.video, performance.now());
          return task;
        } catch (error) {
          task?.close();
          if (delegate === "CPU" || signal.aborted) throw error;
        }
      }
    }
    async loadObject(Task) {
      const options = { scoreThreshold: 0.35, maxResults: 8 };
      const start = performance.now();
      for (const [path, limit] of [
        ["efficientdet_lite2/float16/1/efficientdet_lite2.tflite", 10000],
        ["efficientdet_lite0/int8/1/efficientdet_lite0.tflite", 16000],
      ]) {
        const cancel = new AbortController();
        const abort = () => cancel.abort();
        this.controller.signal.addEventListener("abort", abort, { once: true });
        let timeout;
        try {
          return await Promise.race([
            this.loadTask(
              Task,
              "object_detector/" + path,
              options,
              cancel.signal,
            ),
            new Promise((_, reject) => {
              timeout = setTimeout(
                () => {
                  cancel.abort();
                  reject(Error("Object model timed out"));
                },
                Math.max(0, limit - (performance.now() - start)),
              );
            }),
          ]);
        } catch (error) {
          this.controller.signal.throwIfAborted();
        } finally {
          clearTimeout(timeout);
          this.controller.signal.removeEventListener("abort", abort);
        }
      }
      return null;
    }
    async prepare() {
      try {
        this.progress("Checking camera & microphone...");
        await this.devices();
        this.progress("Loading proctoring checks...");
        const { FilesetResolver, FaceLandmarker, ObjectDetector } =
          await import(cdn + "/vision_bundle.mjs");
        this.vision = await FilesetResolver.forVisionTasks(cdn + "/wasm");
        this.face = await this.loadTask(
          FaceLandmarker,
          "face_landmarker/face_landmarker/float16/1/face_landmarker.task",
          {
            numFaces: 4,
            outputFaceBlendshapes: true,
            outputFacialTransformationMatrixes: true,
            minFaceDetectionConfidence: 0.6,
            minFacePresenceConfidence: 0.6,
            minTrackingConfidence: 0.55,
          },
          this.controller.signal,
        );
        this.object = await this.loadObject(ObjectDetector);
        this.progress("Measuring room noise. Please stay quiet for a moment.");
        await this.calibrateAudio();
        const centerSamples = await this.collectFaceSamples(
          5,
          "center",
          "Look at the center of your screen",
        );
        const bottomSamples = await this.collectFaceSamples(
          5,
          "bottom",
          "Now look here at the bottom of your screen",
        );
        removeCalDot();

        const baseYaw = median(centerSamples.map((x) => x.yaw));
        const basePitch = median(centerSamples.map((x) => x.pitch));
        const baseIrisX = median(centerSamples.map((x) => x.irisX));
        const baseLookDown = median(centerSamples.map((x) => x.lookDown));
        const rawBottomPitch = median(bottomSamples.map((x) => x.pitch));
        const rawBottomDown = median(bottomSamples.map((x) => x.lookDown));

        this.base = {
          yaw: baseYaw,
          pitch: basePitch,
          irisX: baseIrisX,
          lookDown: baseLookDown,
          screenBottomPitch: Math.max(
            basePitch + 6,
            Math.min(basePitch + 19, rawBottomPitch),
          ),
          screenBottomDown: Math.max(
            baseLookDown + 0.14,
            Math.min(0.68, rawBottomDown),
          ),
        };
        if (
          this.stream
            .getTracks()
            .some((t) => t.muted || t.readyState !== "live") ||
          this.audio.state !== "running" ||
          this.pixels().luma < 8
        )
          throw Error(
            "Camera and microphone must remain active. Repeat the check.",
          );
        await this.verifyMicrophone();
        this.progress("Ready");
        this.ready = true;
        return {
          models_loaded: { face: true, object: !!this.object, audio: true },
        };
      } catch (error) {
        removeCalDot();
        this.stop();
        throw error;
      }
    }
    async fullscreen() {
      if (!document.fullscreenElement)
        await document.documentElement.requestFullscreen();
      if (!document.fullscreenElement)
        throw Error("Fullscreen is required to begin.");
      this.checkScreen();
      if (this.locks.has("fullscreen"))
        throw Error("Expand the examination window to fill the screen.");
    }
    photo() {
      return captureAnnotatedSnapshot(this.video);
    }
    liveBlob() {
      if (!this.video || !this.video.videoWidth || this.video.readyState < 2)
        return Promise.resolve(null);
      const canvas = document.createElement("canvas");
      canvas.width = Math.min(280, this.video.videoWidth);
      const scale = canvas.width / this.video.videoWidth;
      canvas.height = Math.round(this.video.videoHeight * scale);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(this.video, 0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "rgba(12,18,32,.78)";
      ctx.fillRect(0, 0, canvas.width, 16);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 10px sans-serif";
      ctx.fillText("LIVE  " + stamp(new Date()), 4, 12, canvas.width - 8);
      return new Promise((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.42),
      );
    }
    emit(
      modality,
      type,
      severity,
      confidence,
      details = {},
      boxes = [],
      title = "",
      seconds = cooldown[type],
    ) {
      if (!this.running || this.paused) return;
      const now = performance.now();
      if (now - (this.last[type] ?? -Infinity) < seconds * 1000) return;
      this.last[type] = now;
      let snapshot = null;
      const gap =
        type === "head_turn" ? 15000 : type === "sustained_speech" ? 18000 : 0;
      if (
        snapshotTypes.has(type) &&
        now - (this.photoLast[type] ?? -Infinity) >= gap
      ) {
        snapshot = captureAnnotatedSnapshot(
          this.video,
          boxes,
          title || type.replaceAll("_", " ").toUpperCase(),
        );
        if (snapshot) this.photoLast[type] = now;
      }
      this.options.onEvent?.({
        modality,
        event_type: type,
        severity,
        confidence: Math.max(0, Math.min(1, Number(confidence) || 0)),
        details,
        snapshot,
      });
    }
    streak(key, truth) {
      return (this.counts[key] = truth ? (this.counts[key] || 0) + 1 : 0);
    }
    trackHit(key, now, windowMs) {
      this.objHits ??= {};
      const list = (this.objHits[key] || []).filter((t) => now - t <= windowMs);
      list.push(now);
      this.objHits[key] = list;
      return list.length;
    }
    consistentHit(key, box, now, windowMs) {
      this.objHits ??= {};
      this.objBoxes ??= {};
      const prev = this.objBoxes[key];
      const list = (this.objHits[key] || []).filter((t) => now - t <= windowMs);
      let consistent = !prev || !list.length;
      if (prev && list.length) {
        const ix = Math.max(
          0,
          Math.min(prev.x + prev.w, box.x + box.w) - Math.max(prev.x, box.x),
        );
        const iy = Math.max(
          0,
          Math.min(prev.y + prev.h, box.y + box.h) - Math.max(prev.y, box.y),
        );
        const dx = Math.abs(prev.x + prev.w / 2 - (box.x + box.w / 2));
        const dy = Math.abs(prev.y + prev.h / 2 - (box.y + box.h / 2));
        const vw = this.video?.videoWidth || 640;
        const vh = this.video?.videoHeight || 480;
        consistent = ix * iy > 0 || (dx <= 0.2 * vw && dy <= 0.25 * vh);
      }
      this.objBoxes[key] = box;
      if (!consistent) {
        this.objHits[key] = [now];
        return 1;
      }
      list.push(now);
      this.objHits[key] = list;
      return list.length;
    }
    faceCheck(now) {
      if (
        this.video.paused ||
        this.video.ended ||
        this.lastFaceFrame === this.video.currentTime
      )
        return;
      this.lastFaceFrame = this.video.currentTime;
      const r = this.face.detectForVideo(this.video, now),
        faces = r.faceLandmarks;
      const boxes = faces.map((f, i) => ({
        ...bounds(f, this.video),
        label: "FACE " + (i + 1),
      }));

      if (this.streak("absent", !faces.length) >= 16) {
        this.counts.absent = 0;
        this.emit(
          "video",
          "no_face_detected",
          "high",
          1,
          { consecutive_checks: 16 },
          [],
          "NO FACE DETECTED",
        );
      }

      const rawValidFaces = boxes.filter(
        (b) =>
          b.w >= this.video.videoWidth * 0.1 &&
          b.h >= this.video.videoHeight * 0.1,
      );
      const validFaces = [];
      for (const b of rawValidFaces.sort((a, c) => c.w * c.h - a.w * a.h)) {
        if (!validFaces.some((other) => duplicatePerson(b, other))) {
          validFaces.push({ ...b, label: "FACE " + (validFaces.length + 1) });
        }
      }
      this.lastPrimaryFaceBox = validFaces[0] || null;

      if (this.streak("multi", validFaces.length > 1) >= 5) {
        this.counts.multi = 0;
        this.emit(
          "video",
          "multiple_faces",
          "high",
          1,
          { count: validFaces.length },
          validFaces,
          "MULTIPLE FACES",
        );
      }
      if (validFaces.length !== 1) {
        this.counts.pose = 0;
        this.counts.belowDeep = 0;
        this.counts.belowIdle = 0;
        this.counts.gazeSide = 0;
        this.poseSmooth = null;
        return;
      }
      const m = faceMetrics(r);
      if (!m) return;

      const map = Object.fromEntries(
        (r.faceBlendshapes?.[0]?.categories || []).map((c) => [
          c.categoryName,
          c.score,
        ]),
      );
      const blinking =
        ((map.eyeBlinkLeft || 0) + (map.eyeBlinkRight || 0)) / 2 > 0.45;
      const rawDownScore =
        ((map.eyeLookDownLeft || 0) + (map.eyeLookDownRight || 0)) / 2;

      const alpha = 0.4;
      if (!this.poseSmooth) {
        this.poseSmooth = {
          yaw: m.yaw,
          pitch: m.pitch,
          irisX: m.irisX,
          downScore: rawDownScore,
        };
      } else {
        this.poseSmooth.yaw += alpha * (m.yaw - this.poseSmooth.yaw);
        this.poseSmooth.pitch += alpha * (m.pitch - this.poseSmooth.pitch);
        if (!blinking) {
          this.poseSmooth.irisX += alpha * (m.irisX - this.poseSmooth.irisX);
          this.poseSmooth.downScore +=
            alpha * (rawDownScore - this.poseSmooth.downScore);
        }
      }

      const yaw = this.poseSmooth.yaw - this.base.yaw;
      const pitch = this.poseSmooth.pitch - this.base.pitch;
      const downScore = this.poseSmooth.downScore;
      const irisX = this.poseSmooth.irisX;
      const yawLimit = this.sensitive ? 22 : 28;
      const pitchUpLimit = this.sensitive ? 18 : 22;
      const sideOrUpTurn = Math.abs(yaw) > yawLimit || pitch < -pitchUpLimit;

      if (this.streak("pose", sideOrUpTurn) >= 8) {
        this.counts.pose = 0;
        const direction =
          Math.abs(yaw) / yawLimit >= Math.abs(pitch) / pitchUpLimit
            ? yaw > 0
              ? "LEFT"
              : "RIGHT"
            : "UP";
        const title = "HEAD TURN " + direction;
        this.emit(
          "video",
          "head_turn",
          "medium",
          Math.min(1, Math.max(Math.abs(yaw) / 75, Math.abs(pitch) / 75)),
          {
            direction,
            yaw_deg: Number(yaw.toFixed(1)),
            pitch_deg: Number(pitch.toFixed(1)),
          },
          [{ ...validFaces[0], label: title }],
          title,
        );
      }

      const belowScreenPitch =
        this.poseSmooth.pitch >
        this.base.screenBottomPitch + (this.sensitive ? 9 : 12);
      const deepLapPitch =
        this.poseSmooth.pitch >
        this.base.screenBottomPitch + (this.sensitive ? 14 : 18);
      const belowScreenEyes =
        !blinking &&
        downScore > this.base.screenBottomDown + (this.sensitive ? 0.16 : 0.22);
      const activelyEngaged =
        now - Math.max(this.lastTyping || 0, this.lastActivity || 0) < 4500;

      const deepStreak = this.streak("belowDeep", !sideOrUpTurn && deepLapPitch);
      const idleBelowStreak = this.streak(
        "belowIdle",
        !sideOrUpTurn &&
          !activelyEngaged &&
          (belowScreenPitch || belowScreenEyes),
      );

      if (deepStreak >= 16) {
        this.counts.belowDeep = 0;
        this.emit(
          "video",
          "head_turn",
          "medium",
          Math.min(1, Math.max(0.65, downScore)),
          {
            direction: "DOWN",
            reason: "deep_below_screen_posture",
            pitch_deg: Number(pitch.toFixed(1)),
            down_score: Number(downScore.toFixed(2)),
          },
          [{ ...validFaces[0], label: "LOOKING BELOW SCREEN" }],
          "LOOKING BELOW SCREEN",
        );
      } else if (idleBelowStreak >= (this.sensitive ? 20 : 26)) {
        this.counts.belowIdle = 0;
        this.emit(
          "video",
          "head_turn",
          "low",
          Math.min(1, Math.max(0.55, downScore)),
          {
            direction: "DOWN",
            reason: "below_screen_without_typing",
            pitch_deg: Number(pitch.toFixed(1)),
            down_score: Number(downScore.toFixed(2)),
          },
          [{ ...validFaces[0], label: "LOOKING BELOW SCREEN" }],
          "LOOKING BELOW SCREEN",
        );
      }

      const sideGaze = [
        {
          dir: "LEFT",
          score: ((map.eyeLookOutLeft || 0) + (map.eyeLookInRight || 0)) / 2,
        },
        {
          dir: "RIGHT",
          score: ((map.eyeLookOutRight || 0) + (map.eyeLookInLeft || 0)) / 2,
        },
        {
          dir: "UP",
          score: ((map.eyeLookUpLeft || 0) + (map.eyeLookUpRight || 0)) / 2,
        },
      ].sort((a, b) => b.score - a.score)[0];
      const irisDelta = irisX - (this.base.irisX ?? 0.5);
      const sideLimit = this.sensitive ? 0.52 : 0.62;
      const irisLimit = this.sensitive ? 0.19 : 0.24;
      const sideAway =
        !sideOrUpTurn &&
        !blinking &&
        (sideGaze.score > sideLimit || Math.abs(irisDelta) > irisLimit);

      if (this.streak("gazeSide", sideAway) >= 8) {
        this.counts.gazeSide = 0;
        const direction =
          sideGaze.score > sideLimit
            ? sideGaze.dir
            : irisDelta > 0
              ? "LEFT"
              : "RIGHT";
        const score = Math.max(
          sideGaze.score,
          Math.min(0.95, Math.abs(irisDelta) * 3),
        );
        this.emit("video", "eye_gaze_away", "low", score, {
          direction,
          score: Number(score.toFixed(2)),
        });
      }
    }
    isLikelySkinBox(box) {
      if (!this.video || !this.video.videoWidth || this.video.readyState < 2)
        return false;
      const w = Math.max(1, Math.round(box.w * 0.7));
      const h = Math.max(1, Math.round(box.h * 0.7));
      const x = Math.max(
        0,
        Math.min(this.video.videoWidth - w, Math.round(box.x + box.w * 0.15)),
      );
      const y = Math.max(
        0,
        Math.min(this.video.videoHeight - h, Math.round(box.y + box.h * 0.15)),
      );
      if (!this.objSample) {
        this.objSample = document.createElement("canvas");
        this.objSample.width = 24;
        this.objSample.height = 24;
        this.objSampleCtx = this.objSample.getContext("2d", {
          willReadFrequently: true,
        });
      }
      this.objSampleCtx.drawImage(this.video, x, y, w, h, 0, 0, 24, 24);
      const data = this.objSampleCtx.getImageData(0, 0, 24, 24).data;
      let skin = 0;
      const total = 24 * 24;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i],
          g = data[i + 1],
          b = data[i + 2];
        const yVal = 0.299 * r + 0.587 * g + 0.114 * b;
        const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
        if (yVal > 45 && cb >= 77 && cb <= 127 && cr >= 133 && cr <= 175) {
          skin++;
        }
      }
      return skin / total > 0.42;
    }
    objectCheck(now) {
      if (
        this.video.paused ||
        this.video.ended ||
        this.lastObjectFrame === this.video.currentTime
      )
        return;
      this.lastObjectFrame = this.video.currentTime;
      let phone = null,
        book = null,
        secondScreen = null;
      const people = [];
      const detections = this.object.detectForVideo(this.video, now).detections;
      const frameArea = this.video.videoWidth * this.video.videoHeight;
      const phoneMin = this.sensitive ? 0.5 : 0.56;
      const bookMin = this.sensitive ? 0.45 : 0.52;
      const personMin = this.sensitive ? 0.55 : 0.62;
      const faceBox = this.lastPrimaryFaceBox;

      const nearFaceZone = (box) => {
        if (!faceBox) return false;
        const padX = faceBox.w * 0.4;
        const padTop = faceBox.h * 0.15;
        const padBottom = faceBox.h * 0.55;
        const fx1 = faceBox.x - padX;
        const fy1 = faceBox.y - padTop;
        const fx2 = faceBox.x + faceBox.w + padX;
        const fy2 = faceBox.y + faceBox.h + padBottom;
        const ix = Math.max(0, Math.min(fx2, box.x + box.w) - Math.max(fx1, box.x));
        const iy = Math.max(0, Math.min(fy2, box.y + box.h) - Math.max(fy1, box.y));
        return (ix * iy) / (box.w * box.h || 1) > 0.25;
      };

      for (const d of detections) {
        const c = d.categories[0],
          b = d.boundingBox;
        if (!b || !c || b.width <= 0 || b.height <= 0) continue;
        const name = c.categoryName,
          score = c.score,
          box = { x: b.originX, y: b.originY, w: b.width, h: b.height, score };
        const area = box.w * box.h;
        if (
          name === "person" &&
          score >= personMin &&
          area >= 0.05 * frameArea
        )
          people.push(box);
        if (
          name === "cell phone" &&
          area >= 0.008 * frameArea &&
          area <= 0.35 * frameArea
        ) {
          const inFaceZone = nearFaceZone(box);
          const minNeeded = inFaceZone ? 0.72 : phoneMin;
          if (score >= minNeeded) {
            const mostlySkin = score < 0.8 && this.isLikelySkinBox(box);
            if (!mostlySkin && (!phone || score > phone.score)) {
              phone = box;
            }
          }
        }
        if (
          name === "book" &&
          score >= bookMin &&
          area >= 0.02 * frameArea &&
          (!book || score > book.score)
        )
          book = box;
        if (
          name === "laptop" &&
          score >= 0.6 &&
          area >= 0.06 * frameArea &&
          (!secondScreen || score > secondScreen.score)
        )
          secondScreen = box;
      }

      if (phone || book || secondScreen) this.lastObjectSeen = now;

      if (phone) {
        const hits = this.consistentHit("cell_phone", phone, now, 2600);
        if (hits >= 4) {
          this.objHits.cell_phone = [];
          this.emit(
            "video",
            "phone_detected",
            "high",
            phone.score,
            { detected_class: "cell phone", hits },
            [{ ...phone, label: "PHONE " + percent(phone.score) }],
            "PHONE DETECTED",
          );
        }
      } else if (secondScreen) {
        const hits = this.consistentHit("laptop", secondScreen, now, 2600);
        if (hits >= 4) {
          this.objHits.laptop = [];
          this.emit(
            "video",
            "phone_detected",
            "high",
            secondScreen.score,
            { detected_class: "second screen/device", hits },
            [
              {
                ...secondScreen,
                label: "DEVICE " + percent(secondScreen.score),
              },
            ],
            "SECOND DEVICE DETECTED",
          );
        }
      }

      if (book) {
        const hits = this.consistentHit("book", book, now, 2400);
        if (hits >= 3) {
          this.objHits.book = [];
          this.emit(
            "video",
            "book_detected",
            "medium",
            book.score,
            { detected_class: "book", hits },
            [{ ...book, label: "BOOK " + percent(book.score) }],
            "BOOK DETECTED",
          );
        }
      }

      const unique = [];
      for (const box of people.sort((a, b) => b.score - a.score))
        if (!unique.some((other) => duplicatePerson(box, other)))
          unique.push(box);
      if (this.streak("people", unique.length >= 2) >= 4) {
        this.counts.people = 0;
        const boxes = unique.map((box, i) => ({
          ...box,
          label: "PERSON " + (i + 1) + " " + percent(box.score),
        }));
        this.emit(
          "video",
          "multiple_persons",
          "high",
          unique[1].score,
          { count: unique.length },
          boxes,
          "MULTIPLE PERSONS",
        );
      }
    }

      const unique = [];
      for (const box of people.sort((a, b) => b.score - a.score))
        if (!unique.some((other) => duplicatePerson(box, other)))
          unique.push(box);
      if (this.streak("people", unique.length >= 2) >= 4) {
        this.counts.people = 0;
        const boxes = unique.map((box, i) => ({
          ...box,
          label: "PERSON " + (i + 1) + " " + percent(box.score),
        }));
        this.emit(
          "video",
          "multiple_persons",
          "high",
          unique[1].score,
          { count: unique.length },
          boxes,
          "MULTIPLE PERSONS",
        );
      }
    }
    audioCheck({ at, voiceMs, rms }) {
      if (Math.abs(this.audio.currentTime * 1000 - at) > 2000) return;
      const typing = performance.now() - (this.lastKey || 0) < 400;
      this.flags = this.flags.filter((p) => at - p.at < 3500);
      const sustainedMs = this.sensitive ? 1800 : 2200;
      const briefMs = this.sensitive ? 700 : 900;
      if (this.lastVoice && at - this.lastVoice >= 400) {
        if (!this.sustained && !typing && this.burst >= briefMs) {
          this.emit("audio", "brief_ambient_sound", "low", 0.55, {
            detector: "WebRTC VAD",
            voice_ms: this.burst,
            rms: Number(this.burstPeak.toFixed(4)),
          });
        }
        this.burst = 0;
        this.burstPeak = 0;
        this.sustained = false;
        this.lastVoice = 0;
      }
      if (voiceMs > 0) {
        this.flags.push({ at, voiceMs });
        this.lastVoice = at;
        this.burst += voiceMs;
        this.burstPeak = Math.max(this.burstPeak, rms);
        const total = this.flags.reduce((s, p) => s + p.voiceMs, 0);
        if (total >= sustainedMs && !this.sustained) {
          this.sustained = true;
          this.emit(
            "audio",
            "sustained_speech",
            "medium",
            Math.min(1, Math.max(0.55, total / 2400)),
            {
              detector: "WebRTC VAD",
              voice_ms: total,
              window_ms: 3500,
              rms: Number(this.burstPeak.toFixed(4)),
            },
            [],
            "SUSTAINED SPEECH",
          );
        }
      }
    }
    lock(reason, active) {
      if (active) this.locks.add(reason);
      else this.locks.delete(reason);
      const selected =
        ["fullscreen", "camera", "microphone"].find((r) => this.locks.has(r)) ||
        null;
      if (selected !== this.previousLock) {
        this.previousLock = selected;
        this.options.onLock?.(selected);
      }
    }
    checkScreen() {
      if (this.paused) return;
      const lost =
        !document.fullscreenElement ||
        window.innerWidth < screen.availWidth * 0.82 ||
        window.innerHeight < screen.availHeight * 0.78;
      this.lock("fullscreen", lost);
      if (lost && !this.screenWasLost)
        this.emit("browser", "fullscreen_exit", "medium", 1, {
          fullscreen: !!document.fullscreenElement,
          width: innerWidth,
          height: innerHeight,
        });
      this.screenWasLost = lost;
    }
    hardware(now) {
      if (this.paused) return;
      if (this.audio && this.audio.state === "suspended") {
        this.audio.resume().catch(() => {});
      }
      if (this.video.readyState >= 2) {
        const { luma, same } = this.pixels();
        if (luma < 8 || same) this.frameBad ??= now;
        else this.frameBad = null;
        this.frameLost = this.frameBad !== null && now - this.frameBad >= 3000;
      } else {
        this.frameBad ??= now;
        this.frameLost = now - this.frameBad >= 3000;
      }
      for (const [kind, reason] of [
        ["video", "camera"],
        ["audio", "microphone"],
      ]) {
        const track = this.stream.getTracks().find((t) => t.kind === kind);
        const bad =
          !track ||
          track.readyState !== "live" ||
          track.muted ||
          !track.enabled ||
          (kind === "audio" &&
            (this.audio.state !== "running" || now - this.lastPacket > 8000));
        if (bad) this.trackBad[kind] ??= now;
        else this.trackBad[kind] = null;
        const lost =
          (bad && now - this.trackBad[kind] >= 6000) ||
          (kind === "video" && this.frameLost);
        this.lock(reason, lost);
        if (lost)
          this.emit(kind, reason + "_lost", "medium", 1, {
            reason: bad ? "track_unavailable" : "dark_or_frozen_frame",
          });
      }
    }
    async recover() {
      if (this.recovering) return;
      this.recovering = true;
      try {
        await this.devices();
        await this.calibrateAudio();
        this.hardware(performance.now());
        if (this.video.readyState < 2 || this.pixels().luma < 8)
          this.lock("camera", true);
      } finally {
        this.recovering = false;
      }
    }
    every(ms, fn, channel) {
      let busy = false;
      this.timers.push(
        setInterval(() => {
          if (
            busy ||
            !this.running ||
            this.paused ||
            (this.recovering && channel !== "browser")
          )
            return;
          busy = true;
          try {
            fn(performance.now());
          } catch (error) {
            this.emit(channel, "monitoring_gap", "medium", 1, {
              reason: "check_error",
              check: fn.name,
              error: String(error.name),
            });
          } finally {
            busy = false;
          }
        }, ms),
      );
    }
    start() {
      if (!this.ready)
        throw Error("Complete the equipment check before beginning.");
      if (this.running) return;
      this.running = true;
      this.paused = false;
      this.startedAt = performance.now();
      this.lastTyping = 0;
      this.lastActivity = 0;
      this.lastKey = 0;
      this.lastPrimaryFaceBox = null;
      if (this.audio && this.audio.state === "suspended") {
        this.audio.resume().catch(() => {});
      }
      if (!this.object)
        this.emit("video", "monitoring_gap", "medium", 1, {
          reason: "object_model_unavailable",
        });
      this.every(
        250,
        (now) => {
          if (!document.hidden && this.video.readyState >= 2)
            this.faceCheck(now);
        },
        "video",
      );
      if (this.object) {
        let nextObjectDelay = 350;
        const runAdaptiveObject = () => {
          const timerId = setTimeout(() => {
            this.timers = this.timers.filter((id) => id !== timerId);
            if (!this.running) return;
            let dt = 0;
            if (
              !this.paused &&
              !this.recovering &&
              !document.hidden &&
              this.video.readyState >= 2
            ) {
              const t0 = performance.now();
              try {
                this.objectCheck(t0);
              } catch (error) {
                this.emit("video", "monitoring_gap", "medium", 1, {
                  reason: "check_error",
                  check: "objectCheck",
                  error: String(error.name),
                });
              }
              dt = performance.now() - t0;
            }
            const recentHit = performance.now() - this.lastObjectSeen < 5000;
            nextObjectDelay = Math.min(
              900,
              (recentHit ? 320 : 480) + Math.round(dt * 1.5),
            );
            runAdaptiveObject();
          }, nextObjectDelay);
          this.timers.push(timerId);
        };
        runAdaptiveObject();
      }

      this.every(2000, (now) => this.hardware(now), "video");
      this.every(2000, () => this.checkScreen(), "browser");
      this.checkScreen();
      let lastTick = Date.now();
      this.every(
        3000,
        () => {
          const now = Date.now(),
            elapsed = now - lastTick;
          lastTick = now;
          if (elapsed > 7500)
            this.emit("browser", "monitoring_gap", "medium", 1, {
              elapsed_ms: elapsed,
            });
        },
        "browser",
      );
      const on = (target, type, handler) =>
        target.addEventListener(type, handler, {
          capture: true,
          signal: this.controller.signal,
        });
      on(document, "fullscreenchange", () => {
        this.lastFullscreenChange = performance.now();
        this.checkScreen();
      });
      on(document, "visibilitychange", () => {
        if (document.hidden && !this.paused) {
          this.tabTime = performance.now();
          this.emit("browser", "tab_switch", "medium", 1);
        }
      });
      let blurTimer;
      on(window, "focus", () => clearTimeout(blurTimer));
      on(window, "blur", () => {
        clearTimeout(blurTimer);
        const at = performance.now();
        if (
          this.paused ||
          at - this.startedAt < 5000 ||
          at - (this.lastFullscreenChange || 0) < 1500
        )
          return;
        blurTimer = setTimeout(() => {
          if (
            !this.paused &&
            !document.hidden &&
            !document.hasFocus() &&
            !document.querySelector("dialog[open]") &&
            !this.locks.size &&
            Math.abs(at - (this.tabTime ?? -Infinity)) > 2000
          )
            this.emit("browser", "window_blur", "low", 1);
        }, 3000);
      });
      for (const type of ["copy", "cut", "paste", "drop", "contextmenu"])
        on(document, type, (e) => {
          e.preventDefault();
          this.emit(
            "browser",
            type === "contextmenu" ? "context_menu" : "copy_paste",
            type === "contextmenu" ? "low" : "medium",
            1,
            { action: type },
          );
        });
      on(document, "keydown", (e) => {
        this.lastKey = performance.now();
        const key = e.key.toLowerCase(),
          mod = e.ctrlKey || e.metaKey;
        const block =
          ["f12", "printscreen"].includes(key) ||
          (mod && ["c", "v", "x", "a", "p", "s", "u"].includes(key)) ||
          (mod && e.shiftKey && ["i", "j", "c", "k"].includes(key));
        if (block) {
          e.preventDefault();
          if (e.repeat) return;
          const clipboard = mod && ["c", "v", "x"].includes(key) && !e.shiftKey;
          this.emit(
            "browser",
            clipboard ? "copy_paste" : "blocked_shortcut",
            clipboard ? "medium" : "low",
            1,
            { key, shift: e.shiftKey, modifier: mod },
          );
          return;
        }
        if (
          e.target &&
          e.target.tagName === "TEXTAREA" &&
          (e.key.length === 1 || e.key === "Backspace" || e.key === "Enter")
        ) {
          this.lastTyping = performance.now();
        }
      });
      on(document, "pointerdown", () => {
        this.lastActivity = performance.now();
      });
    }
    stop() {
      removeCalDot();
      this.running = false;
      this.paused = false;
      this.ready = false;
      this.controller.abort();
      this.timers.forEach(clearInterval);
      this.timers = [];
      this.face?.close();
      this.object?.close();
      this.face = null;
      this.object = null;
      this.releaseDevices();
      if (this.video) this.video.srcObject = null;
    }
  }
  window.captureAnnotatedSnapshot = captureAnnotatedSnapshot;
  window.ExamEdge = ExamEdge;
})();

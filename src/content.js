(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const topLevelDocument = window === top;
  const documentToken = topLevelDocument
    ? (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`) : null;
  const seen = new Set();
  let dashScanTimer;
  let lastBilibiliDashSignature = "";
  let hasBilibiliRuntimePlayinfo = false;
  const initialDocumentPath = location.pathname;
  const remoteSeekUntil = new WeakMap();
  const webSeekTimers = new WeakMap();

  function installBilibiliMainWorldBridge() {
    if (!topLevelDocument || !/(?:^|\.)bilibili\.com$/i.test(location.hostname)) return;
    try {
      const script = document.createElement("script");
      script.src = api.runtime.getURL("src/adapters/traffic-main.js");
      script.dataset.mediatraceBridge = "bilibili";
      script.addEventListener("load", () => script.remove(), { once: true });
      script.addEventListener("error", () => script.remove(), { once: true });
      (document.documentElement || document.head).append(script);
    } catch { /* manifest MAIN-world injection may already be active */ }
  }

  installBilibiliMainWorldBridge();

  function m4sFileKey(rawUrl) {
    try { return decodeURIComponent(new URL(rawUrl, location.href).pathname.split("/").pop() ?? "").toLowerCase(); } catch { return ""; }
  }

  function collectDashMetadata(value, results, visited = new Set(), trackHint = null) {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    if (value.dash && typeof value.dash === "object") {
      if (Array.isArray(value.dash.video)) {
        for (const track of value.dash.video) collectDashMetadata(track, results, visited, "video");
      }
      if (Array.isArray(value.dash.audio)) {
        for (const track of value.dash.audio) collectDashMetadata(track, results, visited, "audio");
      }
    }
    const mediaUrl = value.baseUrl ?? value.base_url;
    const width = Number(value.width); const height = Number(value.height);
    const fileKey = typeof mediaUrl === "string" ? m4sFileKey(mediaUrl) : "";
    if (fileKey && /\.m4s$/i.test(fileKey)) {
      const mimeType = String(value.mimeType ?? value.mime_type ?? "").toLowerCase();
      const codecs = String(value.codecs ?? "").toLowerCase();
      const mediaTrack = trackHint ?? (mimeType.startsWith("audio/") || /^mp4a|^ec-3|^ac-3/.test(codecs)
        || /302\d{2}\.m4s$/i.test(fileKey) ? "audio" : "video");
      const resolvedUrl = new URL(mediaUrl, location.href).href;
      // A filename is useful for matching a captured request, but is not a
      // representation identity. Bilibili may reuse filenames across nested
      // playinfo branches/CDNs, which previously overwrote other qualities.
      const key = [mediaTrack, Number(value.id) || 0, codecs || "unknown",
        Number.isFinite(width) ? width : 0, Number.isFinite(height) ? height : 0,
        resolvedUrl].join("|").toLowerCase();
      results.set(key, { key, fileKey, url: resolvedUrl, mediaTrack, width, height,
        qualityId: Number(value.id) || null, bandwidth: Number(value.bandwidth) || 0,
        size: Number(value.size) || null,
        backupUrls: (value.backupUrl ?? value.backup_url ?? []).filter?.((url) => typeof url === "string") ?? [],
        frameRate: value.frameRate ?? value.frame_rate ?? null,
        codecs: value.codecs ?? null, mimeType: value.mimeType ?? value.mime_type ?? null });
    }
    for (const child of Object.values(value)) collectDashMetadata(child, results, visited, trackHint);
  }

  function collectQualityLabels(value, labels, visited = new Set()) {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    const qualities = value.accept_quality;
    const descriptions = value.accept_description;
    if (Array.isArray(qualities) && Array.isArray(descriptions)) {
      qualities.forEach((quality, index) => {
        const id = Number(quality); const label = descriptions[index];
        if (Number.isFinite(id) && typeof label === "string" && label.trim() && !labels.has(id)) labels.set(id, label.trim());
      });
    }
    if (Array.isArray(value.support_formats)) {
      for (const format of value.support_formats) {
        const id = Number(format?.quality);
        const label = format?.new_description ?? format?.description ?? format?.display_desc;
        if (Number.isFinite(id) && typeof label === "string" && label.trim() && !labels.has(id)) labels.set(id, label.trim());
      }
    }
    for (const child of Object.values(value)) collectQualityLabels(child, labels, visited);
  }

  function findDashDuration(value, visited = new Set()) {
    if (!value || typeof value !== "object" || visited.has(value)) return null;
    visited.add(value);
    if (value.dash && Array.isArray(value.dash.video) && Array.isArray(value.dash.audio)) {
      const duration = Number(value.dash.duration);
      if (Number.isFinite(duration) && duration > 0) return duration;
    }
    for (const child of Object.values(value)) {
      const duration = findDashDuration(child, visited);
      if (duration) return duration;
    }
    return null;
  }

  function assignedJson(scriptText, variableName = "__playinfo__") {
    const marker = scriptText.indexOf(variableName);
    if (marker < 0) return null;
    const start = scriptText.indexOf("{", marker >= 0 ? marker : 0);
    if (start < 0) return null;
    let depth = 0; let quoted = false; let escaped = false;
    for (let index = start; index < scriptText.length; index += 1) {
      const character = scriptText[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) {
        try { return JSON.parse(scriptText.slice(start, index + 1)); } catch { return null; }
      }
    }
    return null;
  }

  function scanBilibiliDashMetadata() {
    if (!/(?:^|\.)bilibili\.com$/i.test(location.hostname)) return;
    // Bilibili keeps the original SSR script in the DOM across SPA routes.
    // It is authoritative only for the document it was embedded into.
    if (location.pathname !== initialDocumentPath) return;
    const results = new Map();
    const qualityLabels = new Map();
    let dashDuration = null;
    let source = "traffic-fallback";
    for (const script of document.scripts) {
      const text = script.textContent ?? "";
      if (!text.includes("playurlSSRData")) continue;
      const data = assignedJson(text, "playurlSSRData");
      collectQualityLabels(data, qualityLabels);
      collectDashMetadata(data, results);
      dashDuration = dashDuration ?? findDashDuration(data);
    }
    if (results.size) source = "playurlSSRData";
    for (const script of document.scripts) {
      if (results.size) break;
      const text = script.textContent ?? "";
      if (!text.includes("baseUrl") && !text.includes("base_url")) continue;
      let data = null;
      try { data = script.type === "application/json" ? JSON.parse(text) : assignedJson(text); } catch { /* incomplete page JSON */ }
      collectQualityLabels(data, qualityLabels);
      collectDashMetadata(data, results);
      dashDuration = dashDuration ?? findDashDuration(data);
    }
    if (!results.size) return;
    for (const entry of results.values()) entry.qualityLabel = qualityLabels.get(Number(entry.qualityId)) ?? null;
    const signature = `${source}|${[...results.keys()].sort().join("|")}`;
    if (signature === lastBilibiliDashSignature) return;
    lastBilibiliDashSignature = signature;
    try {
      const pending = api.runtime.sendMessage({ type: "BILIBILI_DASH_METADATA", source,
        pageUrl: topLevelDocument ? location.href : null, documentToken,
        duration: dashDuration, entries: [...results.values()] });
      if (pending?.catch) pending.catch(() => {});
    } catch { /* extension context may have been invalidated */ }
  }

  function publishBilibiliDashData(data, source) {
    if (!data || typeof data !== "object") return;
    const results = new Map();
    const qualityLabels = new Map();
    collectQualityLabels(data, qualityLabels);
    collectDashMetadata(data, results);
    if (!results.size) return;
    for (const entry of results.values()) entry.qualityLabel = qualityLabels.get(Number(entry.qualityId)) ?? null;
    const signature = `${source}|${[...results.keys()].sort().join("|")}`;
    if (signature === lastBilibiliDashSignature) return;
    lastBilibiliDashSignature = signature;
    try {
      const pending = api.runtime.sendMessage({
        type: "BILIBILI_DASH_METADATA",
        source,
        pageUrl: topLevelDocument ? location.href : null,
        documentToken,
        duration: findDashDuration(data),
        entries: [...results.values()]
      });
      if (pending?.catch) pending.catch(() => {});
    } catch { /* extension context may have been invalidated */ }
  }

  function scheduleBilibiliDashScan() {
    clearTimeout(dashScanTimer);
    dashScanTimer = setTimeout(scanBilibiliDashMetadata, 120);
  }
  function report(rawUrl, source = "dom", contentType = "") {
    if (!rawUrl) return;
    let url;
    try { url = new URL(rawUrl, location.href).href; } catch { return; }
    let youtubeMedia = false; let declaredByUrl = false; let douyinPlay = false;
    try {
      const parsed = new URL(url);
      youtubeMedia = /(?:^|\.)googlevideo\.com$/i.test(parsed.hostname) && parsed.pathname.endsWith("/videoplayback");
      const mime = (parsed.searchParams.get("mime_type") ?? parsed.searchParams.get("mime") ?? "").toLowerCase();
      declaredByUrl = mime === "video_mp4" || mime.startsWith("video/mp4") || mime.includes("mpegurl");
      douyinPlay = /\/aweme\/v1\/play\/?$/i.test(parsed.pathname) && /(?:^|\.)(?:douyin|iesdouyin|amemv|snssdk)\.com$/i.test(parsed.hostname);
    } catch { /* invalid URL */ }
    const declaredMedia = /mpegurl|video\/mp4|video\/x-flv/i.test(contentType);
    if (url.startsWith("blob:") || url.startsWith("data:")) return;
    if (seen.has(url) || !youtubeMedia && !declaredMedia && !declaredByUrl && !douyinPlay && !(/\.(?:m3u8|mp4|flv|ts|m4s|cmfv|cmfa)(?:$|[?#])/i.test(url))) return;
    seen.add(url);
    try {
      const pending = api.runtime.sendMessage({ type: "DISCOVERED_URL", url, source, contentType,
        pageUrl: topLevelDocument ? location.href : null, documentToken });
      if (pending?.catch) pending.catch(() => {});
    } catch { /* extension context may have been invalidated */ }
  }
  function scan(root = document) {
    root.querySelectorAll?.("video").forEach((video) => { report(video.currentSrc, "video-current-src"); report(video.src, "video-src"); });
    root.querySelectorAll?.("video source[src], a[href]").forEach((node) => report(node.src || node.href));
  }
  function reportPlayingVideo(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    report(video.currentSrc, "video-current-src");
    report(video.src, "video-src");
    performance.getEntriesByType?.("resource").forEach((entry) => report(entry.name, "performance-playing"));
  }
  function observeNavigation() {
    if (window !== top) return;
    let currentUrl = location.href;
    const resetPageDiscoveryState = () => {
      seen.clear();
      lastBilibiliDashSignature = "";
      hasBilibiliRuntimePlayinfo = false;
      scheduleBilibiliDashScan();
    };
    const sendPageChanged = (url, reason, forceReset = false, changedAt = Date.now()) => {
      resetPageDiscoveryState();
      try {
        const pending = api.runtime.sendMessage({ type: "PAGE_NAVIGATED", url,
          reason, forceReset, changedAt, documentToken });
        if (pending?.catch) pending.catch(() => {});
      } catch { /* extension context may have been invalidated */ }
      queueMicrotask(() => scan());
    };
    // The MAIN-world bridge owns URL observation for every site. Keeping a
    // second History/polling implementation here caused the same route to be
    // committed twice with different timestamps.
    addEventListener("message", (event) => {
      if (event.source !== window) return;
      if (event.data?.type === "MEDIATRACE_PAGE_URL_CHANGING") {
        resetPageDiscoveryState();
        try {
          const pending = api.runtime.sendMessage({ type: "PAGE_NAVIGATION_STARTED",
            url: event.data.url, changedAt: event.data.changedAt, documentToken });
          if (pending?.catch) pending.catch(() => {});
        } catch { /* extension context may have been invalidated */ }
      } else if (event.data?.type === "MEDIATRACE_PAGE_URL_CHANGED") {
        let nextUrl;
        try { nextUrl = new URL(event.data.url, location.href).href; } catch { return; }
        currentUrl = nextUrl;
        sendPageChanged(nextUrl, "url-settled", false, event.data.changedAt);
      }
    });
  }
  function observeTraffic() {
    if (typeof PerformanceObserver !== "function") return;
    const handleRecords = (records) => {
      records.getEntries().forEach((entry) => report(entry.name, "performance"));
    };
    try {
      const observer = new PerformanceObserver(handleRecords);
      observer.observe({ type: "resource", buffered: true });
    } catch {
      // Safari 15 supports the older entryTypes form, not the newer buffered
      // single-type observation options used by current Chromium/Safari.
      try {
        const observer = new PerformanceObserver(handleRecords);
        observer.observe({ entryTypes: ["resource"] });
      } catch { /* resource timing observation is unavailable */ }
    }
    performance.getEntriesByType?.("resource").forEach((entry) => report(entry.name, "performance"));
  }
  function syncDlnaPosition() {
    if (window !== top || document.visibilityState !== "visible") return;
    try {
      const pending = api.runtime.sendMessage({ type: "GET_DLNA_POSITION" });
      if (!pending?.then) return;
      pending.then((state) => {
        const position = Number(state?.position);
        if (!state?.active || !Number.isFinite(position) || position < 0) return;
        const videos = [...document.querySelectorAll("video")].filter((video) => video.readyState > 0 && Number.isFinite(video.duration));
        const video = videos.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
        if (!video || Math.abs(video.currentTime - position) < 2) return;
        const target = Math.min(position, Math.max(0, video.duration - 0.05));
        remoteSeekUntil.set(video, { position: target, until: Date.now() + 1800 });
        try { video.currentTime = target; } catch { remoteSeekUntil.delete(video); return; }
        video.dispatchEvent(new CustomEvent("mediatrace-dlna-position", { detail: { position, duration: Number(state.duration) || null } }));
      }).catch(() => {});
    } catch { /* extension context may have been invalidated */ }
  }
  function forwardWebSeek(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || window !== top || document.visibilityState !== "visible") return;
    const remote = remoteSeekUntil.get(video);
    if (remote && Date.now() < remote.until && Math.abs(video.currentTime - remote.position) < 2) return;
    if (remote && Date.now() >= remote.until) remoteSeekUntil.delete(video);
    clearTimeout(webSeekTimers.get(video));
    webSeekTimers.set(video, setTimeout(() => {
      const position = Number(video.currentTime);
      if (!Number.isFinite(position) || position < 0) return;
      try {
        const pending = api.runtime.sendMessage({ type: "SEEK_DLNA", position });
        if (pending?.catch) pending.catch(() => {});
      } catch { /* extension context may have been invalidated */ }
    }, 180));
  }
  api.runtime.onMessage.addListener((message) => {
    if (message?.type === "SCAN_PAGE") { scan(); return Promise.resolve({ ok: true }); }
    return undefined;
  });
  if (topLevelDocument) {
    try {
      const pending = api.runtime.sendMessage({ type: "PAGE_DOCUMENT_STARTED", url: location.href,
        documentToken });
      if (pending?.catch) pending.catch(() => {});
    } catch { /* extension context may have been invalidated */ }
  }
  addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.type === "MEDIATRACE_DOUYU_MEDIA") {
      report(event.data.url, "douyu-player", event.data.contentType ?? "");
    } else if (event.data?.type === "MEDIATRACE_NETWORK_URL") {
      report(event.data.url, event.data.source ?? "page-network", event.data.contentType ?? "");
    } else if (event.data?.type === "MEDIATRACE_BILIBILI_PLAYINFO") {
      hasBilibiliRuntimePlayinfo = true;
      publishBilibiliDashData(event.data.data, event.data.source || "window.__playinfo__");
    }
  });
  new MutationObserver((mutations) => mutations.forEach((m) => {
    m.addedNodes.forEach((node) => { if (node.nodeType === 1) { report(node.src || node.href); scan(node); if (node.tagName === "SCRIPT" || node.querySelector?.("script")) scheduleBilibiliDashScan(); } });
    if (m.type === "attributes") report(m.target.src || m.target.href);
  })).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "href"] });
  observeNavigation();
  observeTraffic();
  for (const eventName of ["loadedmetadata", "play", "playing"]) document.addEventListener(eventName, reportPlayingVideo, true);
  scheduleBilibiliDashScan();
  setInterval(syncDlnaPosition, 4000);
  document.addEventListener("seeked", forwardWebSeek, true);
  addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") syncDlnaPosition(); });
  document.addEventListener("DOMContentLoaded", () => { scan(); scheduleBilibiliDashScan(); }, { once: true });
})();

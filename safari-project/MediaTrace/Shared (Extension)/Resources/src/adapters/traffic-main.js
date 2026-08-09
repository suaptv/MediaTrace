(() => {
  if (globalThis.__mediaTraceTrafficInstalled) return;
  Object.defineProperty(globalThis, "__mediaTraceTrafficInstalled", { value: true });

  const publish = (url, contentType = "", source = "page-network") => {
    if (typeof url !== "string" || !url || url.startsWith("blob:") || url.startsWith("data:")) return;
    try {
      postMessage({ type: "MEDIATRACE_NETWORK_URL", url: new URL(url, location.href).href, contentType, source }, "*");
    } catch { /* malformed or unsupported URL */ }
  };

  // Bilibili also exposes the resolved DASH payload as a runtime variable.
  // The regular content script runs in an isolated world, so forward it from
  // the page's MAIN world and let the existing DASH merger process it.
  const lastBilibiliPlayinfoSignatures = new Map();
  const isBilibiliPlayurlApi = (rawUrl) => {
    try {
      const parsed = new URL(rawUrl, location.href);
      return /(?:^|\.)bilibili\.com$/i.test(parsed.hostname)
        && /\/(?:x\/player|pgc\/player)\/(?:[^/]+\/)*playurl(?:\/|$)/i.test(parsed.pathname);
    } catch { return false; }
  };
  const publishBilibiliApiData = (data) => {
    if (!data || typeof data !== "object") return;
    try { postMessage({ type: "MEDIATRACE_BILIBILI_PLAYINFO", data, source: "window.playurl-api" }, "*"); }
    catch { /* response data may be temporarily non-cloneable */ }
  };
  const richestBilibiliDash = (root) => {
    let best = null;
    const visited = new Set();
    const walk = (value) => {
      if (!value || typeof value !== "object" || visited.has(value)) return;
      visited.add(value);
      const dash = value.dash;
      if (dash && typeof dash === "object") {
        const video = Array.isArray(dash.video) ? dash.video : [];
        const audio = Array.isArray(dash.audio) ? dash.audio : [];
        const score = video.length + audio.length;
        if (score > (best?.score ?? 0)) best = { dash, video, audio, score, owner: value };
      }
      for (const child of Object.values(value)) walk(child);
    };
    walk(root);
    return best;
  };
  const publishBilibiliPlayinfo = () => {
    if (!/(?:^|\.)bilibili\.com$/i.test(location.hostname)) return;
    const candidates = [
      ["playurlSSRData", globalThis.playurlSSRData],
      ["window.__playinfo__", globalThis.__playinfo__],
      ["window.playinfo", globalThis.playinfo]
    ];
    for (const [source, playinfo] of candidates) {
      if (!playinfo || typeof playinfo !== "object") continue;
      const payload = playinfo.data ?? playinfo;
      const richest = richestBilibiliDash(playinfo);
      const dash = richest?.dash;
      const video = richest?.video ?? [];
      const audio = richest?.audio ?? [];
      const signature = [richest?.owner?.quality ?? payload?.quality,
        richest?.owner?.timelength ?? payload?.timelength, dash?.duration,
        video.length, audio.length, video[0]?.baseUrl ?? video[0]?.base_url,
        audio[0]?.baseUrl ?? audio[0]?.base_url].join("|");
      // Do not include location.href: during SPA navigation Bilibili changes
      // the URL before replacing the global payload. Re-publishing the old
      // payload under the new URL would restore the previous video's list.
      if (!video.length && !audio.length || signature === lastBilibiliPlayinfoSignatures.get(source)) continue;
      lastBilibiliPlayinfoSignatures.set(source, signature);
      try { postMessage({ type: "MEDIATRACE_BILIBILI_PLAYINFO", data: playinfo, source }, "*"); }
      catch { /* the page may be replacing a temporarily non-cloneable value */ }
    }
  };

  // Patch the site's real History object in MAIN world. Safari content scripts
  // run in an isolated world and cannot reliably see a framework's route calls.
  if (globalThis === top) {
    let currentPageUrl = location.href;
    let observedPageUrl = currentPageUrl;
    let navigationTimer;
    const schedulePageNavigation = () => {
      if (location.href === observedPageUrl) return;
      observedPageUrl = location.href;
      clearTimeout(navigationTimer);
      const changedAt = Date.now();
      try { postMessage({ type: "MEDIATRACE_PAGE_URL_CHANGING", url: observedPageUrl, changedAt }, "*"); }
      catch { /* navigation bridge is unavailable */ }
      navigationTimer = setTimeout(() => {
        if (location.href === currentPageUrl) return;
        currentPageUrl = location.href;
        observedPageUrl = currentPageUrl;
        try { postMessage({ type: "MEDIATRACE_PAGE_URL_CHANGED", url: currentPageUrl, changedAt }, "*"); }
        catch { /* navigation bridge is unavailable */ }
      }, 2000);
    };
    for (const method of ["pushState", "replaceState"]) {
      const original = history[method];
      history[method] = function (...args) {
        const result = original.apply(this, args);
        schedulePageNavigation();
        return result;
      };
    }
    addEventListener("popstate", schedulePageNavigation);
    addEventListener("hashchange", schedulePageNavigation);
    setInterval(schedulePageNavigation, 2000);
  }

  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === "function") {
    globalThis.fetch = function (input, init) {
      const requestUrl = typeof input === "string" || input instanceof URL ? String(input) : input?.url;
      publish(requestUrl, "", "page-fetch-request");
      const pending = originalFetch.call(this, input, init);
      pending.then((response) => {
        try { publish(response.url || requestUrl, response.headers.get("content-type") || "", "page-fetch-response"); }
        catch { /* opaque response */ }
        if (isBilibiliPlayurlApi(response.url || requestUrl)) {
          try { response.clone().json().then(publishBilibiliApiData, () => {}); }
          catch { /* an opaque/consumed response cannot be cloned */ }
        }
      }, () => {});
      return pending;
    };
  }

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__mediaTraceRequestUrl = typeof url === "string" ? url : String(url);
    publish(this.__mediaTraceRequestUrl, "", "page-xhr-request");
    return originalOpen.call(this, method, url, ...rest);
  };
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("loadend", () => {
      let contentType = "";
      try { contentType = this.getResponseHeader("content-type") || ""; } catch { /* unavailable header */ }
      publish(this.responseURL || this.__mediaTraceRequestUrl, contentType, "page-xhr-response");
      if (isBilibiliPlayurlApi(this.responseURL || this.__mediaTraceRequestUrl)) {
        try {
          const data = this.responseType === "json" ? this.response
            : typeof this.responseText === "string" ? JSON.parse(this.responseText) : null;
          publishBilibiliApiData(data);
        } catch { /* unavailable or non-JSON response body */ }
      }
    }, { once: true });
    return originalSend.apply(this, args);
  };

  publishBilibiliPlayinfo();
  setInterval(publishBilibiliPlayinfo, 250);
})();

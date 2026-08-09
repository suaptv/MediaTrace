import { classifyUrl, getFlvInfo, getM3u8Info, getMp4Duration, inferDouyinMp4Track, inferM4sTrack, inferTencentM3u8, inferYouTubeTrack, isTencentIndexedSegment, isTencentSvpSegment, mediaRootKey, normalizeYouTubePlaybackUrl, segmentEndSeconds, selectPageBatchEntries, streamGroupKey, tencentVideoGroupKey, youkuPlaylistGroupKey, youkuVideoId, youtubePlaybackKey } from "./core/media.js";
import { castOverHttp, normalizeHeaders, parseDlnaDescription, playbackHeadersForPage, seekOverHttp } from "./core/dlna.js";

const api = globalThis.browser ?? globalThis.chrome;
const actionApi = api.action ?? api.browserAction;
const webRequestEnabled = globalThis.MEDIATRACE_WEB_REQUEST_ENABLED !== false;
const safariBuild = globalThis.MEDIATRACE_SAFARI_BUILD === true;
const byTab = new Map();
const hlsTabs = new Set();
const hlsSegmentGroupsByTab = new Map();
const hlsManifestChildGroupsByTab = new Map();
const hlsMediaRootsByTab = new Map();
const hlsChildPlaylistsByTab = new Map();
const pendingM4sByTab = new Map();
const pendingM4sTimers = new Map();
const bilibiliDashMetadataByTab = new Map();
const bilibiliSsrTabs = new Set();
const pageUrlByTab = new Map();
const tencentVideoTabs = new Set();
const requestHeadersByUrl = new Map();
const autoCastDeviceByTab = new Map();
const autoCastPendingTabs = new Set();
const autoCastTimers = new Map();
const autoCastInFlightTabs = new Set();
const dlnaSeekStateByTab = new Map();
const hydratedTabs = new Set();
const tabOperationQueues = new Map();
const tabResetPromises = new Map();
const documentTokenByTab = new Map();
const preparedDocumentByTab = new Map();
const pageGenerationByTab = new Map();
const pendingNavigationByTab = new Map();
const documentStartedAtByTab = new Map();
const documentSettleTimers = new Map();
const staleMediaUrlsByTab = new Map();
const recentTabByOrigin = new Map();
const NATIVE_APP_ID = "com.sjw.mediatrace";
const MAX_ITEMS = 150;
const METADATA_TIMEOUT_MS = 6000;
// The HLS manifest normally arrives before its fMP4 fragments. A short grace
// period only covers request-event reordering without delaying DASH discovery.
const M4S_CLASSIFY_DELAY_MS = 250;
// On a cold Bilibili load, network M4S requests often arrive before the page
// publishes playurlSSRData/__playinfo__. Buffer traffic for one fixed window;
// authoritative page data wins, and traffic is committed only as a fallback.
const BILIBILI_M4S_SETTLE_DELAY_MS = 3000;
let enabled = false;
let detectionPreferenceReady = false;
let lastDetectedAt = 0;

function nextDetectedAt() {
  lastDetectedAt = Math.max(Date.now(), lastDetectedAt + 1);
  return lastDetectedAt;
}

async function readDetectionPreference() {
  const fallback = { detectionPreference: null, detectionEnabled: null };
  const local = await api.storage.local.get(fallback).catch(() => fallback);
  const synced = api.storage.sync
    ? await api.storage.sync.get(fallback).catch(() => fallback)
    : fallback;
  const candidates = [local.detectionPreference, synced.detectionPreference]
    .filter((value) => value && typeof value.enabled === "boolean")
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  if (candidates.length) return Boolean(candidates[0].enabled);
  if (typeof local.detectionEnabled === "boolean") return local.detectionEnabled;
  if (typeof synced.detectionEnabled === "boolean") return synced.detectionEnabled;
  return false;
}

async function writeDetectionPreference(value) {
  const preference = { enabled: Boolean(value), updatedAt: Date.now() };
  const stored = { detectionEnabled: preference.enabled, detectionPreference: preference };
  await api.storage.local.set(stored);
  if (api.storage.sync) await api.storage.sync.set(stored).catch(() => undefined);
  return preference.enabled;
}

function createId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

const detectionPreferenceReadyPromise = readDetectionPreference().then((value) => {
  enabled = value;
  detectionPreferenceReady = true;
  updateBadge();
  return value;
}).catch(() => {
  // Fail closed, but release queued startup candidates so they do not remain
  // retained for the lifetime of a non-persistent background worker.
  enabled = false;
  detectionPreferenceReady = true;
  return false;
});

function updateBadge() {
  actionApi.setBadgeText({ text: "" });
  actionApi.setBadgeBackgroundColor({ color: "#007AFF" });
}

function updateTabBadge(tabId) {
  if (tabId == null || tabId < 0) return;
  const count = pendingNavigationByTab.get(tabId)?.baseline?.size ?? byTab.get(tabId)?.size ?? 0;
  const text = enabled ? (count > 99 ? "99+" : String(count)) : "";
  actionApi.setBadgeText({ tabId, text });
  actionApi.setBadgeBackgroundColor({ tabId, color: "#007AFF" });
}

function storeFor(tabId) {
  if (!byTab.has(tabId)) byTab.set(tabId, new Map());
  return byTab.get(tabId);
}

function mediaStorageKey(tabId) {
  return `mediaTab:${tabId}`;
}

function reconcileHlsSegments(tabId) {
  const store = storeFor(tabId);
  const groups = new Set([...store.values()].filter((item) => item?.kind === "m3u8").map((item) => streamGroupKey(item.url)));
  const mediaRoots = new Set([...store.values()].filter((item) => item?.kind === "m3u8").map((item) => mediaRootKey(item.url)));
  const childGroups = new Set([...store.values()].filter((item) => item?.kind === "m3u8")
    .flatMap((item) => Array.isArray(item.hlsChildGroups) ? item.hlsChildGroups : []));
  const childPlaylists = new Set([...store.values()].filter((item) => item?.kind === "m3u8")
    .flatMap((item) => Array.isArray(item.hlsChildPlaylists) ? item.hlsChildPlaylists : []));
  if (groups.size) hlsSegmentGroupsByTab.set(tabId, groups);
  else hlsSegmentGroupsByTab.delete(tabId);
  if (childGroups.size) hlsManifestChildGroupsByTab.set(tabId, childGroups);
  else hlsManifestChildGroupsByTab.delete(tabId);
  if (mediaRoots.size) hlsMediaRootsByTab.set(tabId, mediaRoots);
  else hlsMediaRootsByTab.delete(tabId);
  if (childPlaylists.size) hlsChildPlaylistsByTab.set(tabId, childPlaylists);
  else hlsChildPlaylistsByTab.delete(tabId);
  for (const [key, item] of store) {
    if (item?.kind === "m3u8" && childPlaylists.has(playlistKey(item.url))) { store.delete(key); continue; }
    if (["stream", "m4s"].includes(item?.kind) && (groups.has(streamGroupKey(item.url)) || childGroups.has(streamGroupKey(item.url)) || mediaRoots.has(mediaRootKey(item.url)))) store.delete(key);
  }
}

function playlistKey(rawUrl) {
  const url = new URL(rawUrl);
  return `${url.origin}${url.pathname}`;
}

function registerHlsChildPlaylists(tabId, parentItem, childUrls = []) {
  const keys = hlsChildPlaylistsByTab.get(tabId) ?? new Set();
  for (const url of childUrls) {
    try { keys.add(playlistKey(url)); } catch { /* malformed playlist URI */ }
  }
  if (keys.size) hlsChildPlaylistsByTab.set(tabId, keys);
  for (const [key, item] of storeFor(tabId)) {
    if (item.id !== parentItem.id && item.kind === "m3u8" && keys.has(playlistKey(item.url))) storeFor(tabId).delete(key);
  }
  updateTabBadge(tabId);
}

function registerHlsManifestChildren(tabId, segmentUrls = []) {
  const groups = hlsManifestChildGroupsByTab.get(tabId) ?? new Set();
  for (const url of segmentUrls) {
    try { groups.add(streamGroupKey(url)); } catch { /* malformed playlist URI */ }
  }
  if (groups.size) hlsManifestChildGroupsByTab.set(tabId, groups);
  const store = storeFor(tabId);
  for (const [key, item] of store) {
    if (!["stream", "m4s"].includes(item.kind)) continue;
    try { if (groups.has(streamGroupKey(item.url))) store.delete(key); } catch { /* malformed captured URL */ }
  }
  updateTabBadge(tabId);
}

async function hydrateTab(tabId) {
  if (hydratedTabs.has(tabId)) return storeFor(tabId);
  await tabResetPromises.get(tabId)?.catch(() => {});
  if (hydratedTabs.has(tabId)) return storeFor(tabId);
  const key = mediaStorageKey(tabId);
  const saved = (await api.storage.local.get({ [key]: [] }))?.[key];
  const currentPageUrl = pageUrlByTab.get(tabId) ?? "";
  const savedPageMatches = saved && !Array.isArray(saved) && saved.pageUrl === currentPageUrl;
  const hadGeneration = pageGenerationByTab.has(tabId);
  let currentGeneration = pageGenerationByTab.get(tabId);
  if (!currentGeneration && savedPageMatches) {
    currentGeneration = saved.generation || createId();
    pageGenerationByTab.set(tabId, currentGeneration);
  }
  // New snapshots are tied to the exact top-level URL. Legacy array snapshots
  // have no page identity and are intentionally discarded once the current URL
  // is known, otherwise a suspended Safari worker can restore the previous page.
  const savedEntries = Array.isArray(saved) ? (!currentPageUrl && !currentGeneration ? saved : [])
    : savedPageMatches
      && ((!hadGeneration && !saved.generation) || saved.generation === currentGeneration)
      && Array.isArray(saved?.entries) ? saved.entries : [];
  const entries = savedEntries.filter((entry) => Array.isArray(entry) && entry.length === 2);
  // Network listeners can capture media before the non-persistent background
  // has restored this tab. Keep those fresh entries instead of replacing them
  // with an older (often empty) storage snapshot when the popup opens.
  const live = byTab.get(tabId);
  byTab.set(tabId, new Map([...entries, ...(live ? live.entries() : [])]));
  reconcileHlsSegments(tabId);
  reconcileBilibiliDashTracks(tabId);
  hydratedTabs.add(tabId);
  return storeFor(tabId);
}

async function persistTab(tabId) {
  const generation = pageGenerationByTab.get(tabId) ?? createId();
  pageGenerationByTab.set(tabId, generation);
  await api.storage.local.set({ [mediaStorageKey(tabId)]: {
    generation,
    pageUrl: pageUrlByTab.get(tabId) ?? "",
    entries: [...storeFor(tabId).entries()]
  } });
}

function enqueueTabOperation(tabId, operation) {
  const previous = tabOperationQueues.get(tabId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  tabOperationQueues.set(tabId, next);
  next.finally(() => { if (tabOperationQueues.get(tabId) === next) tabOperationQueues.delete(tabId); });
  return next;
}

function headersToObject(headers = []) {
  // Chromium may preserve response-header casing on Windows (Content-Type),
  // while Safari commonly returns lowercase names. Normalize here so
  // extensionless media can always be classified from its MIME type.
  return Object.fromEntries(headers.map(({ name, value }) => [String(name).toLowerCase(), value ?? ""]));
}

function requestPageOrigin(details) {
  for (const value of [details.initiator, details.documentUrl, details.originUrl]) {
    try {
      const origin = new URL(value).origin;
      if (origin !== "null") return origin;
    } catch { /* unavailable request context */ }
  }
  return null;
}

function isTencentVideoPage(rawUrl) {
  try { return /(?:^|\.)v\.qq\.com$/i.test(new URL(rawUrl).hostname); } catch { return false; }
}

function isBilibiliPage(rawUrl) {
  try { return /(?:^|\.)bilibili\.com$/i.test(new URL(rawUrl).hostname); } catch { return false; }
}

function rememberRecentTab(tabId, rawUrl) {
  if (tabId == null || tabId < 0 || !rawUrl) return;
  try {
    const parsed = new URL(rawUrl);
    if (/^https?:$/.test(parsed.protocol)) recentTabByOrigin.set(parsed.origin, tabId);
  } catch { /* unavailable tab URL */ }
}

function comparablePageUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = "";
    return parsed.href;
  } catch { return ""; }
}

async function resolveWorkerTab(details) {
  const origin = requestPageOrigin(details);
  if (!origin) return null;
  let tabs;
  try { tabs = await api.tabs.query({}); } catch { return null; }
  const matches = tabs.filter((tab) => {
    try { return tab.id != null && new URL(tab.url).origin === origin; } catch { return false; }
  });
  if (matches.length === 1) return matches[0].id;
  const contextUrls = [details.documentUrl, details.originUrl]
    .map(comparablePageUrl).filter(Boolean);
  const exactMatches = matches.filter((tab) => {
    const knownUrls = [tab.url, pageUrlByTab.get(tab.id)].map(comparablePageUrl).filter(Boolean);
    return contextUrls.some((url) => knownUrls.includes(url));
  });
  if (exactMatches.length === 1) return exactMatches[0].id;
  // With Safari's "Open pages in tabs: Never" setting, each browser window
  // has its own active tab. Query the frontmost window instead of treating all
  // active tabs across all windows as equivalent. Do this live because an MV3
  // background worker may have slept through the window-created event.
  try {
    const focusedWindow = await api.windows?.getLastFocused?.();
    const focusedMatches = matches.filter((tab) => tab.windowId === focusedWindow?.id);
    const focusedActive = focusedMatches.filter((tab) => tab.active);
    if (focusedActive.length === 1) {
      recentTabByOrigin.set(origin, focusedActive[0].id);
      return focusedActive[0].id;
    }
    if (focusedMatches.length === 1) {
      recentTabByOrigin.set(origin, focusedMatches[0].id);
      return focusedMatches[0].id;
    }
  } catch { /* windows API unavailable; continue with recorded tab state */ }
  const recentTabId = recentTabByOrigin.get(origin);
  if (matches.some((tab) => tab.id === recentTabId)) return recentTabId;
  const activeMatches = matches.filter((tab) => tab.active);
  return activeMatches.length === 1 ? activeMatches[0].id : null;
}

function addNetworkCandidate(details, contentType = "") {
  // Do not check `enabled` here. On a cold non-persistent worker the setting
  // has not been restored yet; addCandidate queues these first requests until
  // detectionPreferenceReadyPromise settles, then applies the real setting.
  if (!classifyUrl(details.url, contentType)) return;
  if (details.tabId >= 0) {
    if ([details.initiator, details.documentUrl, details.originUrl].some(isTencentVideoPage)) {
      tencentVideoTabs.add(details.tabId);
    }
    addCandidate(details.tabId, details.url, contentType, "network");
    return;
  }
  // Requests started by a page Service Worker can arrive with tabId = -1.
  // Only recover them when their initiator maps unambiguously to one page tab.
  void resolveWorkerTab(details).then((tabId) => {
    if (tabId == null) return;
    if ([details.initiator, details.documentUrl, details.originUrl].some(isTencentVideoPage)) {
      tencentVideoTabs.add(tabId);
    }
    addCandidate(tabId, details.url, contentType, "worker-network");
  });
}

function clearPendingM4s(tabId) {
  const timer = pendingM4sTimers.get(tabId);
  if (timer != null) clearTimeout(timer);
  pendingM4sTimers.delete(tabId);
  pendingM4sByTab.delete(tabId);
}

function staleMediaKeys(url, kind = "") {
  const keys = [url];
  try {
    // Segment URLs usually change continuously. Suppress their whole stream
    // group after a clear, otherwise the next TS fragment immediately makes
    // the list appear populated again.
    if (kind === "stream") keys.push(`stream:${streamGroupKey(url)}`);
    if (kind === "youtube") keys.push(`youtube:${youtubePlaybackKey(url) ?? url}`);
  } catch { /* malformed captured URL */ }
  return keys;
}

function resetTab(tabId, suppressExisting = false, reason = "unspecified") {
  if (suppressExisting) {
    const staleUrls = staleMediaUrlsByTab.get(tabId) ?? new Set();
    for (const item of byTab.get(tabId)?.values() ?? []) {
      if (item?.url) for (const key of staleMediaKeys(item.url, item.kind)) staleUrls.add(key);
      if (item?.audioUrl) for (const key of staleMediaKeys(item.audioUrl)) staleUrls.add(key);
    }
    staleMediaUrlsByTab.set(tabId, staleUrls);
  } else staleMediaUrlsByTab.delete(tabId);
  pageGenerationByTab.set(tabId, createId());
  pendingNavigationByTab.delete(tabId);
  const documentSettleTimer = documentSettleTimers.get(tabId);
  if (documentSettleTimer) clearTimeout(documentSettleTimer);
  documentSettleTimers.delete(tabId);
  byTab.delete(tabId);
  hydratedTabs.delete(tabId);
  const removal = api.storage.local.remove(mediaStorageKey(tabId));
  tabResetPromises.set(tabId, removal);
  void removal.finally(() => { if (tabResetPromises.get(tabId) === removal) tabResetPromises.delete(tabId); });
  hlsTabs.delete(tabId);
  hlsSegmentGroupsByTab.delete(tabId);
  hlsManifestChildGroupsByTab.delete(tabId);
  hlsMediaRootsByTab.delete(tabId);
  hlsChildPlaylistsByTab.delete(tabId);
  clearPendingM4s(tabId);
  bilibiliDashMetadataByTab.delete(tabId);
  bilibiliSsrTabs.delete(tabId);
  dlnaSeekStateByTab.delete(tabId);
  updateTabBadge(tabId);
  notifyPopupMediaChanged(tabId);
}

function notifyPopupMediaChanged(tabId) {
  try {
    const pending = api.runtime.sendMessage({ type: "MEDIA_UPDATED", tabId });
    if (pending?.catch) pending.catch(() => {});
  } catch { /* popup is closed */ }
}

function beginNavigationBatch(tabId, url, changedAt = Date.now(), force = false) {
  if (tabId == null || tabId < 0 || !url || (!force && pageUrlByTab.get(tabId) === url)) return;
  const current = pendingNavigationByTab.get(tabId);
  pendingNavigationByTab.set(tabId, {
    url,
    changedAt: Math.min(Number(current?.changedAt) || Number(changedAt) || Date.now(), Number(changedAt) || Date.now()),
    baseline: current?.baseline ?? new Map(storeFor(tabId))
  });
}

function commitNavigationBatch(tabId, url, changedAt = Date.now(), reason = "navigation-settled") {
  if (tabId == null || tabId < 0 || !url) return;
  const pending = pendingNavigationByTab.get(tabId);
  if (!pending && pageUrlByTab.get(tabId) === url) return;
  const boundary = Number(pending?.changedAt) || Number(changedAt) || Date.now();
  const current = storeFor(tabId);
  const documentStartedAt = Number(documentStartedAtByTab.get(tabId) || 0);
  const initialCanonicalization = documentStartedAt > 0 && boundary - documentStartedAt < 10000;
  const nextEntries = selectPageBatchEntries(current.entries(), boundary, initialCanonicalization);
  pageUrlByTab.set(tabId, url);
  rememberRecentTab(tabId, url);
  pageGenerationByTab.set(tabId, createId());
  byTab.set(tabId, new Map(nextEntries));
  for (const item of storeFor(tabId).values()) item.pageUrl = url;
  pendingNavigationByTab.delete(tabId);
  hydratedTabs.add(tabId);
  staleMediaUrlsByTab.delete(tabId);
  reconcileHlsSegments(tabId);
  reconcileBilibiliDashTracks(tabId);
  updateTabBadge(tabId);
  void persistTab(tabId);
  notifyPopupMediaChanged(tabId);
}

function resetAllTabs() {
  for (const timer of pendingM4sTimers.values()) clearTimeout(timer);
  pendingM4sTimers.clear();
  pendingM4sByTab.clear();
  bilibiliDashMetadataByTab.clear();
  bilibiliSsrTabs.clear();
  hlsTabs.clear();
  hlsSegmentGroupsByTab.clear();
  hlsManifestChildGroupsByTab.clear();
  hlsMediaRootsByTab.clear();
  hlsChildPlaylistsByTab.clear();
  pageUrlByTab.clear();
  pageGenerationByTab.clear();
  staleMediaUrlsByTab.clear();
  recentTabByOrigin.clear();
  tencentVideoTabs.clear();
  byTab.clear();
  hydratedTabs.clear();
  tabResetPromises.clear();
  documentTokenByTab.clear();
  preparedDocumentByTab.clear();
  pendingNavigationByTab.clear();
  documentStartedAtByTab.clear();
  for (const timer of documentSettleTimers.values()) clearTimeout(timer);
  documentSettleTimers.clear();
  void api.storage.local.get(null).then((values) => api.storage.local.remove(
    Object.keys(values).filter((key) => key.startsWith("mediaTab:"))
  ));
  for (const timer of autoCastTimers.values()) clearTimeout(timer);
  autoCastTimers.clear();
  autoCastPendingTabs.clear();
  autoCastDeviceByTab.clear();
}

function commitCandidate(tabId, url, contentType, source, kind, requestHeaders = {}, deferEffects = false) {
  const store = storeFor(tabId);
  if (kind === "youtube") url = normalizeYouTubePlaybackUrl(url);
  const itemPageUrl = pageUrlByTab.get(tabId) ?? "";
  const youkuVid = youkuVideoId(url);
  if (youkuVid && kind !== "m3u8" && store.has(`youku:${youkuVid}`)) return;
  // Once the first playlist for a Youku vid arrives it becomes the single
  // canonical item. Remove earlier MP4/segment candidates carrying that vid.
  if (youkuVid && kind === "m3u8") {
    for (const [candidateKey, candidate] of store) {
      if (candidate.kind !== "m3u8" && youkuVideoId(candidate.url) === youkuVid) store.delete(candidateKey);
    }
  }
  const key = kind === "m3u8"
    ? youkuPlaylistGroupKey(url) ?? tencentVideoGroupKey(url, source === "tencent-ts-derived" || tencentVideoTabs.has(tabId)) ?? url
    : kind === "stream" ? streamGroupKey(url) : kind === "youtube" ? youtubePlaybackKey(url) ?? url : url;
  let existing = store.get(key);
  // A media URL may be reused across episodes or arrive after a missed Safari
  // navigation event. Never merge entries across different top-level pages.
  if (existing && existing.pageUrl !== itemPageUrl) {
    store.delete(key);
    existing = null;
  }
  if (existing && kind === "stream") {
    existing.url = url;
    existing.segmentCount += 1;
    existing.detectedAt = nextDetectedAt();
    existing.duration = Math.max(existing.duration ?? 0, segmentEndSeconds(url) ?? 0) || null;
    notifyPopupMediaChanged(tabId);
    return;
  }
  if (existing) {
    existing.requestHeaders = { ...existing.requestHeaders, ...normalizeHeaders(requestHeaders) };
    if (kind === "m4s") {
      const inferred = inferM4sTrack(url, contentType);
      if (inferred !== "unknown") existing.mediaTrack = inferred;
    } else if (kind === "youtube") {
      const inferred = inferYouTubeTrack(url);
      if (inferred !== "unknown") existing.mediaTrack = inferred;
    } else if (kind === "mp4") {
      const inferred = inferDouyinMp4Track(url, contentType);
      if (inferred !== "unknown") existing.mediaTrack = inferred;
    }
    return;
  }
  const hostname = new URL(url).hostname;
  const m4sKey = kind === "m4s" ? decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "").toLowerCase() : "";
  const dashMetadata = m4sKey ? bilibiliDashMetadataByTab.get(tabId)?.get(m4sKey) : null;
  const item = {
    id: createId(), url, kind, source, domain: hostname,
    pageUrl: itemPageUrl,
    duration: kind === "stream" ? segmentEndSeconds(url) : null,
    streamType: kind === "stream" ? "live" : null,
    mediaTrack: kind === "m4s" ? inferM4sTrack(url, contentType) : kind === "youtube" ? inferYouTubeTrack(url) : kind === "mp4" ? inferDouyinMp4Track(url, contentType) : null,
    resolution: dashMetadata ? { width: dashMetadata.width, height: dashMetadata.height } : null,
    qualityId: dashMetadata?.qualityId ?? null,
    qualityLabel: dashMetadata?.qualityLabel ?? null,
    frameRate: dashMetadata?.frameRate ?? null,
    codecs: dashMetadata?.codecs ?? null,
    // DASH/M4S on protected sites is validated with a small native Range
    // request so Referer/Cookie/User-Agent are not stripped by browser fetch.
    status: ["stream", "youtube"].includes(kind) ? "ready" : "idle", error: null, bytesRead: null,
    segmentCount: kind === "stream" ? 1 : null, detectedAt: nextDetectedAt(),
    requestHeaders: normalizeHeaders(requestHeaders)
  };
  store.set(key, item);
  while (store.size > MAX_ITEMS) store.delete(store.keys().next().value);
  if (!deferEffects) {
    updateTabBadge(tabId);
    maybeAutoCast(tabId, item);
    notifyPopupMediaChanged(tabId);
  }
}

function maybeAutoCast(tabId, item) {
  if (!["m3u8", "mp4", "flv", "youtube"].includes(item.kind)) return;
  const previous = autoCastTimers.get(tabId);
  if (previous) clearTimeout(previous);
  autoCastTimers.set(tabId, setTimeout(async () => {
    autoCastTimers.delete(tabId);
    if (autoCastInFlightTabs.has(tabId)) return;
    const settings = await getDlnaSettings();
    if (!settings.dlnaAutoCastNext) return;
    const session = settings.dlnaAutoCastSessions?.[String(tabId)];
    const currentPageUrl = pageUrlByTab.get(tabId) ?? "";
    const deviceId = session?.deviceId ?? settings.dlnaAutoCastDeviceId ?? settings.dlnaSelectedDeviceId;
    if (!deviceId) return;
    if (session?.pageUrl === currentPageUrl && session?.mediaUrl === item.url) return;
    autoCastInFlightTabs.add(tabId);
    try { await castDlna({ tabId, mediaId: item.id, deviceId }); }
    catch { /* keep normal detection independent from optional auto-cast */ }
    finally { autoCastInFlightTabs.delete(tabId); }
  }, 800));
}

function flushPendingM4s(tabId) {
  pendingM4sTimers.delete(tabId);
  const pending = pendingM4sByTab.get(tabId);
  pendingM4sByTab.delete(tabId);
  if (!enabled || hlsTabs.has(tabId) || !pending) return;
  for (const candidate of pending.values()) {
    commitCandidate(tabId, candidate.url, candidate.contentType, candidate.source, "m4s", {}, true);
  }
  reconcileBilibiliDashTracks(tabId);
  const isBilibili = isBilibiliPage(pageUrlByTab.get(tabId)) || [...pending.values()].some((candidate) => {
    try { return /(?:^|\.)bilivideo\.(?:com|cn)$/i.test(new URL(candidate.url).hostname); } catch { return false; }
  });
  if (isBilibili) {
    for (const item of storeFor(tabId).values()) {
      if (item.kind === "m4s") item.status = "ready";
    }
  }
  updateTabBadge(tabId);
  void persistTab(tabId);
  notifyPopupMediaChanged(tabId);
}

function reconcileBilibiliDashTracks(tabId) {
  const store = storeFor(tabId);
  const items = [...store.values()].filter((item) => item.kind === "m4s");
  const belongsToBilibili = isBilibiliPage(pageUrlByTab.get(tabId))
    || items.some((item) => { try { return /(?:^|\.)bilivideo\.com$/i.test(new URL(item.url).hostname); } catch { return false; } });
  if (!belongsToBilibili) return;
  const videos = items.filter((item) => item.mediaTrack === "video");
  const audios = items.filter((item) => item.mediaTrack === "audio");
  if (!videos.length || !audios.length) return;
  const audioRank = (item) => {
    const match = item.url.match(/-1-(30280|30232|30216)\.m4s/i);
    return match?.[1] === "30280" ? 3 : match?.[1] === "30232" ? 2 : match?.[1] === "30216" ? 1 : 0;
  };
  const audio = audios.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0)
    || audioRank(b) - audioRank(a) || b.detectedAt - a.detectedAt)[0];
  for (const video of videos) {
    video.audioUrl = audio.url;
    video.audioQualityId = audio.qualityId ?? null;
    video.audioCodecs = audio.codecs ?? null;
    video.audioBackupUrls = Array.isArray(audio.backupUrls) ? audio.backupUrls : [];
    video.requestHeaders = { ...audio.requestHeaders, ...video.requestHeaders };
  }
  for (const [key, item] of store) {
    if (item.kind === "m4s" && item.mediaTrack === "audio") store.delete(key);
  }
  updateTabBadge(tabId);
}

function reconcileDouyinMp4Tracks(tabId) {
  const store = storeFor(tabId);
  const items = [...store.values()].filter((item) => item.kind === "mp4" && ["video", "audio"].includes(item.mediaTrack));
  const videos = items.filter((item) => item.mediaTrack === "video");
  const audios = items.filter((item) => item.mediaTrack === "audio");
  if (!videos.length || !audios.length) return;
  const sessionKey = (item) => {
    try {
      const parsed = new URL(item.url);
      return parsed.searchParams.get("l") || parsed.searchParams.get("dy_q") || "";
    } catch { return ""; }
  };
  for (const video of videos) {
    const key = sessionKey(video);
    const audio = audios.filter((candidate) => !key || sessionKey(candidate) === key)
      .sort((a, b) => Math.abs(a.detectedAt - video.detectedAt) - Math.abs(b.detectedAt - video.detectedAt))[0];
    if (!audio) continue;
    video.audioUrl = audio.url;
    video.requestHeaders = { ...audio.requestHeaders, ...video.requestHeaders };
  }
  for (const [key, item] of store) {
    if (item.kind === "mp4" && item.mediaTrack === "audio" && videos.some((video) => video.audioUrl === item.url)) store.delete(key);
  }
  updateTabBadge(tabId);
}

function reconcileYouTubeTracks(tabId) {
  const store = storeFor(tabId);
  const items = [...store.values()].filter((item) => item.kind === "youtube");
  const videos = items.filter((item) => item.mediaTrack === "video");
  const audios = items.filter((item) => item.mediaTrack === "audio");
  if (!videos.length || !audios.length) return;
  for (const video of videos) {
    const audio = audios.slice().sort((a, b) => Math.abs(a.detectedAt - video.detectedAt) - Math.abs(b.detectedAt - video.detectedAt))[0];
    video.audioUrl = audio.url;
    video.requestHeaders = { ...audio.requestHeaders, ...video.requestHeaders };
  }
  for (const [key, item] of store) {
    if (item.kind === "youtube" && item.mediaTrack === "audio" && videos.some((video) => video.audioUrl === item.url)) store.delete(key);
  }
  updateTabBadge(tabId);
}

function queueM4s(tabId, url, contentType, source) {
  let pending = pendingM4sByTab.get(tabId);
  if (!pending) {
    pending = new Map();
    pendingM4sByTab.set(tabId, pending);
  }
  const previous = pending.get(url);
  pending.set(url, {
    url,
    contentType: contentType || previous?.contentType || "",
    source: previous?.source ?? source
  });
  const isBilibili = isBilibiliPage(pageUrlByTab.get(tabId)) || (() => {
    try { return /(?:^|\.)bilivideo\.(?:com|cn)$/i.test(new URL(url).hostname); } catch { return false; }
  })();
  const existingTimer = pendingM4sTimers.get(tabId);
  if (existingTimer == null) {
    const delay = isBilibili ? BILIBILI_M4S_SETTLE_DELAY_MS : M4S_CLASSIFY_DELAY_MS;
    pendingM4sTimers.set(tabId, setTimeout(() => flushPendingM4s(tabId), delay));
  }
}

function addCandidate(tabId, url, contentType = "", source = "network", requestHeaders = requestHeadersByUrl.get(url) ?? {}) {
  if (tabId < 0) return;
  if (!detectionPreferenceReady) {
    const queuedPageUrl = pageUrlByTab.get(tabId) ?? "";
    void detectionPreferenceReadyPromise.then(() => {
      // Do not replay a startup request into a different page when navigation
      // completed while Safari/Chromium storage was still initializing.
      if (queuedPageUrl && pageUrlByTab.get(tabId) !== queuedPageUrl) return;
      addCandidate(tabId, url, contentType, source, requestHeaders);
    });
    return;
  }
  if (!enabled) return;
  const kind = classifyUrl(url, contentType);
  if (!kind) return;
  const fromTencentPage = tencentVideoTabs.has(tabId) || isTencentVideoPage(pageUrlByTab.get(tabId));

  if (kind === "stream") {
    // Tencent exposes signed TS requests first. Convert those requests before
    // applying generic stream-group suppression; Tencent episodes can share a
    // broad CDN group even though their derived playlists are different.
    const inferredPlaylist = inferTencentM3u8(url, fromTencentPage);
    if (inferredPlaylist) {
      addCandidate(tabId, inferredPlaylist, "application/vnd.apple.mpegurl", "tencent-ts-derived");
      return;
    }
  }

  const staleUrls = staleMediaUrlsByTab.get(tabId);
  if (staleUrls && staleMediaKeys(url, kind).some((key) => staleUrls.has(key))) return;

  if (kind === "stream") {
    // Tencent SVP segments are implementation details, not playable entries.
    // If an unfamiliar filename cannot be converted, keep it out of the store.
    if (isTencentSvpSegment(url) || fromTencentPage && isTencentIndexedSegment(url)) return;
    // HLS transport-stream fragments are implementation details. Once the
    // playlist for the same CDN directory is known, never add its TS files.
    if (hlsSegmentGroupsByTab.get(tabId)?.has(streamGroupKey(url)) || hlsManifestChildGroupsByTab.get(tabId)?.has(streamGroupKey(url)) || hlsMediaRootsByTab.get(tabId)?.has(mediaRootKey(url))) return;
  }

  // An M4S request may be either a standalone DASH track or an fMP4 HLS
  // fragment. Keep it outside the result store until the tab is classified.
  if (kind === "m3u8") {
    if (hlsChildPlaylistsByTab.get(tabId)?.has(playlistKey(url))) return;
    hlsTabs.add(tabId);
    clearPendingM4s(tabId);
    commitCandidate(tabId, url, contentType, source, kind, requestHeaders);
    reconcileHlsSegments(tabId);
    updateTabBadge(tabId);
    return;
  }
  if (kind === "m4s") {
    const fromBilibili = isBilibiliPage(pageUrlByTab.get(tabId)) || (() => {
      try { return /(?:^|\.)bilivideo\.(?:com|cn)$/i.test(new URL(url).hostname); } catch { return false; }
    })();
    // Safari uses Bilibili's complete page JSON exclusively. Do not let
    // request-level M4S traffic create a second, inconsistent result path.
    if (safariBuild && fromBilibili) return;
    // playurlSSRData is authoritative on Bilibili. Once available, ignore
    // request-level M4S discoveries so the popup only contains logical pairs.
    if (bilibiliSsrTabs.has(tabId)) return;
    if (hlsManifestChildGroupsByTab.get(tabId)?.has(streamGroupKey(url)) || hlsMediaRootsByTab.get(tabId)?.has(mediaRootKey(url))) return;
    if (!hlsTabs.has(tabId)) queueM4s(tabId, url, contentType, source);
    return;
  }
  commitCandidate(tabId, url, contentType, source, kind, requestHeaders);
  if (kind === "mp4" && inferDouyinMp4Track(url, contentType) !== "unknown") reconcileDouyinMp4Tracks(tabId);
  if (kind === "youtube") reconcileYouTubeTracks(tabId);
}

function rememberRequestHeaders(details) {
  const headers = normalizeHeaders(headersToObject(details.requestHeaders));
  if (!Object.keys(headers).length) return;
  requestHeadersByUrl.set(details.url, headers);
  if (requestHeadersByUrl.size > 500) requestHeadersByUrl.delete(requestHeadersByUrl.keys().next().value);
}

if (webRequestEnabled && api.webRequest) {
  try {
    api.webRequest.onBeforeSendHeaders.addListener(rememberRequestHeaders, { urls: ["<all_urls>"] }, ["requestHeaders", "extraHeaders"]);
  } catch {
    api.webRequest.onBeforeSendHeaders.addListener(rememberRequestHeaders, { urls: ["<all_urls>"] }, ["requestHeaders"]);
  }

  api.webRequest.onHeadersReceived.addListener(
    (details) => addNetworkCandidate(details, headersToObject(details.responseHeaders)["content-type"]),
    { urls: ["<all_urls>"] }, ["responseHeaders"]
  );

  // Capture requests as soon as the page starts them. This works for fetch/XHR,
  // media elements, service workers, and signed segment URLs without useful headers.
  api.webRequest.onBeforeRequest.addListener(
    (details) => addNetworkCandidate(details),
    { urls: ["<all_urls>"] }
  );
}

api.tabs.onRemoved.addListener((tabId) => {
  resetTab(tabId, false, "tabs.onRemoved");
  for (const [origin, recentTabId] of recentTabByOrigin) {
    if (recentTabId === tabId) recentTabByOrigin.delete(origin);
  }
  documentTokenByTab.delete(tabId);
  preparedDocumentByTab.delete(tabId);
  pageUrlByTab.delete(tabId);
  pageGenerationByTab.delete(tabId);
  staleMediaUrlsByTab.delete(tabId);
  tencentVideoTabs.delete(tabId);
  autoCastDeviceByTab.delete(tabId);
  autoCastPendingTabs.delete(tabId);
  const timer = autoCastTimers.get(tabId); if (timer) clearTimeout(timer);
  autoCastTimers.delete(tabId);
  void getDlnaSettings().then((settings) => {
    const sessions = { ...(settings.dlnaAutoCastSessions ?? {}) };
    delete sessions[String(tabId)];
    return api.storage.local.set({ dlnaAutoCastSessions: sessions });
  });
});
if (api.tabs.onActivated?.addListener) {
  api.tabs.onActivated.addListener(({ tabId }) => {
    void api.tabs.get(tabId).then((tab) => rememberRecentTab(tabId, tab.url), () => {});
  });
}
api.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url && pageUrlByTab.get(tabId) !== info.url) {
    beginNavigationBatch(tabId, info.url);
  }
});

if (api.webNavigation?.onHistoryStateUpdated?.addListener) {
  api.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.frameId === 0) beginNavigationBatch(details.tabId, details.url);
  });
}
if (api.webNavigation?.onReferenceFragmentUpdated?.addListener) {
  api.webNavigation.onReferenceFragmentUpdated.addListener((details) => {
    if (details.frameId === 0) beginNavigationBatch(details.tabId, details.url);
  });
}

async function enrich(tabId, item) {
  if (!item || item.status === "ready" || item.status === "error") return;
  if (item.status === "loading" && Date.now() - (item.loadingStartedAt ?? 0) < METADATA_TIMEOUT_MS + 1000) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
  item.status = "loading"; item.error = null; item.loadingStartedAt = Date.now();
  try {
    const pageUrl = pageUrlByTab.get(tabId);
    const playbackHeaders = playbackHeadersForPage(pageUrl, item.requestHeaders);
    if (!playbackHeaders["User-Agent"] && navigator.userAgent) playbackHeaders["User-Agent"] = navigator.userAgent;
    const protectedSite = (() => {
      try { return /(?:^|\.)(?:mgtv|xiaohongshu|bilibili|douyin|iesdouyin)\.com$/i.test(new URL(pageUrl).hostname); } catch { return false; }
    })();
    const decodeBase64 = (value) => {
      const binary = atob(value); const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return bytes.buffer;
    };
    const nativeRange = async (url, range) => {
      const response = await nativeDlna({ action: "fetchBytes", url, range, headers: playbackHeaders, maxBytes: 1024 * 1024 });
      return { buffer: decodeBase64(response.base64 ?? ""), partial: Boolean(response.partial) };
    };
    if (item.kind === "m3u8") {
      const result = await getM3u8Info(item.url, controller.signal, protectedSite ? {
        fetchText: async (url) => {
          // Browser fetch APIs can suppress forbidden Referer/Origin headers.
          // Use the signed native bridge for MGTV metadata so the request sent
          // to the CDN exactly matches the site's playback requirements.
          const response = await nativeDlna({ action: "fetchText", url, headers: playbackHeaders });
          return response.text ?? "";
        }
      } : {});
      item.duration = result.duration;
      item.streamType = result.streamType;
      item.hlsChildGroups = [...new Set((result.segments ?? []).map((url) => streamGroupKey(url)))];
      item.hlsChildPlaylists = [...new Set((result.childPlaylists ?? []).map((url) => playlistKey(url)))];
      registerHlsManifestChildren(tabId, result.segments);
      registerHlsChildPlaylists(tabId, item, result.childPlaylists);
    }
    else if (item.kind === "mp4") {
      const result = await getMp4Duration(item.url, controller.signal, protectedSite ? { fetchRange: nativeRange } : {});
      item.duration = result.duration; item.bytesRead = result.bytesRead; item.streamType = "vod";
    } else if (item.kind === "flv") {
      const result = await getFlvInfo(item.url, controller.signal, protectedSite ? {
        fetchLimited: async (url, byteLimit) => (await nativeRange(url, `bytes=0-${byteLimit - 1}`)).buffer
      } : {});
      item.duration = result.duration; item.bytesRead = result.bytesRead; item.streamType = result.streamType;
    } else if (item.kind === "m4s" && protectedSite) {
      // DASH duration normally comes from the page manifest. Only validate the
      // first bytes here; downloading the complete video/audio track is wasteful.
      const result = await nativeRange(item.url, "bytes=0-65535");
      item.bytesRead = result.buffer.byteLength;
    }
    item.status = "ready";
  } catch (error) {
    item.status = "error";
    const errorName = error && error.name;
    const errorMessage = error && error.message;
    item.error = errorName === "AbortError" ? "元数据读取超时" : (errorMessage || String(error));
  } finally {
    clearTimeout(timeout);
    delete item.loadingStartedAt;
  }
}

async function nativeDlna(message) {
  if (!api.runtime.sendNativeMessage) throw new Error("当前浏览器没有可用的 DLNA 原生桥接");
  const response = await api.runtime.sendNativeMessage(NATIVE_APP_ID, { scope: "dlna", ...message });
  if (!response || !response.ok) throw new Error((response && response.error) || "DLNA 原生操作失败");
  return response;
}

async function getDlnaSettings() {
  return api.storage.local.get({ dlnaDevices: [], dlnaRememberDevice: true, dlnaSelectedDeviceId: null, dlnaConnectedDeviceIds: [], dlnaAutoCastNext: false, dlnaAutoCastDeviceId: null, dlnaAutoCastSessions: {},
    castDeviceType: "dlna", airplayDevices: [], airplaySelectedDeviceId: null });
}

async function saveDevices(devices, selectedId) {
  const compact = devices.filter((device) => device?.id && device?.controlURL).map((device) => ({
    id: String(device.id),
    name: String(device.name || "DLNA 设备").slice(0, 200),
    controlURL: String(device.controlURL),
    host: String(device.host || "").slice(0, 300),
    manual: Boolean(device.manual)
  }));
  const unique = [...new Map(compact.map((device) => [device.id, device])).values()];
  await api.storage.local.set({ dlnaDevices: unique, dlnaSelectedDeviceId: selectedId ?? null });
  return unique;
}

async function resolveManualDevice(input) {
  const address = input.controlURL?.trim();
  if (!address) throw new Error("请输入设备描述地址或 AVTransport Control URL");
  let parsed;
  try { parsed = new URL(address); } catch { throw new Error("设备地址格式不正确"); }
  let response;
  try { response = await fetch(parsed.href, { cache: "no-store" }); }
  catch { return { ...input, id: input.id || createId(), controlURL: parsed.href, host: parsed.host, manual: true }; }
  if (response.ok) {
    const text = await response.text();
    if (/<(?:[\w-]+:)?(?:root|device)\b/i.test(text)) {
      const resolved = parseDlnaDescription(text, response.url || parsed.href);
      return { ...resolved, name: input.name?.trim() || resolved.name, manual: true };
    }
  }
  return { ...input, id: input.id || createId(), controlURL: parsed.href, host: parsed.host, manual: true };
}

async function discoverDlna() {
  const current = await getDlnaSettings();
  const response = await nativeDlna({ action: "discover" });
  const devices = await saveDevices([...current.dlnaDevices, ...(response.devices ?? [])], current.dlnaSelectedDeviceId);
  return { ...current, dlnaDevices: devices, ssdpLog: Array.isArray(response.logs) ? response.logs : [] };
}

async function discoverAirPlay() {
  const current = await getDlnaSettings();
  const response = await nativeDlna({ action: "discoverAirPlay" });
  const discovered = Array.isArray(response.devices) ? response.devices : [];
  const devices = [...new Map([...current.airplayDevices, ...discovered].filter((device) => device?.id && device?.host)
    .map((device) => [device.id, device])).values()];
  await api.storage.local.set({ airplayDevices: devices });
  return { ...current, airplayDevices: devices };
}

async function castDlna(message) {
  const settings = await getDlnaSettings();
  const device = settings.dlnaDevices.find((candidate) => candidate.id === message.deviceId);
  const item = [...storeFor(message.tabId).values()].find((candidate) => candidate.id === message.mediaId);
  if (!device) throw new Error("请选择一个 DLNA 设备");
  if (!item) throw new Error("视频地址已失效，请重新检测");
  const tabItems = [...storeFor(message.tabId).values()];
  const nearestTrack = (track) => tabItems
    .filter((candidate) => candidate.id !== item.id && candidate.mediaTrack === track && candidate.kind === item.kind)
    .sort((a, b) => Math.abs(a.detectedAt - item.detectedAt) - Math.abs(b.detectedAt - item.detectedAt))[0];
  const pairedAudio = item.mediaTrack === "video" ? nearestTrack("audio") : item.mediaTrack === "audio" ? item : null;
  const pairedVideo = item.mediaTrack === "audio" ? nearestTrack("video") : item.mediaTrack === "video" ? item : null;
  const tracksArePaired = pairedVideo && pairedAudio && Math.abs(pairedVideo.detectedAt - pairedAudio.detectedAt) <= 120_000;
  // DASH receivers expect video as CurrentURI and audio as CurrentAudioURI,
  // regardless of which track card the user clicked in the popup.
  const playbackItem = item.audioUrl ? item : tracksArePaired ? { ...pairedVideo, audioUrl: pairedAudio.url } : item;
  const pageUrl = pageUrlByTab.get(message.tabId);
  // A Bilibili DASH pair may expose authentication headers on either request.
  // Forward one canonical header set for both CurrentURI and CurrentAudioURI.
  const pairedRequestHeaders = !item.audioUrl && tracksArePaired ? {
    ...(pairedVideo.requestHeaders ?? {}),
    ...(pairedAudio.requestHeaders ?? {}),
    ...(item.requestHeaders ?? {})
  } : item.requestHeaders;
  const headers = playbackHeadersForPage(pageUrl, pairedRequestHeaders);
  if (!headers["User-Agent"] && navigator.userAgent) headers["User-Agent"] = navigator.userAgent;
  try {
    await nativeDlna({ action: "cast", device, item: playbackItem, headers });
  } catch (error) {
    if (!device.manual) throw error;
    await castOverHttp(device, playbackItem, headers);
  }
  const connectedIds = [...new Set([...(settings.dlnaConnectedDeviceIds ?? []), device.id])];
  await api.storage.local.set({
    dlnaConnectedDeviceIds: connectedIds,
    dlnaAutoCastSessions: { ...(settings.dlnaAutoCastSessions ?? {}), [String(message.tabId)]: {
      deviceId: device.id, pageUrl: pageUrlByTab.get(message.tabId) ?? "", mediaUrl: playbackItem.url
    } },
    ...(settings.dlnaAutoCastNext ? { dlnaAutoCastDeviceId: device.id } : {}),
    ...(settings.dlnaRememberDevice ? { dlnaSelectedDeviceId: device.id } : {})
  });
  autoCastDeviceByTab.set(message.tabId, device.id);
  return { ok: true, deviceId: device.id };
}

async function getDlnaPosition(tabId) {
  const settings = await getDlnaSettings();
  const session = settings.dlnaAutoCastSessions?.[String(tabId)];
  if (!session?.deviceId || session.pageUrl !== (pageUrlByTab.get(tabId) ?? "")) return { active: false };
  const device = settings.dlnaDevices.find((candidate) => candidate.id === session.deviceId);
  if (!device) return { active: false };
  const pendingSeek = dlnaSeekStateByTab.get(tabId);
  if (pendingSeek && Date.now() - pendingSeek.sentAt < 2500) {
    return { active: true, position: pendingSeek.position, seeking: true };
  }
  if (pendingSeek) dlnaSeekStateByTab.delete(tabId);
  const response = await nativeDlna({ action: "position", device });
  return { active: true, ...(response.positionInfo ?? {}) };
}

async function seekDlna(tabId, rawPosition) {
  const position = Number(rawPosition);
  if (!Number.isFinite(position) || position < 0) throw new Error("快进时间无效");
  const settings = await getDlnaSettings();
  const session = settings.dlnaAutoCastSessions?.[String(tabId)];
  if (!session?.deviceId || session.pageUrl !== (pageUrlByTab.get(tabId) ?? "")) return { active: false };
  const device = settings.dlnaDevices.find((candidate) => candidate.id === session.deviceId);
  if (!device) return { active: false };
  dlnaSeekStateByTab.set(tabId, { position, sentAt: Date.now() });
  try { await nativeDlna({ action: "seek", device, position }); }
  catch (error) {
    if (!device.manual) { dlnaSeekStateByTab.delete(tabId); throw error; }
    try { await seekOverHttp(device, position); }
    catch { dlnaSeekStateByTab.delete(tabId); throw error; }
  }
  return { active: true, position };
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "PAGE_NAVIGATION_INTENT") {
    // Compatibility with an older content script. A click is only an intent:
    // Safari may open it in another window, so never mutate the sender tab.
    // tabs/webNavigation/content URL observers report the committed navigation.
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "PAGE_DOCUMENT_STARTED") {
    const tabId = sender.tab?.id ?? message.tabId;
    if (tabId == null || tabId < 0 || !message.documentToken) { sendResponse({ ok: false }); return false; }
    if (documentTokenByTab.get(tabId) !== message.documentToken) {
      const previousToken = documentTokenByTab.get(tabId);
      documentTokenByTab.set(tabId, message.documentToken);
      documentStartedAtByTab.set(tabId, Date.now());
      const documentUrl = message.url || sender.tab?.url || "";
      preparedDocumentByTab.delete(tabId);
      if (previousToken) beginNavigationBatch(tabId, documentUrl, Date.now() - 1500, true);
      else pageUrlByTab.set(tabId, documentUrl);
      const previousTimer = documentSettleTimers.get(tabId);
      if (previousTimer) clearTimeout(previousTimer);
      documentSettleTimers.set(tabId, setTimeout(() => {
        documentSettleTimers.delete(tabId);
        if (pendingNavigationByTab.has(tabId)) {
          commitNavigationBatch(tabId, pendingNavigationByTab.get(tabId).url || documentUrl,
            pendingNavigationByTab.get(tabId).changedAt, "document-url-settled");
        }
      }, 2000));
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "BILIBILI_DASH_METADATA") {
    const tabId = sender.tab?.id ?? message.tabId;
    if (tabId == null || tabId < 0) { sendResponse({ ok: false }); return false; }
    if (message.documentToken && documentTokenByTab.get(tabId)
      && message.documentToken !== documentTokenByTab.get(tabId)) {
      sendResponse({ ok: false, stale: true }); return false;
    }
    const currentPageUrl = pageUrlByTab.get(tabId);
    if (message.pageUrl && currentPageUrl && message.pageUrl !== currentPageUrl
      && message.pageUrl !== pendingNavigationByTab.get(tabId)?.url) {
      sendResponse({ ok: false, stale: true }); return false;
    }
    if (message.pageUrl && !currentPageUrl) pageUrlByTab.set(tabId, message.pageUrl);
    let entries = (Array.isArray(message.entries) ? message.entries : [])
      .filter((entry) => entry?.key);
    const authoritativeSnapshot = ["playurlSSRData", "window.__playinfo__", "window.playinfo", "window.playurl-api"].includes(message.source);
    if (authoritativeSnapshot && bilibiliSsrTabs.has(tabId) && !pendingNavigationByTab.has(tabId)) {
      const previousEntries = [...new Set(bilibiliDashMetadataByTab.get(tabId)?.values() ?? [])];
      const representations = new Map();
      for (const entry of [...previousEntries, ...entries]) {
        if (!entry || typeof entry.url !== "string") continue;
        const representationKey = [entry.mediaTrack || "unknown", Number(entry.qualityId) || 0,
          String(entry.codecs || "unknown").toLowerCase(), Number(entry.width) || 0,
          Number(entry.height) || 0, entry.url].join("|").toLowerCase();
        representations.set(representationKey, entry);
      }
      entries = [...representations.values()];
    }
    if (authoritativeSnapshot && bilibiliSsrTabs.has(tabId) && !pendingNavigationByTab.has(tabId)) {
      const existingVideoCount = [...storeFor(tabId).values()]
        .filter((item) => item.kind === "m4s" && item.mediaTrack === "video").length;
      const incomingVideoCount = entries
        .filter((entry) => entry.mediaTrack === "video" && typeof entry.url === "string").length;
      // __playinfo__ commonly contains only the currently selected quality.
      // Never let that smaller snapshot replace an already available master
      // snapshot containing all qualities for this same BV/EP page.
      if (existingVideoCount > incomingVideoCount) {
        sendResponse({ ok: true, preservedRicherSnapshot: true });
        return false;
      }
    }
    const metadata = new Map();
    for (const entry of entries) {
      metadata.set(String(entry.key).toLowerCase(), entry);
      // Traffic candidates are still matched by the final path component.
      // Do not let that compatibility alias become the identity used to
      // collect or deduplicate complete page-variable snapshots.
      const fileKey = String(entry.fileKey || "").toLowerCase();
      if (fileKey && !metadata.has(fileKey)) metadata.set(fileKey, entry);
    }
    bilibiliDashMetadataByTab.set(tabId, metadata);
    if (authoritativeSnapshot) {
      // This payload is a complete snapshot. Replace the previous Bilibili
      // DASH batch so two SPA pages can never coexist in the popup store.
      bilibiliSsrTabs.add(tabId);
      clearPendingM4s(tabId);
      for (const [key, item] of storeFor(tabId)) {
        if (item.kind === "m4s") storeFor(tabId).delete(key);
      }
      const audio = entries.filter((entry) => entry.mediaTrack === "audio" && typeof entry.url === "string")
        .sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0))[0];
      const codecRank = (entry) => /^avc1/i.test(entry.codecs || "") ? 0
        : /^(?:hvc1|hev1)/i.test(entry.codecs || "") ? 1 : /^av01/i.test(entry.codecs || "") ? 2 : 3;
      const codecFamily = (entry) => /^avc1/i.test(entry.codecs || "") ? "h264"
        : /^(?:hvc1|hev1)/i.test(entry.codecs || "") ? "h265"
          : /^av01/i.test(entry.codecs || "") ? "av1" : String(entry.codecs || "other").toLowerCase();
      const videosByQualityAndCodec = new Map();
      for (const detail of entries.filter((entry) => entry.mediaTrack === "video" && typeof entry.url === "string")) {
        const qualityKey = Number(detail.qualityId) || `${detail.width}x${detail.height}`;
        const variantKey = `${qualityKey}|${codecFamily(detail)}`;
        const previous = videosByQualityAndCodec.get(variantKey);
        if (!previous || Number(detail.bandwidth || 0) > Number(previous.bandwidth || 0)) {
          videosByQualityAndCodec.set(variantKey, detail);
        }
      }
      const selectedVideos = [...videosByQualityAndCodec.values()].sort((a, b) =>
        Number(b.qualityId || 0) - Number(a.qualityId || 0) || codecRank(a) - codecRank(b));
      if (!selectedVideos.length && audio) {
        commitCandidate(tabId, audio.url, "audio/mp4", "bilibili-playurlSSRData", "m4s", {}, true);
        const audioItem = storeFor(tabId).get(audio.url);
        if (audioItem) {
          audioItem.mediaTrack = "audio";
          audioItem.status = "ready";
          audioItem.duration = Number(message.duration) > 0 ? Number(message.duration) : null;
          audioItem.qualityId = Number(audio.qualityId) || null;
          audioItem.bandwidth = Number(audio.bandwidth) || null;
          audioItem.size = Number(audio.size) || null;
          audioItem.codecs = audio.codecs || null;
          audioItem.backupUrls = Array.isArray(audio.backupUrls) ? audio.backupUrls : [];
        }
      }
      for (const detail of selectedVideos) {
        commitCandidate(tabId, detail.url, "video/mp4", "bilibili-playurlSSRData", "m4s", {}, true);
        const item = storeFor(tabId).get(detail.url);
        if (!item) continue;
        item.mediaTrack = "video";
        item.status = "ready";
        item.audioUrl = audio?.url || null;
        item.audioQualityId = Number(audio?.qualityId) || null;
        item.audioCodecs = audio?.codecs || null;
        item.duration = Number(message.duration) > 0 ? Number(message.duration) : null;
        item.bandwidth = Number(detail.bandwidth) || null;
        item.size = Number(detail.size) || null;
        item.backupUrls = Array.isArray(detail.backupUrls) ? detail.backupUrls : [];
        item.audioBackupUrls = Array.isArray(audio?.backupUrls) ? audio.backupUrls : [];
        item.resolution = Number(detail.width) > 0 && Number(detail.height) > 0
          ? { width: Number(detail.width), height: Number(detail.height) } : null;
        item.qualityId = Number(detail.qualityId) || null;
        item.qualityLabel = detail.qualityLabel || null;
        item.frameRate = detail.frameRate ?? null;
        item.codecs = detail.codecs ?? null;
      }
    }
    for (const item of storeFor(tabId).values()) {
      if (item.kind !== "m4s") continue;
      let key = "";
      try { key = decodeURIComponent(new URL(item.url).pathname.split("/").pop() ?? "").toLowerCase(); } catch { continue; }
      const detail = metadata.get(key);
      if (!detail) continue;
      if (detail.mediaTrack === "audio" || detail.mediaTrack === "video") item.mediaTrack = detail.mediaTrack;
      item.resolution = { width: Number(detail.width), height: Number(detail.height) };
      item.qualityId = Number(detail.qualityId) || null;
      item.qualityLabel = detail.qualityLabel || null;
      item.frameRate = detail.frameRate ?? null;
      item.codecs = detail.codecs ?? null;
    }
    reconcileBilibiliDashTracks(tabId);
    updateTabBadge(tabId);
    void persistTab(tabId);
    notifyPopupMediaChanged(tabId);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "PAGE_NAVIGATED") {
    const tabId = sender.tab?.id ?? message.tabId;
    commitNavigationBatch(tabId, message.url, message.changedAt, "content.PAGE_NAVIGATED");
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "PAGE_NAVIGATION_STARTED") {
    const tabId = sender.tab?.id ?? message.tabId;
    beginNavigationBatch(tabId, message.url, message.changedAt);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "DISCOVERED_URL") {
    const tabId = sender.tab?.id ?? message.tabId;
    if (tabId == null || tabId < 0) { sendResponse({ ok: false }); return false; }
    if (message.documentToken && documentTokenByTab.get(tabId)
      && message.documentToken !== documentTokenByTab.get(tabId)) {
      sendResponse({ ok: false, stale: true }); return false;
    }
    const currentPageUrl = pageUrlByTab.get(tabId);
    if (message.pageUrl && currentPageUrl && message.pageUrl !== currentPageUrl
      && message.pageUrl !== pendingNavigationByTab.get(tabId)?.url) {
      sendResponse({ ok: false, stale: true }); return false;
    }
    if (message.pageUrl && !currentPageUrl) pageUrlByTab.set(tabId, message.pageUrl);
    const acceptedPageUrl = message.pageUrl || pageUrlByTab.get(tabId) || "";
    enqueueTabOperation(tabId, async () => {
      enabled = await readDetectionPreference();
      if (!enabled) return;
      if (acceptedPageUrl && pageUrlByTab.get(tabId) !== acceptedPageUrl
        && pendingNavigationByTab.get(tabId)?.url !== acceptedPageUrl) return;
      await hydrateTab(tabId);
      if (acceptedPageUrl && pageUrlByTab.get(tabId) !== acceptedPageUrl
        && pendingNavigationByTab.get(tabId)?.url !== acceptedPageUrl) return;
      addCandidate(tabId, message.url, message.contentType, message.source ?? "dom");
      await persistTab(tabId);
    }).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "GET_MEDIA") {
    enqueueTabOperation(message.tabId, async () => {
      enabled = await readDetectionPreference();
      if (!enabled) return { items: [], enabled };
      await hydrateTab(message.tabId);
      const store = pendingNavigationByTab.get(message.tabId)?.baseline ?? storeFor(message.tabId);
      // GET_MEDIA is a read operation. Navigation observers own lifecycle
      // resets; opening the popup must never delete badge-visible entries due
      // to harmless URL spelling differences such as a trailing slash or
      // query normalization performed by the site/browser.
      const items = [...store.values()].sort((a, b) => b.detectedAt - a.detectedAt);
      // Return captured addresses immediately. Metadata enrichment continues in
      // the background so a slow playlist/server cannot block the popup list.
      for (const item of items) void enrich(message.tabId, item).then(() => persistTab(message.tabId));
      return { items, enabled };
    }).then(sendResponse, () => sendResponse({ items: [], enabled }));
    return true;
  }
  if (message?.type === "GET_STATE") {
    sendResponse({ enabled }); return false;
  }
  if (message?.type === "SET_ENABLED") {
    enabled = Boolean(message.enabled);
    writeDetectionPreference(enabled).then(async () => {
      updateBadge();
      if (!enabled) { resetAllTabs(); await api.storage.local.set({ dlnaAutoCastSessions: {} }); }
      if (message.tabId != null) updateTabBadge(message.tabId);
      if (enabled && message.tabId != null) {
        try { await api.tabs.sendMessage(message.tabId, { type: "SCAN_PAGE" }); } catch { /* restricted page */ }
      }
      sendResponse({ enabled });
    });
    return true;
  }
  if (message?.type === "CLEAR_MEDIA") {
    const keepBilibiliAuthoritativeMode = bilibiliSsrTabs.has(message.tabId);
    // Keep the cleared player's current URLs suppressed until a real page
    // reload/navigation resets the tab. The player may keep requesting the
    // same media after the popup is cleared.
    resetTab(message.tabId, true, "popup.CLEAR_MEDIA");
    // Manual clear must not downgrade a page that already supplied complete
    // playurlSSRData/__playinfo__ into request-traffic fallback mode.
    if (keepBilibiliAuthoritativeMode) bilibiliSsrTabs.add(message.tabId);
    sendResponse({ ok: true }); return false;
  }
  if (message?.type === "GET_DLNA") {
    getDlnaSettings().then(sendResponse); return true;
  }
  if (message?.type === "GET_DLNA_POSITION") {
    const tabId = sender.tab?.id ?? message.tabId;
    getDlnaPosition(tabId).then(sendResponse, (error) => sendResponse({ active: false, error: error.message })); return true;
  }
  if (message?.type === "SEEK_DLNA") {
    const tabId = sender.tab?.id ?? message.tabId;
    seekDlna(tabId, message.position).then(sendResponse, (error) => sendResponse({ active: false, error: error.message })); return true;
  }
  if (message?.type === "DISCOVER_DLNA") {
    discoverDlna().then(sendResponse, (error) => sendResponse({ error: error.message })); return true;
  }
  if (message?.type === "DISCOVER_AIRPLAY") {
    discoverAirPlay().then(sendResponse, (error) => sendResponse({ error: error.message })); return true;
  }
  if (message?.type === "SAVE_DLNA_SETTINGS") {
    api.storage.local.set({ dlnaRememberDevice: Boolean(message.remember),
      dlnaSelectedDeviceId: message.remember ? message.selectedId ?? null : null,
      dlnaAutoCastNext: Boolean(message.autoCastNext),
      dlnaAutoCastDeviceId: message.autoCastNext ? message.activeDeviceId ?? message.selectedId ?? null : null })
      .then(() => sendResponse({ ok: true })); return true;
  }
  if (message?.type === "TRIGGER_AUTO_CAST") {
    const item = [...storeFor(message.tabId).values()]
      .filter((candidate) => ["m3u8", "mp4", "flv", "youtube"].includes(candidate.kind))
      .sort((a, b) => b.detectedAt - a.detectedAt)[0];
    if (item) maybeAutoCast(message.tabId, item);
    sendResponse({ ok: true, pending: Boolean(item) }); return false;
  }
  if (message?.type === "ADD_DLNA_DEVICE") {
    getDlnaSettings().then(async (state) => {
      const device = await resolveManualDevice(message.device ?? {});
      const devices = await saveDevices([...state.dlnaDevices, device], state.dlnaSelectedDeviceId);
      sendResponse({ devices, device });
    }).catch((error) => sendResponse({ error: error.message })); return true;
  }
  if (message?.type === "REMOVE_DLNA_DEVICE") {
    getDlnaSettings().then(async (state) => {
      const devices = await saveDevices(state.dlnaDevices.filter((device) => device.id !== message.deviceId),
        state.dlnaSelectedDeviceId === message.deviceId ? null : state.dlnaSelectedDeviceId);
      await api.storage.local.set({ dlnaConnectedDeviceIds: (state.dlnaConnectedDeviceIds ?? []).filter((id) => id !== message.deviceId) });
      const sessions = Object.fromEntries(Object.entries(state.dlnaAutoCastSessions ?? {}).filter(([, session]) => session?.deviceId !== message.deviceId));
      await api.storage.local.set({ dlnaAutoCastSessions: sessions });
      sendResponse({ devices });
    }); return true;
  }
  if (message?.type === "CAST_DLNA") {
    castDlna(message).then(sendResponse, (error) => sendResponse({ error: error.message })); return true;
  }
  return false;
});

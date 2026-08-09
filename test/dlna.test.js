import test from "node:test";
import assert from "node:assert/strict";
import { buildDidlLite, buildSeekEnvelope, buildSetUriEnvelope, formatDlnaTime, normalizeHeaders, parseDlnaDescription, playbackHeadersForPage } from "../src/core/dlna.js";

test("embeds receiver-specific HTTP headers in DIDL-Lite", () => {
  const xml = buildDidlLite({ url: "https://cdn.test/v.m3u8?a=1&b=2", kind: "m3u8", domain: "cdn.test" }, {
    Referer: "https://site.test/", Cookie: "sid=a&b", Accept: "ignored"
  });
  assert.match(xml, /xmlns:mt="urn:mediatrace:metadata:1"/);
  assert.match(xml, /<mt:Header name="Referer">https:\/\/site\.test\/<\/mt:Header>/);
  assert.match(xml, /sid=a&amp;b/);
  assert.doesNotMatch(xml, /Accept/);
});

test("escapes nested DIDL metadata in SOAP envelope", () => {
  const xml = buildSetUriEnvelope({ url: "https://cdn.test/v.mp4?a=1&b=2", kind: "mp4" }, {});
  assert.match(xml, /CurrentURI>https:\/\/cdn\.test\/v\.mp4\?a=1&amp;b=2/);
  assert.match(xml, /&lt;DIDL-Lite/);
});

test("places a paired audio track beside CurrentURI", () => {
  const xml = buildSetUriEnvelope({ url: "https://cdn.test/video.m4s?a=1&b=2", audioUrl: "https://cdn.test/audio.m4s?a=3&b=4", kind: "m4s" }, {});
  assert.match(xml, /<CurrentURI>https:\/\/cdn\.test\/video\.m4s\?a=1&amp;b=2<\/CurrentURI><CurrentAudioURI>https:\/\/cdn\.test\/audio\.m4s\?a=3&amp;b=4<\/CurrentAudioURI>/);
});

test("builds a DLNA relative-time seek request", () => {
  assert.equal(formatDlnaTime(3723.9), "01:02:03");
  const xml = buildSeekEnvelope(3723.9);
  assert.match(xml, /<Unit>REL_TIME<\/Unit><Target>01:02:03<\/Target>/);
});

test("only forwards playback-relevant headers", () => {
  assert.deepEqual(normalizeHeaders({ origin: "x", Range: "bytes=0-1", authorization: "Bearer x", "user-agent": "UA" }), {
    Origin: "x", Authorization: "Bearer x", "User-Agent": "UA"
  });
});

test("canonicalizes and deduplicates header names case-insensitively", () => {
  assert.deepEqual(normalizeHeaders({ referer: "old", Referer: "new", COOKIE: "sid=1" }), {
    Referer: "new", Cookie: "sid=1"
  });
});

test("adds MGTV root referer and origin for DLNA playback", () => {
  assert.deepEqual(playbackHeadersForPage("https://www.mgtv.com/b/894696/24537154.html?_source_=D"), {
    Referer: "https://www.mgtv.com/", Origin: "https://www.mgtv.com"
  });
});

test("lets captured request headers override MGTV defaults", () => {
  assert.deepEqual(playbackHeadersForPage("https://www.mgtv.com/b/1/2.html", {
    referer: "https://www.mgtv.com/", "user-agent": "Safari"
  }), { Referer: "https://www.mgtv.com/", Origin: "https://www.mgtv.com", "User-Agent": "Safari" });
});

test("adds Bilibili root referer and origin for DASH playback", () => {
  assert.deepEqual(playbackHeadersForPage("https://www.bilibili.com/video/BV1bB3Q6tEhE/"), {
    Referer: "https://www.bilibili.com/", Origin: "https://www.bilibili.com"
  });
});

test("adds Douyin root referer and origin for protected MP4 playback", () => {
  assert.deepEqual(playbackHeadersForPage("https://www.douyin.com/video/123456789"), {
    Referer: "https://www.douyin.com/", Origin: "https://www.douyin.com"
  });
});

test("resolves AVTransport control URL from a device description", () => {
  const xml = `<?xml version="1.0"?><root><URLBase>http://192.168.0.112:9030/</URLBase><device>
    <friendlyName>客厅播放器</friendlyName><UDN>uuid:renderer-1</UDN><serviceList><service>
    <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
    <controlURL>/upnp/control/AVTransport</controlURL></service></serviceList></device></root>`;
  assert.deepEqual(parseDlnaDescription(xml, "http://192.168.0.112:9030/description.xml"), {
    id: "uuid:renderer-1", name: "客厅播放器",
    location: "http://192.168.0.112:9030/description.xml",
    controlURL: "http://192.168.0.112:9030/upnp/control/AVTransport",
    host: "192.168.0.112:9030"
  });
});

test("recognizes Lebo-style AVTransport serviceId and relative control URL", () => {
  const xml = `<?xml version="1.0"?><root><device><friendlyName>乐播投屏</friendlyName>
    <UDN>uuid:lebo-renderer</UDN><serviceList><service>
    <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>
    <controlURL>service/avtransport/control</controlURL></service></serviceList></device></root>`;
  assert.deepEqual(parseDlnaDescription(xml, "http://192.168.0.88:15000/dlna/renderer"), {
    id: "uuid:lebo-renderer", name: "乐播投屏",
    location: "http://192.168.0.88:15000/dlna/renderer",
    controlURL: "http://192.168.0.88:15000/dlna/service/avtransport/control",
    host: "192.168.0.88:15000"
  });
});

test("parses a real HPPlay Lebo MediaRenderer description", () => {
  const xml = `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0">
    <device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>投屏电视（索尼）G5</friendlyName><manufacturer>Microsoft Corporation</manufacturer>
    <UDN>uuid:0a2ef09a-8280-84f4-6fe6-6377164bae46</UDN><serviceList><service>
    <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
    <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>
    <controlURL>_urn:schemas-upnp-org:service:AVTransport_control</controlURL>
    </service><service><serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
    <controlURL>_urn:schemas-upnp-org:service:ConnectionManager_control</controlURL>
    </service><service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
    <controlURL>_urn:schemas-upnp-org:service:RenderingControl_control</controlURL>
    </service></serviceList></device><URLBase>http://192.168.0.100:49152</URLBase></root>`;
  assert.deepEqual(parseDlnaDescription(xml, "http://192.168.0.100:49152/description.xml"), {
    id: "uuid:0a2ef09a-8280-84f4-6fe6-6377164bae46",
    name: "投屏电视（索尼）G5",
    location: "http://192.168.0.100:49152/description.xml",
    controlURL: "http://192.168.0.100:49152/_urn:schemas-upnp-org:service:AVTransport_control",
    host: "192.168.0.100:49152"
  });
});

test("uses a single control service fallback only for a MediaRenderer", () => {
  const xml = `<root><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>乐播兼容接收器</friendlyName><serviceList><service>
    <controlURL>/lebo/control</controlURL></service></serviceList></device></root>`;
  assert.equal(parseDlnaDescription(xml, "http://192.168.0.90:18000/rootDesc").controlURL,
    "http://192.168.0.90:18000/lebo/control");
  assert.throws(() => parseDlnaDescription(xml.replace("MediaRenderer", "MediaServer"),
    "http://192.168.0.90:18000/rootDesc"), /没有可确定的 AVTransport/);
});

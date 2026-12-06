const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createReccoBeatsTempo, trackMatchesReference, RECCOBEATS_TIMEOUT_MS,
  TEMPO_CACHE_MS } = require("../reccobeats-tempo");

const track = { id: "spotify-recording", name: "Never Gonna Give You Up",
  artists: [{ name: "Rick Astley" }] };
const ref = ["Rick Astley - Never Gonna Give You Up", "Rick Astley"];
const candidate = { id: "recco-recording", trackTitle: track.name,
  artists: track.artists, href: `https://open.spotify.com/track/${track.id}` };
const features = { id: candidate.id, tempo: 113.309, timeSignature: 4, energy: 0.939 };
const realSetTimeout = global.setTimeout;

test("exact title and primary artist required, including version qualifiers", () => {
  assert.equal(trackMatchesReference(track, ...ref), true);
  assert.equal(trackMatchesReference(track, `${ref[0]} (Official Video)`, "Label"), true);
  assert.equal(trackMatchesReference(track, track.name, "Rick Astley - Topic"), true);
  assert.equal(trackMatchesReference(track, "Someone Else - Never Gonna Give You Up", "Rick Astley"), false);
  assert.equal(trackMatchesReference(track, "Rick Astley - Never Gonna Give You Up - Live", "Rick Astley"), false);
  assert.equal(trackMatchesReference(track, "Rick Astley - Never Gonna", "Rick Astley"), false);
  assert.equal(trackMatchesReference(track, track.name, ""), false);
  assert.equal(trackMatchesReference({ name: "Flori de măr", artists: [{ name: "Stefan Hrusca" }] },
    "Ștefan Hrușcă — Trei păstori", "Ștefan Hrușcă"), false);
  assert.equal(trackMatchesReference({ name: "Cine iubește și lasă", artists: [{ name: "Maria Tănase" }] },
    "Maria Tanase - Cine iubeste si lasa", "Maria Tanase"), true);
});

test("tempo cached for a year per recording, shared concurrently, reference rechecked on cache hits", async t => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const mock = t.mock.method(global, "fetch", async url => String(url).includes("audio-features")
    ? Response.json(features) : Response.json({ content: [candidate] }));
  const service = createReccoBeatsTempo();
  assert.deepEqual(await Promise.all([service.getTempo(track, ...ref), service.getTempo(track, ...ref)]), [113.309, 113.309]);
  assert.equal(mock.mock.callCount(), 2);
  now += TEMPO_CACHE_MS - 1;
  assert.equal(await service.getTempo(track, track.name, "Rick Astley - Topic"), 113.309);
  assert.equal(await service.getTempo(track, "Rick Astley - Another Song", "Rick Astley"), null);
  assert.equal(mock.mock.callCount(), 2);
  now += 1;
  assert.equal(await service.getTempo(track, ...ref), 113.309);
  assert.equal(mock.mock.callCount(), 4);
});

test("missing Spotify ID searches by exact title and artist, preferring matching ISRC", async t => {
  const maria = { id: "missing-spotify-id", name: "Cine Iubește Și Lasă",
    artists: [{ name: "Maria Tănase" }], external_ids: { isrc: "same-recording" } };
  const editions = [{ ...candidate, id: "wrong-song", trackTitle: "Altă piesă", artists: maria.artists },
    { ...candidate, id: "wrong-artist", trackTitle: maria.name },
    { ...candidate, id: "different-edition", trackTitle: maria.name, artists: maria.artists },
    { ...candidate, id: "same-edition", trackTitle: maria.name, artists: maria.artists, isrc: "same-recording" }];
  const urls = [];
  t.mock.method(global, "fetch", async input => {
    const url = String(input); urls.push(url);
    if (url.includes("/search")) return Response.json({ content: editions });
    if (url.includes("audio-features")) return Response.json({ id: "same-edition", tempo: 81.229 });
    return Response.json({ content: [] });
  });
  assert.equal(await createReccoBeatsTempo().getTempo(maria,
    "Maria Tănase - Cine iubește și lasă", "Maria Tănase"), 81.229);
  assert.equal(urls.length, 3);
  assert.match(urls[2], /same-edition\/audio-features$/);
});

test("wrong artist or partial title never supplies tempo, even in an ID response", async t => {
  const mock = t.mock.method(global, "fetch", async () => Response.json({ content: [
    { ...candidate, trackTitle: "Never Gonna Give You Up (Remix)" },
    { ...candidate, artists: [{ name: "Someone Else" }] },
  ] }));
  assert.equal(await createReccoBeatsTempo().getTempo(track, ...ref), null);
  assert.equal(mock.mock.callCount(), 2, "no audio-feature request for either mismatch");
});

test("429 obeys both Retry-After formats across different tracks, without immediate retries", async t => {
  const log = t.mock.method(console, "warn", () => {});
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  let retryAfter = "90";
  const mock = t.mock.method(global, "fetch", async () => new Response(null,
    { status: 429, headers: { "Retry-After": retryAfter } }));
  const service = createReccoBeatsTempo();
  assert.equal(await service.getTempo(track, ...ref), null);
  assert.equal(await service.getTempo({ ...track, id: "other-id" }, ...ref), null);
  assert.equal(mock.mock.callCount(), 1);
  now += 90_000;
  retryAfter = new Date(now + 120_000).toUTCString();
  assert.equal(await service.getTempo(track, ...ref), null);
  now += 119_999;
  assert.equal(await service.getTempo(track, ...ref), null);
  assert.equal(mock.mock.callCount(), 2);
  now += 1;
  assert.equal(await service.getTempo(track, ...ref), null);
  assert.equal(mock.mock.callCount(), 3);
  assert.equal(log.mock.callCount(), 3, "one log per upstream 429, none for suppressed calls");
  for (const call of log.mock.calls) assert.match(call.arguments[0], /^\[reccobeats\] rate_limited status=429 retry_after_ms=\d+$/);
});

test("one 4s deadline includes body reads; late results cannot populate cache or start more calls", async t => {
  assert.equal(RECCOBEATS_TIMEOUT_MS, 4000);
  t.mock.method(global, "setTimeout", (fn, delay, ...args) => realSetTimeout(fn,
    delay === RECCOBEATS_TIMEOUT_MS ? 15 : delay, ...args));
  let finish;
  let signal;
  const mock = t.mock.method(global, "fetch", async (_url, options) => {
    signal = options.signal;
    return { ok: true, json: () => new Promise(resolve => { finish = resolve; }) };
  });
  const service = createReccoBeatsTempo();
  assert.equal(await service.getTempo(track, ...ref), null);
  assert.equal(signal.aborted, true);
  finish({ content: [candidate] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(await service.getTempo(track, ...ref), null);
  assert.equal(mock.mock.callCount(), 2, "timeout was not cached as a missing track");
});

test("network/HTTP/JSON errors and invalid tempos safely return no features", async t => {
  for (const result of [
    () => { throw Error("network"); },
    () => new Response(null, { status: 503 }),
    () => new Response("invalid JSON"),
    () => Response.json(null),
  ]) {
    const mock = t.mock.method(global, "fetch", result);
    assert.equal(await createReccoBeatsTempo().getTempo(track, ...ref), null);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }
  for (const tempo of [0, -1, "113", null, 1000]) {
    const mock = t.mock.method(global, "fetch", async url => String(url).includes("audio-features")
      ? Response.json({ id: candidate.id, tempo }) : Response.json({ content: [candidate] }));
    assert.equal(await createReccoBeatsTempo().getTempo(track, ...ref), null);
    mock.mock.restore();
  }
});

test("existing POST route adds only tempo, survives 429, and rejects cached mismatches", async t => {
  const log = t.mock.method(console, "log", () => {});
  const warning = t.mock.method(console, "warn", () => {});
  process.env.SPOTIFY_CLIENT_ID = "test-only";
  process.env.SPOTIFY_CLIENT_SECRET = "test-only";
  delete process.env.LASTFM_API_KEY;
  delete process.env.APP_SHARED_SECRET;
  const { app } = require("../server");
  const clientFetch = global.fetch;
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const post = (title = ref[0], channel = ref[1]) => clientFetch(
    `http://127.0.0.1:${server.address().port}/api/spotify/track-features`, {
      method: "POST", headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ youtubeTitle: title, youtubeChannel: channel }),
    });
  let limited = true;
  let reccoCalls = 0;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(global, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "accounts.spotify.com") return Response.json({ access_token: "test", expires_in: 3600 });
    if (url.hostname === "api.spotify.com") {
      if (url.pathname.endsWith("search")) return Response.json({ tracks: { items: [track] } });
      if (url.pathname.includes("audio-features")) return new Response(null, { status: 403 });
      return Response.json({ genres: [] });
    }
    assert.equal(url.hostname, "api.reccobeats.com");
    reccoCalls++;
    if (limited) return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
    return url.pathname.includes("audio-features") ? Response.json(features) : Response.json({ content: [candidate] });
  });
  const first = await post();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).audioFeatures, undefined);
  limited = false;
  now += 2000;
  const recovered = await (await post()).json();
  assert.deepEqual(recovered.audioFeatures, { tempo: 113.309 });
  assert.equal(reccoCalls, 3, "a 24h metadata cache hit still retries after cooldown expires");
  const mismatch = await (await post("Rick Astley - Another Song")).json();
  assert.equal(mismatch.audioFeatures, undefined);
  assert.equal((await (await post("Rick Astley - Another Song")).json()).audioFeatures, undefined);
  assert.equal(reccoCalls, 3);
  assert.deepEqual((await (await post()).json()).audioFeatures, { tempo: 113.309 });
  assert.equal(reccoCalls, 3);
  const events = log.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith("[track-features]"));
  assert.equal(events.length, 5, "exactly one completion per HTTP response");
  assert.equal(events.filter(line => line.includes("source=reccobeats tempo=113.309")).length, 2,
    "both a fresh lookup and a cached tempo response must count");
  assert.equal(events.filter(line => line.includes("source=none")).length, 3);
  assert.ok(events.every(line => line.includes("status=200")));
  assert.equal(new Set(events.map(line => line.match(/id=(\S+)/)[1])).size, 5);
  assert.equal(warning.mock.calls.filter(call => call.arguments[0].startsWith("[reccobeats] rate_limited")).length,
    1, "one upstream 429 even though the client receives HTTP 200");
});

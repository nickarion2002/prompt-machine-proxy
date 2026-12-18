const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createReccoBeatsTempo, trackMatchesReference } = require("../reccobeats-tempo");

const title = "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)";
const track = { id: "4PTG3Z6ehGkBFwjybzWkR8", name: "Never Gonna Give You Up",
  artists: [{ name: "Rick Astley" }] };
const candidate = { id: "catalog-recording", trackTitle: track.name, artists: track.artists,
  href: "https://open.spotify.com/track/" + track.id };
const reference = { youtubeTitle: title, youtubeChannel: "Rick Astley" };

test("strip stacked video labels, preserve different recordings", () => {
  assert.ok(trackMatchesReference(track, title, "Label"));
  assert.ok(trackMatchesReference(track, track.name + " [Official Video] (HD)", "Rick Astley - Topic"));
  for (const qualifier of ["Live", "Cover", "Remix", "2025 Remaster", "Acoustic", "Slowed"]) {
    assert.equal(trackMatchesReference(track, title + " (" + qualifier + ") [Lyrics]", "Label"), false);
  }
});

test("direct search handles Romanian spelling, requires both names and caches by artist and title", async t => {
  const lookups = [];
  const searches = [];
  t.mock.method(global, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("/search")) {
      searches.push(url.searchParams.get("searchText"));
      return Response.json({ content: [
        { id: "another", trackTitle: "Cine iubește și lasă", artists: [{ name: "Someone" }] },
        { id: "wrong", trackTitle: "Flori de măr", artists: [{ name: "Ștefan Hrușcă" }] },
        { id: "maria", trackTitle: "Cine iubește și lasă", artists: [{ name: "Maria Tănase" }] },
      ] });
    }
    lookups.push(url.pathname);
    return Response.json({ id: "maria", tempo: 81.229 });
  });
  const service = createReccoBeatsTempo();
  assert.equal((await service.findByReference("Maria Tănase - Cine iubeşte şi lasă", "TVR")).tempo, 81.229);
  assert.equal((await service.findByReference("Cine iubește și lasă", "Maria Tănase - Topic")).tempo, 81.229);
  assert.equal(await service.findByReference("Cine iubește și lasă", "Other - Topic"), null);
  assert.equal(await service.findByReference("Ștefan Hruscă  - Trei păstori (cu versuri)", "Label"), null);
  assert.equal(await service.findByReference("Cine iubește și lasă", ""), null);
  assert.deepEqual(searches, ["Cine iubește și lasă", "Cine iubește și lasă", "Trei păstori"]);
  assert.deepEqual(lookups, ["/v1/track/maria/audio-features"]);
});

async function localAPI(t, withSpotify = true) {
  process.env.SPOTIFY_CLIENT_ID = withSpotify ? "test" : "";
  process.env.SPOTIFY_CLIENT_SECRET = withSpotify ? "test" : "";
  process.env.LASTFM_API_KEY = "test";
  delete process.env.APP_SHARED_SECRET;
  delete require.cache[require.resolve("../server")];
  const { app } = require("../server");
  const clientFetch = global.fetch;
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return async (path = "track-features", body = reference) => {
    const response = await clientFetch("http://127.0.0.1:" + server.address().port + "/api/spotify/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    assert.equal(response.status, 200);
    return response.json();
  };
}

test("plain-text Spotify search 403: both endpoints serve metadata, cooldown expires and Spotify takes priority", async t => {
  const post = await localAPI(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let searches = 0, direct = 0;
  t.mock.method(global, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "accounts.spotify.com") return Response.json({ access_token: "test" });
    if (url.hostname === "api.spotify.com") {
      if (url.pathname.endsWith("/search")) {
        searches++;
        if (searches === 1) return new Response("Active premium subscription required", { status: 403 });
        return Response.json({ tracks: { items: [track] } });
      }
      return Response.json({ tempo: 113.31, time_signature: 4 });
    }
    if (url.hostname === "ws.audioscrobbler.com") return Response.json({ toptags: { tag: [{ name: "pop" }] } });
    direct++;
    if (url.pathname.endsWith("/search")) return Response.json({ content: [candidate] });
    return Response.json({ id: candidate.id, tempo: 113.309, timeSignature: 4 });
  });
  const result = await post();
  assert.deepEqual(result.audioFeatures, { tempo: 113.309 });
  assert.equal(result.trackId, track.id);
  assert.equal(result.artistName, "Rick Astley");
  assert.equal(result.genre, "Pop");
  assert.deepEqual(await post("genre"), { genre: "Pop", artist: "Rick Astley", source: "lastfm_track" });
  assert.deepEqual(await post(), result);
  assert.equal(searches, 1);
  assert.equal(direct, 2);
  now += 300_001;
  assert.deepEqual((await post()).audioFeatures, { tempo: 113.31, timeSignature: 4 });
  assert.equal(searches, 2);
  assert.equal(direct, 2);
});

test("Spotify token rate limit, ReccoBeats 429 and unavailable tags leave no invented BPM", async t => {
  const post = await localAPI(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let token = 0, direct = 0;
  t.mock.method(global, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "ws.audioscrobbler.com") throw Error("unavailable");
    if (url.hostname === "accounts.spotify.com") token++;
    if (url.hostname === "api.reccobeats.com") direct++;
    return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  });
  assert.deepEqual(await post("genre"), { genre: null });
  assert.equal((await post()).audioFeatures, undefined);
  assert.equal((await post()).audioFeatures, undefined);
  assert.deepEqual([token, direct], [1, 1]);
  now += 60_001;
  assert.equal((await post()).audioFeatures, undefined);
  assert.deepEqual([token, direct], [2, 2]);
});

test("no Spotify credentials, catalog miss or network failure return a usable empty response", async t => {
  const post = await localAPI(t, false);
  t.mock.method(global, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.reccobeats.com") return Response.json({ content: [{ ...candidate, trackTitle: "Another Song" }] });
    throw Error("offline");
  });
  assert.deepEqual(await post(), { trackId: null, trackName: null, artistName: null, genres: [] });
  assert.deepEqual(await post("genre"), { genre: null });
});

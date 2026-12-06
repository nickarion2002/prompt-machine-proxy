const RECCOBEATS_TIMEOUT_MS = 4_000;
const TEMPO_CACHE_MS = 365 * 24 * 60 * 60 * 1000;
const MISSING_CACHE_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 10_000;
const API = "https://api.reccobeats.com/v1";

function normalized(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function referenceIdentity(youtubeTitle, youtubeChannel) {
  // Remove presentation labels only at the end. Keep live/remix/remaster/cover
  // qualifiers: those may identify a different recording or arrangement.
  const title = String(youtubeTitle || "").trim().replace(
    /\s*(?:\((?:official (?:music )?(?:video|audio)|lyrics|visualizer)\)|\[(?:official (?:music )?(?:video|audio)|lyrics|visualizer)\]|\|\s*official (?:music )?(?:video|audio))\s*$/i, "",
  ).trim();
  const separator = /\s+[-–—]\s+/.exec(title);
  if (separator) {
    return { artist: title.slice(0, separator.index),
      title: title.slice(separator.index + separator[0].length) };
  }
  return { title, artist: String(youtubeChannel || "").trim()
    .replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").replace(/\s+Official$/i, "").trim() };
}

function trackMatchesReference(track, youtubeTitle, youtubeChannel) {
  const expected = referenceIdentity(youtubeTitle, youtubeChannel);
  const title = normalized(expected.title);
  const artist = normalized(expected.artist);
  return Boolean(title && artist && normalized(track?.name) === title
    && Array.isArray(track?.artists)
    && normalized(track.artists[0]?.name) === artist);
}

function createReccoBeatsTempo() {
  // Per recording, not per YouTube title. Bounded process-local cache; a process
  // restart clears it. Concurrent requests for the same recording share a lookup.
  const cache = new Map();
  const inFlight = new Map();
  let retryAfterUntil = 0;

  async function lookup(track) {
    const controller = new AbortController();
    let timer;
    async function getJSON(url) {
      if (controller.signal.aborted || Date.now() < retryAfterUntil) throw Error("unavailable");
      const response = await fetch(url, { signal: controller.signal,
        headers: { Accept: "application/json" } });
      if (response.status === 429) {
        const header = response.headers.get("retry-after");
        const seconds = header && /^\d+(?:\.\d+)?$/.test(header.trim()) ? Number(header) : NaN;
        const date = header ? Date.parse(header) : NaN;
        const until = Number.isFinite(seconds) ? Date.now() + seconds * 1000
          : Number.isFinite(date) ? date : Date.now() + 60_000;
        retryAfterUntil = Math.max(retryAfterUntil, until);
        // One event per actual upstream 429; suppressed cooldown calls are not
        // counted again. Do not log URLs, titles, or credentials.
        console.warn(`[reccobeats] rate_limited status=429 retry_after_ms=${Math.max(0, retryAfterUntil - Date.now())}`);
      }
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw Error("unavailable");
      }
      const data = await response.json();
      if (controller.signal.aborted) throw Error("expired");
      return data;
    }

    function matches(candidate) {
      return candidate && normalized(candidate.trackTitle) === normalized(track.name)
        && Array.isArray(candidate.artists)
        && normalized(candidate.artists[0]?.name) === normalized(track.artists[0]?.name);
    }

    async function requestTempo() {
      const exact = await getJSON(`${API}/track?ids=${encodeURIComponent(track.id)}`);
      if (!Array.isArray(exact?.content)) throw Error("invalid response");
      const spotifyHref = `https://open.spotify.com/track/${track.id}`;
      let match = exact.content.find(item => item?.href === spotifyHref && matches(item));
      if (!match) {
        const url = new URL(`${API}/track/search`);
        url.searchParams.set("searchText", track.name);
        const results = await getJSON(url);
        if (!Array.isArray(results?.content)) throw Error("invalid response");
        const candidates = results.content.filter(matches);
        // Prefer the same recording (ISRC) if available, then the provider's
        // first exact title + primary artist match. Never accept partial titles.
        match = candidates.find(item => track.external_ids?.isrc
          && item.isrc === track.external_ids.isrc) || candidates[0];
      }
      if (!match || typeof match.id !== "string") return { missing: true };
      const features = await getJSON(`${API}/track/${encodeURIComponent(match.id)}/audio-features`);
      const tempo = features?.tempo;
      if (features?.id !== match.id || typeof tempo !== "number" || !Number.isFinite(tempo)
        || tempo <= 0 || tempo >= 1000) return { missing: true };
      // Do not manufacture a meter, key, or other feature. These values belong
      // to ReccoBeats' analysis, not to Spotify's unavailable audio-features API.
      return { tempo };
    }

    try {
      // One total deadline includes ID lookup, optional search, and body reads.
      // Race also bounds transports that fail to honor AbortSignal. No retries.
      return await Promise.race([
        new Promise(resolve => {
          timer = setTimeout(() => { resolve(null); controller.abort(); }, RECCOBEATS_TIMEOUT_MS);
        }),
        requestTempo(),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getTempo(track, youtubeTitle, youtubeChannel) {
    // Validate every reference, including cache hits; an artist-only match is
    // insufficient even when a tempo is already cached for that Spotify ID.
    if (!track?.id || !trackMatchesReference(track, youtubeTitle, youtubeChannel)) return null;
    const cacheKey = `${track.id}:${normalized(track.name)}:${normalized(track.artists[0]?.name)}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.tempo;
    cache.delete(cacheKey);
    if (Date.now() < retryAfterUntil) return null;
    if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);

    const pending = (async () => {
      const result = await lookup(track);
      // Do not cache transient errors/429/timeouts as a missing song.
      if (!result) return null;
      if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      const tempo = result.tempo ?? null;
      cache.set(cacheKey, { tempo,
        expiresAt: Date.now() + (tempo === null ? MISSING_CACHE_MS : TEMPO_CACHE_MS) });
      return tempo;
    })();
    inFlight.set(cacheKey, pending);
    try { return await pending; } finally { inFlight.delete(cacheKey); }
  }

  return { getTempo };
}

module.exports = { createReccoBeatsTempo, trackMatchesReference,
  RECCOBEATS_TIMEOUT_MS, TEMPO_CACHE_MS };

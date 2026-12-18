const RECCOBEATS_TIMEOUT_MS = 4_000;
const TEMPO_CACHE_MS = 365 * 24 * 60 * 60 * 1000;
const MISSING_CACHE_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 10_000;
const API = "https://api.reccobeats.com/v1";

function normalized(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

const videoLabel = /^(?:official (?:music )?(?:video|audio)|lyrics|visualizer|cu versuri|(?:4k|hd)(?: remaster)?)$/i;

function referenceIdentity(youtubeTitle, youtubeChannel) {
  // A video may have several presentation labels. Preserve live, remix, cover,
  // audio remasters and any unrecognized qualifier as part of the title.
  let title = String(youtubeTitle || "").trim();
  while (title) {
    const suffix = /(?:\(([^()]+)\)|\[([^\[\]]+)\]|\|([^|]+))$/.exec(title);
    if (!suffix || !videoLabel.test((suffix[1] || suffix[2] || suffix[3]).trim())) break;
    title = title.slice(0, suffix.index).trim();
  }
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
  // Per Spotify recording or direct artist/title pair. Bounded local cache; a process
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
      let match;
      if (track.id) {
        const exact = await getJSON(`${API}/track?ids=${encodeURIComponent(track.id)}`);
        if (!Array.isArray(exact?.content)) throw Error("invalid response");
        const spotifyHref = `https://open.spotify.com/track/${track.id}`;
        match = exact.content.find(item => item?.href === spotifyHref && matches(item));
      }
      if (!match) {
        const url = new URL(`${API}/track/search`);
        // Older Romanian YouTube titles use cedillas instead of comma-below.
        // The search API distinguishes them even though artist matching doesn't.
        const query = /[ăâîșțţ]/i.test(track.name + track.artists[0].name)
          ? track.name.replace(/ş/g, "ș").replace(/Ş/g, "Ș").replace(/ţ/g, "ț").replace(/Ţ/g, "Ț")
          : track.name;
        url.searchParams.set("searchText", query);
        url.searchParams.set("size", "50");
        const results = await getJSON(url);
        if (!Array.isArray(results?.content)) throw Error("invalid response");
        const candidates = results.content.filter(matches);
        // Prefer the same recording (ISRC), then the most popular exact match.
        candidates.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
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
      const trackId = /^https:\/\/open\.spotify\.com\/track\/([a-zA-Z0-9]{22})$/.exec(match.href)?.[1] ?? null;
      return { trackId, trackName: match.trackTitle, artistName: match.artists[0].name, tempo };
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

  async function lookupCached(track) {
    const cacheKey = JSON.stringify([track.id ?? null, normalized(track.name), normalized(track.artists[0].name)]);
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    cache.delete(cacheKey);
    if (Date.now() < retryAfterUntil) return null;
    if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);

    const pending = (async () => {
      const result = await lookup(track);
      // Do not cache transient errors/429/timeouts as a missing song.
      if (!result) return null;
      if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      const value = result.missing ? null : result;
      cache.set(cacheKey, { value,
        expiresAt: Date.now() + (value === null ? MISSING_CACHE_MS : TEMPO_CACHE_MS) });
      return value;
    })();
    inFlight.set(cacheKey, pending);
    try { return await pending; } finally { inFlight.delete(cacheKey); }
  }

  async function getTempo(track, youtubeTitle, youtubeChannel) {
    if (!track?.id || !trackMatchesReference(track, youtubeTitle, youtubeChannel)) return null;
    return (await lookupCached(track))?.tempo ?? null;
  }

  async function findByReference(youtubeTitle, youtubeChannel) {
    const { artist, title } = referenceIdentity(youtubeTitle, youtubeChannel);
    if (!normalized(artist) || !normalized(title)) return null;
    return lookupCached({ name: title, artists: [{ name: artist }] });
  }

  return { getTempo, findByReference };
}

module.exports = { createReccoBeatsTempo, trackMatchesReference, referenceIdentity,
  RECCOBEATS_TIMEOUT_MS, TEMPO_CACHE_MS };

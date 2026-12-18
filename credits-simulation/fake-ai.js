/// Stands in for OpenRouter on this Mac: no request leaves it and nothing is paid. It answers the app's two writing
/// requests (a style, then lyrics A/B for that style) with a song that carries one made-up name in its Style, Exclude
/// and both lyrics, so it can be seen that all four belong to the same generation.
const SUBJECTS = ["Harbor", "Orchard", "Lantern", "Meadow", "Copper", "Willow", "Comet", "Velvet", "Cedar", "Saffron", "Juniper", "Marble"];
const SECTIONS = ["Verse 1", "Chorus", "Verse 2", "Chorus", "Bridge", "Final Chorus"];

const VERSES = {
  A: [["The kettle clicks at half past six", "Your coat still leaves a stain", "I count the stairs, I know the tricks", "To miss the one in pain"],
    ["The bus rolls past the bakery", "With flour on the door", "I bought two rolls from memory", "And carried home one more"]],
  B: [["A porch light hums above the mat", "The mail is mostly rain", "I keep your blue and crooked hat", "Beside the window pane"],
    ["The radio forgets the song", "Right where you used to stand", "I hum the part it gets all wrong", "And tap it with my hand"]],
};

function lyrics(subject, variant) {
  const [one, two] = VERSES[variant];
  const chorus = variant === "A"
    ? [`${subject} road, carry me home`, "Slow as the evening comes down", `${subject} road, carry me home`, "Past every light in this town"]
    : [`${subject} sky, leave me a light`, "Low on the edge of the bay", `${subject} sky, leave me a light`, "I will be up anyway"];
  const bridge = ["If the morning asks for you", "I will say you took the train"];
  const parts = { "Verse 1": one, "Verse 2": two, Bridge: bridge };
  return SECTIONS.map(title => `[${title}]\n${(parts[title] || chorus).join("\n")}`).join("\n\n");
}

function createFakeAI() {
  const counts = { style: 0, lyrics: 0, other: 0 };
  let delayMs = 0;

  function answer(body) {
    const text = body.messages.map(m => (typeof m.content === "string" ? m.content : (m.content || []).map(c => c.text || "").join("\n"))).join("\n");
    if (/"titleSuggestion2"\s*:/.test(text) || /expert songwriter and lyric architect/i.test(text)) {
      counts.lyrics += 1;
      const subject = SUBJECTS.find(name => text.includes(`${name} session`)) || "Unknown";
      return { titleSuggestion: `${subject} Road`, lyrics: lyrics(subject, "A"), titleSuggestion2: `${subject} Sky`, lyrics2: lyrics(subject, "B"),
        structureUsed: SECTIONS, writingNotes: "Simulated on this Mac." };
    }
    if (/excludeStyles/.test(text)) {
      const subject = SUBJECTS[counts.style % SUBJECTS.length];
      counts.style += 1;
      return { genre: "Indie folk", style: `${subject} session, warm indie folk`, instrumentation: "fingerpicked acoustic guitar, upright bass, brushed drums",
        mood: "wistful", tempo: "92 BPM", timeSignature: "4/4", vocals: "soft male lead vocal", structure: SECTIONS.join(" → "),
        productionNotes: "close microphones, small room", groove: "gentle shuffle", eraInfluence: "2010s", songwritingStyle: "narrative",
        finalPrompt: `${subject} session, warm indie folk, 92 BPM, 4/4, fingerpicked acoustic guitar, upright bass, brushed drums, soft male lead vocal, close microphones, small room`,
        excludeStyles: `${subject.toLowerCase()} synths, distorted guitars, autotune`, referenceArtists: [] };
    }
    counts.other += 1;
    return {};
  }

  return {
    counts,
    slowDown(ms) { delayMs = ms; },
    async fetch(url, init) {
      if (!String(url).startsWith("https://openrouter.ai/")) throw new Error("Simulation: no request leaves this Mac.");
      const content = JSON.stringify(answer(JSON.parse(init.body)));
      if (delayMs) await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        init.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); });
      });
      return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 0, completion_tokens: 0 } });
    },
  };
}

module.exports = { createFakeAI };

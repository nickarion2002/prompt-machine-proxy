const { test } = require("node:test");
const assert = require("node:assert/strict");
const { prepareGenerationBody } = require("../server");

test("Haiku rollout is opt-in and the old model is a one-line rollback", () => {
  const saved = process.env.HAIKU_MODEL;
  const input = {
    model: "anthropic/claude-haiku-4.5",
    messages: [{ role: "user", content: "Find Romanian rhymes for lumină." }],
    temperature: 0.3, response_format: { type: "json_object" },
    max_tokens: 2000, provider: { only: ["Anthropic"], zdr: true },
  };
  try {
    delete process.env.HAIKU_MODEL;
    const baseline = prepareGenerationBody(input);
    assert.equal(baseline.model, input.model);
    assert.equal(baseline.reasoning, undefined);
    process.env.HAIKU_MODEL = "anthropic/claude-haiku-5.5";
    const candidate = prepareGenerationBody(input);
    assert.deepEqual(candidate, {
      ...baseline, model: "anthropic/claude-haiku-5.5", reasoning: { enabled: false },
    });
    assert.equal(input.model, "anthropic/claude-haiku-4.5");
    process.env.HAIKU_MODEL = "anthropic/claude-haiku-4.5";
    assert.deepEqual(prepareGenerationBody(input), baseline);
    process.env.HAIKU_MODEL = "invalid-or-misspelled";
    assert.deepEqual(prepareGenerationBody(input), baseline);
  } finally {
    if (saved === undefined) delete process.env.HAIKU_MODEL;
    else process.env.HAIKU_MODEL = saved;
  }
});

test("Haiku 5.5 reasoning is off; Sonnet language review and PRO routing are unchanged", () => {
  const messages = [{ role: "user", content: "test" }];
  const direct = prepareGenerationBody({
    model: "anthropic/claude-haiku-5.5", messages,
    reasoning: { effort: "high" }, reasoning_effort: "high", include_reasoning: true,
  });
  assert.deepEqual(direct.reasoning, { enabled: false });
  assert.equal(direct.reasoning_effort, undefined);
  assert.equal(direct.include_reasoning, undefined);
  assert.equal(prepareGenerationBody({ model: "anthropic/claude-sonnet-4.6", messages }).model,
    "anthropic/claude-sonnet-4.6");
  assert.equal(prepareGenerationBody({ model: "anthropic/claude-opus-4.8", messages }).model,
    "anthropic/claude-opus-5.5");
});

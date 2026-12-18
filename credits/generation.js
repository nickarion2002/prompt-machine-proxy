const { CreditsError } = require("./errors");

const STEPS = ["style", "lyrics", "secondVariant"];

// For one right and one step. The app asks for a text once, or up to six times when the models fail to give one it can
// use, and then for its corrections. These bounds leave room for a person who tries again after such a failure, and stop
// one right from writing songs without end.
const LIMITS = { drafts: 24, calls: 100 };

/// The check in front of `POST /v1/generate`: whose request it is, for which song, with which right and for which step.
/// Nothing goes to the AI before the answer is yes. `isDraft(body)` says whether the text itself is asked for.
function createGenerationGate({ ledger, signedIn, uuid, isDraft }) {
  return signedIn(async (account, req, token, res, next) => {
    const step = req.get("X-PM-Step");
    if (!STEPS.includes(step)) throw new CreditsError(400, "invalid_step");
    const operationId = uuid(req.get("X-PM-Operation"), "operation"), projectId = uuid(req.get("X-PM-Project"), "project");
    const lyrics = isDraft(req.body);
    // Lyrics are not written with the right to a style.
    if (step === "style" && lyrics) throw new CreditsError(409, "step_not_allowed");
    const draft = step === "style" || lyrics;
    await ledger.startRequest(account.id, { operationId, projectId, step, draft }, LIMITS);
    if (draft) {
      res.on("close", () => {
        if (!res.locals.generated) ledger.returnDraft(operationId, step).catch(() => {});
      });
    }
    return next();
  });
}

module.exports = { createGenerationGate, LIMITS };

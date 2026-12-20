const { test } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, randomBytes } = require("node:crypto");
const { GoogleAuth, OAuth2Client } = require("google-auth-library");
const { playConfig, playApi, PACKAGE } = require("../credits/play-api");

test("Google adapter uses the authenticated official API, encoded token paths and verified audiences", async t => {
  const client_email = "billing@pm.iam.gserviceaccount.com";
  const { privateKey } = generateKeyPairSync("rsa", {modulusLength:2048});
  const env = {
    CREDITS_PLAY_ENABLED:"true",
    CREDITS_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify({client_email,private_key:privateKey.export({format:"pem",type:"pkcs8"})}),
    CREDITS_PLAY_TOKEN_KEY:randomBytes(32).toString("hex"),
    CREDITS_PLAY_RTDN_EMAIL:"push@pm.iam.gserviceaccount.com",
    CREDITS_PLAY_RTDN_AUDIENCE:"https://example.invalid/v1/google-play/notifications",
    CREDITS_PLAY_RTDN_SUBSCRIPTION:"projects/pm/subscriptions/billing",
  };
  assert.throws(()=>playConfig({...env,CREDITS_PLAY_RTDN_EMAIL:client_email}));
  assert.throws(()=>playConfig({...env,CREDITS_PLAY_TOKEN_KEY:"invalid"}));
  const cfg = playConfig(env);
  assert.equal(cfg.sandboxOnly,true);
  assert.equal(playConfig({...env,CREDITS_PLAY_PRODUCTION:"true"}).sandboxOnly,false);
  const api = playApi(cfg);
  const calls = [];
  let code = 200;
  t.mock.method(GoogleAuth.prototype,"getAccessToken",async () => "test-bearer");
  t.mock.method(OAuth2Client.prototype,"verifyIdToken",async ({ audience,idToken }) => {
    if (audience!==cfg.audience || idToken!=="valid") throw new Error();
    return {getPayload:()=>({aud:audience})};
  });
  t.mock.method(global,"fetch",async (url, options)=>{
    calls.push({url,options});
    return new Response(code===200?"{}":"invalid", {status:code});
  });
  const product = "prompt_maschine_generations_3";
  const root = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + PACKAGE + "/purchases";
  const expected = root + "/products/" + product + "/tokens/test%2F%23%3F";
  await api.read(product,"test/#?");
  await api.acknowledge(product,"test/#?");
  await api.voids(10,20,null);
  await api.voids(10,20,"next");
  assert.equal(calls[0].url,expected);
  assert.equal(calls[1].url,expected+":acknowledge");
  assert.equal(calls[1].options.method,"POST");
  assert.equal(calls[1].options.body,"{}");
  assert.equal(new URL(calls[2].url).searchParams.get("startTime"),"10");
  assert.equal(new URL(calls[3].url).searchParams.get("token"),"next");
  for (const {options} of calls) {
    assert.equal(options.headers.Authorization,"Bearer test-bearer");
    assert.equal(options.redirect,"error");
  }
  code = 404;
  await assert.rejects(api.read(product,"absent"),/invalid_purchase/);
  code = 403;
  await assert.rejects(api.read(product,"test"),/play_unavailable/);
  assert.deepEqual(await api.verify("valid"),{aud:cfg.audience});
  await assert.rejects(api.verify("bogus"),/invalid_push/);
});

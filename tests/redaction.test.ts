import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactJsonValue } from "../src/ledger/redaction.ts";

describe("redactJsonValue generic recursive JSON redaction", () => {
  it("redacts strings across nested plain objects and arrays, preserves primitives, and omits undefined keys", () => {
    const input: {
      readonly ok: boolean;
      readonly count: number;
      readonly nullable: null;
      readonly omitted?: string | undefined;
      readonly secretEnv: string;
      readonly nested: {
        readonly path: string;
        readonly winPath: string;
        readonly omittedNested?: number | undefined;
        readonly list: readonly unknown[];
      };
    } = {
      ok: true,
      count: 42,
      nullable: null,
      omitted: undefined,
      secretEnv: "GH_TOKEN=ghp_SecretToken1234567890",
      nested: {
        path: "/Users/alice/workspace/repo/src/index.ts",
        winPath: "C:\\Users\\alice\\repo\\secret.txt",
        omittedNested: undefined,
        list: [
          "Authorization: Bearer abcdef123456",
          "sk-proj1234567890abcdef",
          false,
          0,
          null,
          { inner: "github_pat_AbCdEf1234567890" },
        ],
      },
    };

    const output = redactJsonValue(input);

    assert.equal(output.ok, true);
    assert.equal(output.count, 42);
    assert.equal(output.nullable, null);
    assert.equal("omitted" in output, false);
    assert.equal(Object.hasOwn(output, "omitted"), false);
    assert.equal("omittedNested" in output.nested, false);
    assert.equal(output.secretEnv, "GH_TOKEN=[REDACTED:ENV]");
    assert.equal(output.nested.path, "[REDACTED:PATH]");
    assert.equal(output.nested.winPath, "[REDACTED:PATH]");
    assert.deepEqual(output.nested.list, [
      "Authorization: Bearer [REDACTED:AUTH]",
      "[REDACTED:API_KEY]",
      false,
      0,
      null,
      { inner: "[REDACTED:TOKEN]" },
    ]);

    // Original input must remain completely unmutated
    assert.equal(input.secretEnv, "GH_TOKEN=ghp_SecretToken1234567890");
    assert.equal(input.nested.path, "/Users/alice/workspace/repo/src/index.ts");
    assert.equal(Object.hasOwn(input, "omitted"), true);
    assert.equal(Object.hasOwn(input.nested, "omittedNested"), true);
  });

  it("handles cyclic object and array references with '[Circular]' while preserving shared non-cyclic DAG references", () => {
    const sharedLeaf = {
      token: "ghp_SharedLeafToken123456",
      path: "/home/bob/shared",
    };
    const dag = {
      first: sharedLeaf,
      second: sharedLeaf,
      tuple: [sharedLeaf, sharedLeaf],
    };

    const redactedDag = redactJsonValue(dag);
    assert.deepEqual(redactedDag, {
      first: { token: "[REDACTED:TOKEN]", path: "[REDACTED:PATH]" },
      second: { token: "[REDACTED:TOKEN]", path: "[REDACTED:PATH]" },
      tuple: [
        { token: "[REDACTED:TOKEN]", path: "[REDACTED:PATH]" },
        { token: "[REDACTED:TOKEN]", path: "[REDACTED:PATH]" },
      ],
    });
    assert.notEqual(redactedDag.first, sharedLeaf);
    assert.notEqual(redactedDag.first, redactedDag.second);

    const selfObj: Record<string, unknown> = {
      secret: "sk-CycleSecret123456",
    };
    selfObj.self = selfObj;

    const mutualA: Record<string, unknown> = { label: "/Users/alice/a" };
    const mutualB: Record<string, unknown> = { label: "/Users/alice/b", a: mutualA };
    mutualA.b = mutualB;

    const cyclicArr: unknown[] = ["ghp_ArrayCycle123456"];
    cyclicArr.push(cyclicArr);

    const redactedSelf = redactJsonValue(selfObj);
    assert.deepEqual(redactedSelf, {
      secret: "[REDACTED:API_KEY]",
      self: "[Circular]",
    });

    const redactedMutual = redactJsonValue(mutualA);
    assert.deepEqual(redactedMutual, {
      label: "[REDACTED:PATH]",
      b: {
        label: "[REDACTED:PATH]",
        a: "[Circular]",
      },
    });

    const redactedCyclicArr = redactJsonValue(cyclicArr);
    assert.deepEqual(redactedCyclicArr, ["[REDACTED:TOKEN]", "[Circular]"]);
  });

  it("prevents prototype pollution via '__proto__' keys and preserves idempotency with canonical-token/prefix-spoofing resilience", () => {
    const pollutedPayload: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"apiKey":"sk-ProtoSecret123456","nested":{"__proto__":{"x":1},"ok":true}}',
    );
    const sanitized = redactJsonValue(pollutedPayload);
    assert.equal("polluted" in {}, false);
    assert.equal(Reflect.get({}, "polluted"), undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
    assert.deepEqual(sanitized, {
      apiKey: "[REDACTED:API_KEY]",
      nested: { ok: true },
    });

    const spoofingAndCanonical = {
      alreadyRedactedEnv: "GH_TOKEN=[REDACTED:ENV]",
      spoofedPrefixEnv: "GH_TOKEN=[REDACTED:ENV]leaked_suffix",
      spoofedQuotedEnv: 'API_KEY="[REDACTED:API_KEY]extra"',
      rawPath: "/Users/carol/project/config.json",
      embeddedSecretInPath: "/Users/carol/project/token=ghp_CarolSecret123456",
      authHeader: "Basic dXNlcjpwYXNz",
    };

    const once = redactJsonValue(spoofingAndCanonical);
    assert.equal(once.alreadyRedactedEnv, "GH_TOKEN=[REDACTED:ENV]");
    assert.equal(once.spoofedPrefixEnv, "GH_TOKEN=[REDACTED:ENV]");
    assert.equal(once.spoofedQuotedEnv, "API_KEY=[REDACTED:ENV]");
    assert.equal(once.rawPath, "[REDACTED:PATH]");
    assert.equal(once.embeddedSecretInPath.includes("/Users/carol"), false);
    assert.equal(once.embeddedSecretInPath.includes("ghp_CarolSecret123456"), false);
    assert.equal(once.authHeader, "Basic [REDACTED:AUTH]");

    const twice = redactJsonValue(once);
    assert.deepEqual(twice, once);
  });
});

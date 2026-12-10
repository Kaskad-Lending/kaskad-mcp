const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const stub = require("./helpers/igra-stub.js");
const { GapField, ReadStatus } = require("../dist/read-state.js");
const { OracleStatus, PriceSource } = require("../dist/robinhood-codec.js");
const { AlertLevel } = require("../dist/tools/checkHealthFactor.js");

const ROOT = path.join(__dirname, "..");
const SECTION_HEADING = "## Igra output semantics";
const DOCUMENTED_ENUMS = { GapField, ReadStatus, PriceSource, OracleStatus, AlertLevel };

// Records every process.env name dist/config.js reads while it loads.
const RECORD_ENV_READS = `
  const read = new Set();
  const env = process.env;
  process.env = new Proxy(env, {
    get(target, name) {
      if (typeof name === "string") read.add(name);
      return Reflect.get(target, name);
    },
  });
  require(require("node:path").join(DIST, "config.js"));
  process.env = env;
  report([...read]);
`;

const readDocument = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");

/** AGENTS.md from the semantics heading to the next level-2 heading. */
function semanticsSection() {
  const text = readDocument("AGENTS.md");
  const start = text.indexOf(`\n${SECTION_HEADING}\n`);
  assert.notEqual(start, -1, `AGENTS.md lacks "${SECTION_HEADING}"`);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? text.length : end);
}

describe("igra docs: AGENTS.md output semantics", () => {
  for (const [name, values] of Object.entries(DOCUMENTED_ENUMS)) {
    it(`the Igra output semantics section names every ${name} value in backticks`, () => {
      const section = semanticsSection();
      assert.deepEqual(
        Object.values(values).filter((value) => !section.includes(`\`${value}\``)),
        [],
        `${name} values missing from "${SECTION_HEADING}"`
      );
    });
  }
});

describe("igra docs: README environment variables", () => {
  it("README names in backticks every env variable the Igra config reads on mainnet and on testnet", async () => {
    const read = new Set();
    for (const env of [stub.igraEnv(), stub.igraEnv({ KASKAD_NETWORK: undefined })]) {
      const child = await stub.runChild(RECORD_ENV_READS, env, 10_000);
      assert.equal(child.code, 0, child.stderr);
      for (const name of child.report) read.add(name);
    }
    // Node's own module loader reads NODE_* variables during the require.
    const names = [...read].filter((name) => !name.startsWith("NODE_")).sort();
    assert.ok(names.includes("KASKAD_NETWORK") && names.includes("KASKAD_CHAIN_ID"), names.join(", "));
    const readme = readDocument("README.md");
    assert.deepEqual(
      names.filter((name) => !readme.includes(`\`${name}\``)),
      [],
      "env variables missing from README.md"
    );
  });
});

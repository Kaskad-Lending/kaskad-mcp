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
const ENUM_TABLES = [["GapField", GapField, "`field`"], ["AlertLevel", AlertLevel, "`alertLevel`"]];
const ENV_HEADING = "### Environment variables";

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

/** Names of `process.env.NAME` and `process.env["NAME"]` reads in dist. */
function staticEnvReads() {
  const names = new Set();
  for (const file of fs.readdirSync(stub.DIST, { recursive: true }).filter((name) => name.endsWith(".js"))) {
    const source = fs.readFileSync(path.join(stub.DIST, file), "utf8");
    for (const match of source.matchAll(/process\.env(?:\.([A-Z_][A-Z0-9_]*)|\[\s*["']([A-Z_][A-Z0-9_]*)["']\s*\])/g)) {
      names.add(match[1] ?? match[2]);
    }
  }
  return names;
}

/** Every env name dist/config.js reads while loading on mainnet and on testnet. */
async function configEnvReads() {
  const read = new Set();
  for (const env of [stub.igraEnv(), stub.igraEnv({ KASKAD_NETWORK: undefined })]) {
    const child = await stub.runChild(RECORD_ENV_READS, env, 10_000);
    assert.equal(child.code, 0, child.stderr);
    for (const name of child.report) read.add(name);
  }
  return read;
}

/** First cell of each body row of the first table in `text` whose header row starts with `| ${firstHeader} |`. */
function firstColumn(text, firstHeader) {
  const lines = text.split("\n");
  const header = lines.findIndex((line) => line.startsWith(`| ${firstHeader} |`));
  assert.notEqual(header, -1, `no table headed ${firstHeader}`);
  const cells = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    cells.push(line.split("|")[1].trim());
  }
  return cells;
}

/** README.md from `heading` to the next heading. */
function readmeSection(heading) {
  const text = readDocument("README.md");
  const start = text.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `README.md lacks "${heading}"`);
  const end = text.indexOf("\n#", start + 1);
  return text.slice(start, end === -1 ? text.length : end);
}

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

  for (const [name, values, header] of ENUM_TABLES) {
    it(`the ${header} table has one row per ${name} value, named in backticks in its first cell, and no other rows`, () => {
      assert.deepEqual(
        firstColumn(semanticsSection(), header).sort(),
        Object.values(values).map((value) => `\`${value}\``).sort()
      );
    });
  }
});

describe("igra docs: README environment variables", () => {
  it("README names in backticks every env variable the Igra config reads on mainnet and on testnet", async () => {
    // Node's own module loader reads NODE_* variables during the require.
    const names = [...(await configEnvReads())].filter((name) => !name.startsWith("NODE_")).sort();
    assert.ok(names.includes("KASKAD_NETWORK") && names.includes("KASKAD_CHAIN_ID"), names.join(", "));
    const readme = readDocument("README.md");
    assert.deepEqual(
      names.filter((name) => !readme.includes(`\`${name}\``)),
      [],
      "env variables missing from README.md"
    );
  });

  it("every variable in the README environment table is read by dist/config.js or as process.env.<name> in dist", async () => {
    const documented = firstColumn(readmeSection(ENV_HEADING), "Variable").flatMap((cell) => [...cell.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1]));
    assert.ok(documented.includes("KASKAD_NETWORK") && documented.includes("RPC_URL"), documented.join(", "));
    const read = new Set([...(await configEnvReads()), ...staticEnvReads()]);
    assert.deepEqual(documented.filter((name) => !read.has(name)), [], "README env variables that nothing reads");
  });
});

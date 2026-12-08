const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const source = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('Igra mainnet uses the live signed-price endpoint and consumer wrapper', () => {
  const config = source('src/config.ts');
  const prices = source('src/igra-prices.ts');

  assert.match(config, /uiDataProviderWrapper: process\.env\.KASKAD_CONTRACT_UI_DATA_PROVIDER_WRAPPER \?\? "0x072f25f17f8b31a77e7B0e0E4ec10a3E1d75cd1e"/);
  assert.match(prices, /https:\/\/nuntius\.kaskad\.live\/prices/);
  assert.doesNotMatch(prices, /https:\/\/oracle\.kaskad\.live\/prices/);
});

test('Igra signed-price helper remains read-only', () => {
  const prices = source('src/igra-prices.ts');
  assert.match(prices, /staticCall/);
  assert.doesNotMatch(prices, /MCP_WALLET_KEY|executeTransaction|sendTransaction/);
});

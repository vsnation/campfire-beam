// What a contract transaction did to the wallet (lib/wallet.js contractMoves): netted over all its calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractMoves, shownAppName } from '../../src/lib/wallet.js';

const CHAT = 'e556bf67566cd248991069d38319e749288203a10faffaaffc6e923f3e93c5fc';
const AMM = '729fe098d9fd2b57705db1a05a74103dd4b891f535aef2ae69b47bcfdeef9cbf';

test('a name: only the BEAM paid; the NPH and LP that passed through are not shown as paid and got; the LP is locked', () => {
  const tx = { invoke_data: [
    { contract_id: AMM, amounts: [{ asset_id: 0, amount: '50000000' }, { asset_id: 47, amount: '-1976124' }] },
    { contract_id: AMM, amounts: [{ asset_id: 0, amount: '950834971' }, { asset_id: 47, amount: '1976124' }, { asset_id: 60, amount: '-26860322' }] },
    { contract_id: CHAT, amounts: [{ asset_id: 60, amount: '26860322' }] },
  ] };
  const m = contractMoves(tx);
  assert.deepEqual(m.spends, [{ assetId: 0, amount: 1000834971n }]);
  assert.deepEqual(m.receives, []);
  assert.deepEqual(m.locked, [{ assetId: 60, amount: 26860322n }]);
});

test('a swap is unchanged: one asset out, one in; nothing locked', () => {
  const m = contractMoves({ invoke_data: [{ contract_id: AMM, amounts: [{ asset_id: 0, amount: '100' }, { asset_id: 36, amount: '-9' }] }] });
  assert.deepEqual([m.spends, m.receives, m.locked], [[{ assetId: 0, amount: 100n }], [{ assetId: 36, amount: 9n }], []]);
});

test("the wallet's own calls show as Beam PWA, never by the engine's old internal name", () => {
  assert.equal(shownAppName({ appname: 'BEAM Campfire' }), 'Beam PWA');
  assert.equal(shownAppName({ appname: 'Beam DEX' }), 'Beam DEX');
  assert.equal(shownAppName({}), '');
});

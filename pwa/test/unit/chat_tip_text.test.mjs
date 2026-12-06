// "/tip" typed in a chat: a tip the wallet's Send reviews, an unfinished one that is said (never posted, or the
// sender would think they tipped), or an ordinary message that happens to start with "/tip".
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTip, looksLikeTip } from '../../src/screens/chat_rich_ui.js';

test('/tip: read, refused as unfinished, or an ordinary message', () => {
  assert.deepEqual(parseTip('/tip @alice 2.5'), { name: 'alice', amount: '2.5', aid: 0 });
  assert.equal(parseTip('/tip @alice 0,01 36').aid, 36);
  assert.equal(parseTip('/tip 1.5').name, null);
  for (const x of ['/tip', '/tip @', '/tip @alice', '/tip alice 2', '/tip@alice 2', '/tip @alice 2 bETH', '/tip @alice five', '/tip -1']) {
    assert.equal(parseTip(x), null, x);
    assert.equal(looksLikeTip(x), true, `${x} is refused, not posted`);
  }
  for (const x of ['/tip is broken', '/tip jar is empty', '/tips are nice', 'hello /tip @alice 2']) assert.equal(looksLikeTip(x), false, `${x} is a message`);
});

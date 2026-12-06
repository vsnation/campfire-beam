// A group's name as shown never starts with "@", so no group reads as a person: also not behind invisible marks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupName } from '../../src/screens/chat_groups_ui.js';

test('a group name never shows as an @name', () => {
  for (const n of ['@alice', '＠alice', '﹫alice', ' @alice', '‍@alice', '‌‍@alice', '́@alice', '️@alice', '@@alice']) {
    assert.equal(groupName(n), 'alice', JSON.stringify(n));
  }
  assert.equal(groupName('Pizza club'), 'Pizza club');
  assert.equal(groupName('Club @ noon'), 'Club @ noon');
  assert.equal(groupName('@'), '…');
});

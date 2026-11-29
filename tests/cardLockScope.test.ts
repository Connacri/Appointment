import test from 'node:test';
import assert from 'node:assert/strict';
import { getCardLockBuildingNumbers, getCardLockFloorNumbers } from '../src/locks/cards/scope.ts';
import { decodeCardRecord, encodeMasterCard } from '../src/locks/cards/codec.ts';

test('keeps CardLock building zero and buildings without rooms', () => {
  assert.deepEqual(getCardLockBuildingNumbers([{ no: 0 }, { no: 1 }, { no: -1 }], [
    { building: 0, floor: 0 }, { building: 1, floor: 2 },
  ]), [0, 1]);
});

test('returns floors only for the selected building and keeps ground floor zero', () => {
  const rooms = [
    { building: 0, floor: 0 }, { building: 0, floor: 1 },
    { building: 1, floor: 1 }, { building: 1, floor: 2 },
  ];
  assert.deepEqual(getCardLockFloorNumbers(rooms, 0), [0, 1]);
  assert.deepEqual(getCardLockFloorNumbers(rooms, 1), [1, 2]);
});

const validity = {
  startYear: 2026,
  startMonth: 11,
  startDay: 29,
  startHour: 12,
  endYear: 2027,
  endMonth: 11,
  endDay: 29,
  endHour: 23,
  endMinute: 59,
};

test('encodes FloorCard with the verified floor and plain building fields', () => {
  const bytes = encodeMasterCard({
    cardType: 'floor',
    buildingNo: 1,
    floorNo: 2,
    siteCodeLow: 0x033b,
    validity,
    nonce: 0x29,
  });
  assert.deepEqual(Array.from(bytes.slice(4, 10)), [0x7f, 0x00, 0x02, 0x01, 0x00, 0xd1]);
  const decoded = decodeCardRecord(bytes);
  assert.equal(decoded.type, 'floor');
  assert.equal(decoded.buildingNo, 1);
  assert.equal(decoded.floorNo, 2);
});

test('BuildingCard encoding preserves the selected BldNo in the record', () => {
  for (const buildingNo of [0, 1]) {
    const bytes = encodeMasterCard({
      cardType: 'building',
      buildingNo,
      siteCodeLow: 0x033b,
      validity,
      nonce: 0x29,
    });
    assert.equal(bytes[4], buildingNo);
    assert.equal(bytes[7], 0x80 | buildingNo);
    const decoded = decodeCardRecord(bytes);
    assert.equal(decoded.type, 'building');
    assert.equal(decoded.buildingNo, buildingNo);
  }
});

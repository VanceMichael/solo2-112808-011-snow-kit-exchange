import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  boardLevel,
  findPairing,
  gradeSatisfies,
  isShopClosed,
  serialInRange,
  windowsOverlap,
} from '../service/domain.mjs';

const pairings = [
  { id: 'P3', boot_class: 'B44', binding_class: 'T11', board_class: 'L1' },
  { id: 'P4', boot_class: 'B44', binding_class: 'T11', board_class: 'L2' },
  { id: 'P5', boot_class: 'B46', binding_class: 'T11', board_class: 'L2' },
];

test('序列号维护批次按厂牌前缀和数字区间判定', () => {
  assert.equal(serialInRange('H-505', 'H-500', 'H-509'), true);
  assert.equal(serialInRange('H-500', 'H-500', 'H-509'), true);
  assert.equal(serialInRange('H-509', 'H-500', 'H-509'), true);
  assert.equal(serialInRange('H-510', 'H-500', 'H-509'), false);
  // 不同前缀不能被数字区间误伤
  assert.equal(serialInRange('J-505', 'H-500', 'H-509'), false);
  // 非数字尾部退回字符串比较
  assert.equal(serialInRange('X-AA', 'X-A', 'X-B'), true);
});

test('租借时段按半开区间判断重叠', () => {
  const r1 = ['2026-12-18T09:00:00+08:00', '2026-12-18T16:00:00+08:00'];
  assert.equal(windowsOverlap(...r1, '2026-12-18T10:00:00+08:00', '2026-12-18T12:00:00+08:00'), true);
  // 首尾相接不重叠：时段包含起点不包含终点
  assert.equal(windowsOverlap(...r1, '2026-12-18T16:00:00+08:00', '2026-12-18T18:00:00+08:00'), false);
  assert.equal(windowsOverlap(...r1, '2026-12-18T07:00:00+08:00', '2026-12-18T09:00:00+08:00'), false);
});

test('同系列配对必须落在供货配置行上，同码不同系列不能凑套', () => {
  assert.equal(findPairing(pairings, 'B44', 'T11', 'L1')?.id, 'P3');
  assert.equal(findPairing(pairings, 'B46', 'T11', 'L1'), null);
  assert.equal(findPairing(pairings, 'B44', 'T11', 'L2')?.id, 'P4');
});

test('板级只能平级或升级，降级不满足订单请求', () => {
  assert.equal(gradeSatisfies('L1', 'L1'), true);
  assert.equal(gradeSatisfies('L1', 'L2'), true);
  assert.equal(gradeSatisfies('L2', 'L1'), false);
  assert.equal(boardLevel('L2'), 2);
});

test('关场窗口同样按半开区间判定', () => {
  const closures = [{ id: 'C1', shop: 'hill', event: 'no_rentals', begin: '2026-12-18T09:30:00+08:00', end: '2026-12-18T16:00:00+08:00' }];
  assert.equal(isShopClosed(closures, 'hill', '2026-12-18T09:29:59+08:00'), false);
  assert.equal(isShopClosed(closures, 'hill', '2026-12-18T09:30:00+08:00'), true);
  assert.equal(isShopClosed(closures, 'hill', '2026-12-18T15:59:59+08:00'), true);
  assert.equal(isShopClosed(closures, 'valley', '2026-12-18T10:00:00+08:00'), false);
});

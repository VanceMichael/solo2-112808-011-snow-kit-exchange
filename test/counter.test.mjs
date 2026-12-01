import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createApp } from '../service/app.mjs';
import { AppError } from '../service/domain.mjs';
import { createStore, loadSamples } from '../service/store.mjs';

const sampleDir = new URL('../samples/', import.meta.url);

async function newApp() {
  const tables = await loadSamples(sampleDir);
  return createApp(createStore(tables));
}

async function expectError(code, fn) {
  let caught;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AppError, `期望 AppError，实际 ${caught}`);
  assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}`);
  return caught;
}

// 演练时点：维护通知 09:08；hill 关场 09:30–16:00。
const T0900 = '2026-12-18T09:00:00+08:00';
const T0912 = '2026-12-18T09:12:00+08:00';
const T0920 = '2026-12-18T09:20:00+08:00';
const T1000 = '2026-12-18T10:00:00+08:00';
const T1045 = '2026-12-18T10:45:00+08:00';
const T1100 = '2026-12-18T11:00:00+08:00';
const T1130 = '2026-12-18T11:30:00+08:00';
const T1200 = '2026-12-18T12:00:00+08:00';

test('可用套枚举：同系列才能配对，维护批次与故障只挡新套承诺', async () => {
  const app = await newApp();

  // 09:00 在维护通知 09:08 之前，S02/H-505 此时仍可承诺
  const before = app.availability({ booking: 'R1', at: T0900 });
  const beforeKits = before.kits.map((kit) => kit.assets);
  assert.ok(beforeKits.some((a) => a.binding === 'S02'));

  const after = app.availability({ booking: 'R1', at: T1000 });
  const s02 = after.kits.find((kit) => kit.assets.binding === 'S02');
  assert.ok(s02);
  assert.equal(s02.available, false);
  assert.deepEqual(s02.blockers.S02.map((r) => r.code), ['maintenance_hold']);

  // B46 鞋只能配 L2，不能出现在 L1 订单的合法候选里
  assert.ok(!after.kits.some((kit) => kit.assets.boot === 'S08' && kit.board_class === 'L1'));

  // 门店报故障只停用这一件
  app.reportFault({ at: T1000, asset: 'S03', reason: '板刃崩口' });
  const view = app.availability({ booking: 'R1', at: T1000 });
  const withS03 = view.kits.filter((kit) => kit.assets.board === 'S03');
  assert.ok(withS03.every((kit) => kit.blockers.S03?.some((r) => r.code === 'fault')));
  // 同店同型号其他板不受故障影响：S09 不携带 fault 理由（能否成套另看固定器占用）
  assert.ok(view.kits
    .filter((kit) => kit.assets.board === 'S09')
    .every((kit) => !kit.blockers.S09?.some((r) => r.code === 'fault')));

  app.clearFault({ at: T1045, asset: 'S03' });
  const cleared = app.availability({ booking: 'R1', at: T1045 });
  assert.ok(!cleared.kits.some((kit) => kit.blockers.S03?.some((r) => r.code === 'fault')));
});

test('一张单不能被两个柜台各拿走一份通用件：待复报价接受时再次核对占用', async () => {
  const app = await newApp();
  // O2（R2）已接受：S05,S07,S06 物化为 prepared 承诺
  const r2 = app.renterView({ booking: 'R2', at: T1000 });
  assert.deepEqual(r2.items.map((i) => i.asset).sort(), ['S05', 'S06', 'S07']);

  // R1 想在重叠时段直接锁走 S07（通用固定器）→ 被 R2 的承诺挡住
  await expectError('asset_unavailable', () => app.lockKit({
    booking: 'R1',
    at: T0920,
    assets: ['S05', 'S07', 'S06'],
  }));

  // O1（R1）待复且包含已被 R2 承诺的 S07 → 接受必须被拒，拒绝仍然有效
  await expectError('asset_unavailable', () => app.decideOffer({ offer: 'O1', at: T1045, decision: 'accepted' }));
  const rejected = app.decideOffer({ offer: 'O1', at: T1045, decision: 'rejected' });
  assert.equal(rejected.state, 'rejected');
});

test('待领取换件：旧 prepared 事实作废，新件另立约定且不伪造归还', async () => {
  const app = await newApp();
  // R2 的 O2 已接受并物化为 prepared；先解除维护批次，让 S04/S07 可作换入候选
  app.addMaintenanceHold({
    id: 'M2',
    serial_from: 'H-500',
    serial_to: 'H-509',
    action: 'release',
    notified_at: '2026-12-18T09:15:00+08:00',
  });
  // 维护未解除前，含区间内固定器的换套必须被整体拒绝
  const held = await newApp();
  await expectError('asset_unavailable', () => held.changePreparedKit({
    booking: 'R2',
    at: T0920,
    return_assets: ['S05', 'S07', 'S06'],
    take_assets: ['S08', 'S04', 'S09'],
  }));

  // 解除后平级换件（L2→L2）：旧 prepared 事实作废，新件进入待领，不产生归还事实
  const changed = app.changePreparedKit({
    booking: 'R2',
    at: T0920,
    return_assets: ['S05', 'S07', 'S06'],
    take_assets: ['S08', 'S04', 'S09'],
  });
  assert.equal(changed.superseded_handoffs.length, 3);
  const view = app.renterView({ booking: 'R2', at: T0920 });
  assert.deepEqual(view.items.map((i) => i.state), ['prepared', 'prepared', 'prepared']);
  assert.deepEqual(view.items.map((i) => i.asset).sort(), ['S04', 'S08', 'S09']);
  assert.ok(!view.items.some((i) => i.state === 'return_received'));
  // 旧事实仍可追溯，但不再是生效交接
  assert.ok(!view.items.some((i) => i.asset === 'S07'));

  // 已领件不能走待领取换件：先领用再换应被拒
  app.pickUp({ booking: 'R2', at: T1000, shop: 'valley', assets: ['S08', 'S04', 'S09'] });
  await expectError('handoff_state_conflict', () => app.changePreparedKit({
    booking: 'R2',
    at: T1045,
    return_assets: ['S08', 'S04', 'S09'],
    take_assets: ['S05', 'S07', 'S06'],
  }));
});

test('升级报价：逐件押金上限受订单押金约束，接受后才构成承诺', async () => {
  const app = await newApp();
  // T0900 维护通知尚未生效：S02 可用；S01/S03 在 R1 上已有交接，报价候选改用未占用件组合不可行，
  // 因此押金超额用 R2 在维护解除后的可承诺组合验证。
  app.addMaintenanceHold({
    id: 'M2',
    serial_from: 'H-500',
    serial_to: 'H-509',
    action: 'release',
    notified_at: '2026-12-18T09:15:00+08:00',
  });
  // 先解除 R2 原 O2 套的占用，腾出 S05/S07/S06
  app.changePreparedKit({
    booking: 'R2',
    at: T0920,
    return_assets: ['S05', 'S07', 'S06'],
    take_assets: ['S08', 'S04', 'S09'],
  });

  await expectError('deposit_cap_exceeds_booking', () => app.makeOffer({
    booking: 'R1',
    at: T0920,
    entries: 'S05,S07,S06',
    rent_cents: 28000,
    deposit_caps: { S05: 20000, S07: 18000, S06: 20000 }, // 合计 58000 > R1 押金 50000
  }));

  const offer = app.makeOffer({
    booking: 'R1',
    at: T0920,
    entries: 'S05,S07,S06',
    rent_cents: 28000,
    deposit_caps: { S05: 12000, S07: 18000, S06: 20000 },
  });
  assert.equal(offer.state, 'pending');
  // 待复报价不占用：R1 租客视图里仍提示费用待确认
  const before = app.renterView({ booking: 'R1', at: T0920 });
  assert.ok(before.fees_awaiting_confirmation.some((f) => f.id === offer.id));
  // 待复期间该套还没成为承诺
  assert.ok(!before.items.some((i) => i.asset === 'S06'));

  // 接受后物化为 prepared，并建立逐件押金上限约定
  const decided = app.decideOffer({ offer: offer.id, at: T1000, decision: 'accepted' });
  assert.equal(decided.state, 'accepted');
  const after = app.renterView({ booking: 'R1', at: T1000 });
  assert.ok(after.items.some((i) => i.asset === 'S06' && i.state === 'prepared'));
  assert.ok(after.items.find((i) => i.asset === 'S06').deposit.cap_cents === 20000);
});

test('已领件替换必须交回事实与替换领用事实逐件对应，不能一次换件把鞋结为已回库', async () => {
  const app = await newApp();
  app.addMaintenanceHold({
    id: 'M2',
    serial_from: 'H-500',
    serial_to: 'H-509',
    action: 'release',
    notified_at: '2026-12-18T09:15:00+08:00',
  });
  // R2 的 O2 套（S05 鞋 / S07 固定器 / S06 板）在 valley 全部领用
  app.pickUp({ booking: 'R2', at: T0920, shop: 'valley', assets: ['S05', 'S07', 'S06'] });

  // 没有交回事实就确认替换 → 拒绝，原鞋仍在客户手上，不会被结为已回库
  await expectError('return_missing', () => app.confirmExchange({
    booking: 'R2',
    at: T1000,
    pairs: [{ return_asset: 'S05', take_asset: 'S08' }],
  }));
  const stillOut = app.renterView({ booking: 'R2', at: T1000 });
  assert.equal(stillOut.items.find((i) => i.asset === 'S05').state, 'accepted');

  // 旧鞋交回 valley 核验，但新鞋尚未现场领用 → 仍不能确认
  app.registerReturn({ booking: 'R2', at: T1000, shop: 'valley', assets: ['S05'] });
  await expectError('pickup_missing', () => app.confirmExchange({
    booking: 'R2',
    at: T1045,
    pairs: [{ return_asset: 'S05', take_asset: 'S08' }],
  }));

  // 新鞋 S08 锁套并现场领用，再逐件对应确认
  app.lockKit({ booking: 'R2', at: T1045, assets: ['S08', 'S04', 'S09'] });
  app.pickUp({ booking: 'R2', at: T1100, shop: 'valley', assets: ['S08'] });
  const confirmed = app.confirmExchange({
    booking: 'R2',
    at: T1100,
    pairs: [{ return_asset: 'S05', take_asset: 'S08' }],
  });
  assert.equal(confirmed.exchanges[0].position, 'boot');

  // 同位置校验：鞋不能换成板（S06 板已领用，状态满足后才轮到位置比对）
  await expectError('position_mismatch', () => app.confirmExchange({
    booking: 'R2',
    at: T1100,
    pairs: [{ return_asset: 'S05', take_asset: 'S06' }],
  }));

  // 待确定的损坏只挂在原件约定上：新件不背旧件的争议与押金冻结
  app.reportFault({ at: T1130, asset: 'S05', reason: '鞋底异常磨损待归责' });
  const view = app.renterView({ booking: 'R2', at: T1130 });
  const oldBoot = view.items.find((i) => i.asset === 'S05');
  const newBoot = view.items.find((i) => i.asset === 'S08');
  assert.equal(oldBoot.state, 'return_received');
  assert.equal(newBoot.state, 'accepted');
  // 新件是平级换入、沿用原套安排，本身没有独立押金冻结
  assert.equal(newBoot.deposit?.frozen_by_dispute ?? false, false);
  // 原鞋的押金约定仍然独立存在
  assert.ok(oldBoot.deposit.cap_cents > 0);
});

test('跨店归还与检修：未关闭检验前当晚不能再租，关闭后恢复承诺', async () => {
  const app = await newApp();
  // S01 来源事实：station accepted → valley return_received
  const view = app.renterView({ booking: 'R1', at: T1100 });
  const boot = view.items.find((i) => i.asset === 'S01');
  assert.equal(boot.state, 'return_received');
  assert.equal(boot.shop, 'valley');

  // 已回库但未检修：新订单不能拿它组套
  const candidates = app.availability({ booking: 'R2', at: T1100 });
  assert.ok(candidates.kits
    .filter((kit) => kit.assets.boot === 'S01')
    .every((kit) => kit.blockers.S01?.some((r) => r.code === 'awaiting_inspection')));

  // 划痕争议未结清不能释放该件押金
  await expectError('damage_dispute_open', () => app.releaseDeposit({
    booking: 'R1', at: T1100, asset: 'S01', cents: 12000,
  }));

  // 晚到检修结论：正常磨损 → 解除争议，再关闭检验
  app.resolveDamage({ damage: 'Z1', at: T1130, responsibility: 'wear' });
  app.closeInspection({ booking: 'R1', at: T1130, asset: 'S01', responsibility: 'wear' });

  // 争议解除后押金可按逐件上限释放
  const release = app.releaseDeposit({ booking: 'R1', at: T1200, asset: 'S01', cents: 12000 });
  assert.equal(release.kind, 'released');

  // 检修关闭后 S01 不再挡新承诺（门店与故障原因另算）
  const after = app.availability({ booking: 'R2', at: T1200 });
  assert.ok(!after.kits.some((kit) => kit.blockers.S01?.some((r) => r.code === 'awaiting_inspection')));
});

test('押金按件按次签借上限核对，争议只锁相关件，损坏归责可更正并扣留', async () => {
  const app = await newApp();
  app.addMaintenanceHold({
    id: 'M2',
    serial_from: 'H-500',
    serial_to: 'H-509',
    action: 'release',
    notified_at: '2026-12-18T09:15:00+08:00',
  });
  // S02 没有损坏争议：可以按上限释放，不受 S01 争议影响
  const ok = app.releaseDeposit({ booking: 'R1', at: T1100, asset: 'S02', cents: 18000 });
  assert.equal(ok.cents, 18000);
  await expectError('deposit_cap_exceeded', () => app.releaseDeposit({
    booking: 'R1', at: T1100, asset: 'S02', cents: 1,
  }));

  // R2 套领用后跨店归还，逐件扣留受该件本次签借上限约束
  app.pickUp({ booking: 'R2', at: T0920, shop: 'valley', assets: ['S05', 'S07', 'S06'] });
  await expectError('deposit_cap_exceeded', () => app.registerReturn({
    booking: 'R2',
    at: T1000,
    shop: 'station',
    assets: ['S06'],
    withheld: { S06: 20001 },
  }));
  const returned = app.registerReturn({
    booking: 'R2',
    at: T1000,
    shop: 'station',
    assets: ['S06'],
    withheld: { S06: 8000 },
  });
  assert.equal(returned.return_received[0].received_shop, 'station');
  // 扣留后该件可释放余额相应减少
  await expectError('deposit_cap_exceeded', () => app.releaseDeposit({
    booking: 'R2', at: T1100, asset: 'S06', cents: 12001,
  }));
  const rest = app.releaseDeposit({ booking: 'R2', at: T1100, asset: 'S06', cents: 12000 });
  assert.equal(rest.cents, 12000);

  // 归责结论晚到可以更正：先判租客责任，同一份损坏报告不能重复归责
  app.resolveDamage({ damage: 'Z1', at: T1130, responsibility: 'renter' });
  app.closeInspection({ booking: 'R1', at: T1130, asset: 'S01', responsibility: 'renter' });
  await expectError('already_resolved', () => app.resolveDamage({
    damage: 'Z1', at: T1200, responsibility: 'wear',
  }));
});

test('关场后余件不消失：可换场承接或终止剩余租借，已领已退事实保留', async () => {
  const app = await newApp();
  // R1：S01 已跨店归还（来源事实），S02 仍 prepared 待 hill 交付，hill 09:30 关场
  const before = app.renterView({ booking: 'R1', at: T1000 });
  assert.deepEqual(before.next_pickup.map((p) => p.asset), ['S02']);

  // 未关场门店的订单不能做关场决策
  await expectError('shop_open', () => app.closureDecision({
    booking: 'R2', at: T1000, decision: 'terminate',
  }));

  // 换场到 valley：S02 是 hill 的件且维护批次仍生效 → 拒绝，余件仍在待办
  await expectError('relocate_blocked', () => app.closureDecision({
    booking: 'R1', at: T1000, decision: 'relocate', target_shop: 'valley',
  }));
  const stillThere = app.shopView({ shop: 'hill', at: T1000 });
  assert.ok(stillThere.owed_delivery.some((e) => e.asset === 'S02'));

  // 维护解除后，hill 余件仍不在 valley 资产册上 → 换场依旧不能凭空跨店调拨；
  // 柜台需走整套换件（change-prepared-kit）在 valley 重新配套，本用例继续验证终止路径。
  app.addMaintenanceHold({
    id: 'M2',
    serial_from: 'H-500',
    serial_to: 'H-509',
    action: 'release',
    notified_at: '2026-12-18T09:40:00+08:00',
  });

  // 终止路径：prepared 余件承诺取消，accepted/return_received 事实原样保留
  const terminateApp = await newApp();
  const decision = terminateApp.closureDecision({ booking: 'R1', at: T1000, decision: 'terminate' });
  assert.deepEqual(decision.remaining, ['S02']);
  const after = terminateApp.renterView({ booking: 'R1', at: T1000 });
  assert.deepEqual(after.next_pickup, []);
  assert.deepEqual(after.items.map((i) => i.asset), ['S01']);
  assert.equal(after.closure_decision.decision, 'terminate');

  // 正向换场：解除维护后在 valley 用 valley 资产整套重配（先解除 R2 占用），再换场承接
  const relocateApp = await newApp();
  relocateApp.addMaintenanceHold({
    id: 'M2',
    serial_from: 'H-500',
    serial_to: 'H-509',
    action: 'release',
    notified_at: '2026-12-18T09:40:00+08:00',
  });
  // R2 尚未领用，直接把它的 O2 套改配到另一组 valley 件，腾出 S05/S07/S06
  relocateApp.changePreparedKit({
    booking: 'R2',
    at: '2026-12-18T09:50:00+08:00',
    return_assets: ['S05', 'S07', 'S06'],
    take_assets: ['S08', 'S04', 'S09'],
  });
  // R1 待领余件只有固定器 S02（鞋 S01 已跨店回库、板 S03 在资料中无交接），
  // 按位置把固定器换到 valley 的 S07，配对等级仍满足 R1 的 L1 请求。
  relocateApp.changePreparedKit({
    booking: 'R1',
    at: '2026-12-18T09:55:00+08:00',
    return_assets: ['S02'],
    take_assets: ['S07'],
  });
  const relocated = relocateApp.closureDecision({
    booking: 'R1',
    at: T1000,
    decision: 'relocate',
    target_shop: 'valley',
  });
  assert.equal(relocated.target_shop, 'valley');
  const r1View = relocateApp.renterView({ booking: 'R1', at: T1000 });
  assert.deepEqual(r1View.next_pickup, [{ asset: 'S07', shop: 'valley' }]);
  // 已跨店归还的 S01 事实不受换场影响
  assert.equal(r1View.items.find((i) => i.asset === 'S01').state, 'return_received');
});

test('门店视图按店列出欠交付、待退、待检与不可承诺理由', async () => {
  const app = await newApp();
  const hill = app.shopView({ shop: 'hill', at: T1000 });
  assert.equal(hill.closed, true);
  assert.ok(hill.owed_delivery.some((e) => e.asset === 'S02' && e.booking === 'R1'));

  const valley = app.shopView({ shop: 'valley', at: T1100 });
  const inspection = valley.awaiting_inspection.find((e) => e.asset === 'S01');
  assert.ok(inspection);
  assert.ok(inspection.reasons.some((r) => r.code === 'damage_dispute'));

  // S04/H-507 在维护区间内 → valley 视图明确给出不能继续承诺的理由
  const blocked = valley.blocked_assets.find((e) => e.asset === 'S04');
  assert.ok(blocked);
  assert.deepEqual(blocked.reasons.map((r) => r.code), ['maintenance_hold']);
});

test('租客视图回答：还剩什么要还、哪项费用等确认、新约去哪取', async () => {
  const app = await newApp();
  const view = app.renterView({ booking: 'R1', at: T1045 });
  // S01 已回库待检，S02 仍待 hill 领取
  assert.equal(view.items.find((i) => i.asset === 'S01').state, 'return_received');
  assert.deepEqual(view.next_pickup, [{ asset: 'S02', shop: 'hill' }]);
  // O1 待复报价 + Z1 划痕争议都在等确认
  assert.ok(view.fees_awaiting_confirmation.some((f) => f.kind === 'counter_offer' && f.id === 'O1'));
  assert.ok(view.fees_awaiting_confirmation.some((f) => f.kind === 'damage_dispute'));
  // 押金按件呈现，争议件冻结
  const boot = view.items.find((i) => i.asset === 'S01');
  assert.equal(boot.deposit.cap_cents, 12000);
  assert.equal(boot.deposit.frozen_by_dispute, true);
});

test('关场门店不得发放，错误时间格式直接拒绝', async () => {
  const app = await newApp();
  await expectError('shop_closed', () => app.pickUp({
    booking: 'R1', at: T1000, shop: 'hill', assets: ['S02'],
  }));
  await expectError('bad_time', () => app.pickUp({
    booking: 'R1', at: '2026-12-18 10:00', shop: 'valley', assets: ['S02'],
  }));
});

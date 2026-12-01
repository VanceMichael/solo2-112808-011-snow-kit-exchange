// 应用层：柜台命令（写）与查询（读）。
// 每条写命令都对应可核对的事实追加；任何校验失败抛 AppError，不产生部分写入。
import {
  AppError,
  activeMaintenanceHolds,
  assetBlockers,
  boardLevel,
  candidateKits,
  currentHandoff,
  findPairing,
  gradeSatisfies,
  isShopClosed,
  offerEntries,
  openDamageOn,
  requireIsoAt,
  sortedFeed,
} from './domain.mjs';
import { nextId, requireRecord } from './store.mjs';

export function createApp(store) {
  const requireBooking = (id) => requireRecord(store.bookings, id, '订单');
  const requireAsset = (id) => requireRecord(store.equipment, id, '器材');
  const openHandoff = (bookingId, assetId) => {
    const handoff = currentHandoff(store, bookingId, assetId);
    if (!handoff) throw new AppError('not_found', `订单 ${bookingId} 与器材 ${assetId} 之间没有生效交接`);
    return handoff;
  };

  // 同一订单同一件可能因换件产生多版押金约定，统一取最新一版核对上限。
  const latestDeposit = (bookingId, assetId) => store.deposits
    .filter((d) => d.booking === bookingId && d.asset === assetId)
    .sort((a, b) => Date.parse(b.agreed_at ?? '1970-01-01T00:00:00Z') - Date.parse(a.agreed_at ?? '1970-01-01T00:00:00Z'))[0]
    ?? null;

  // 押金流水按“订单 + 件”汇总，避免同件多版约定把上限拆碎。
  const assetMovements = (bookingId, assetId) => {
    const depositIds = new Set(store.deposits
      .filter((d) => d.booking === bookingId && d.asset === assetId)
      .map((d) => d.id));
    return store.depositMovements.filter((m) => depositIds.has(m.deposit));
  };

  function assertShopOpen(shop, at) {
    if (isShopClosed(store.closures, shop, at)) {
      throw new AppError('shop_closed', `门店 ${shop} 在 ${at} 处于停止租借状态`);
    }
  }

  // 解析一组器材编号：每个位置（鞋/固定器/板）至多一件，至少给出一件。
  function resolveAssets(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new AppError('bad_request', '必须给出器材编号');
    }
    const assets = ids.map((id) => requireAsset(id));
    const byKind = Object.groupBy(assets, (asset) => asset.kind);
    const result = { boot: null, binding: null, board: null };
    for (const kind of ['boot', 'binding', 'board']) {
      const list = byKind[kind] ?? [];
      if (list.length > 1) {
        throw new AppError('bad_kit', `同一位置 ${kind} 给出了多件器材`);
      }
      result[kind] = list[0] ?? null;
    }
    return result;
  }

  // 校验一组（可能是部分位置的）器材与订单等级相容。
  // 仅当换入后三个位置都齐时才要求落在同一供货配对行；部分换件只核对涉及类别的相容性与不降级。
  function assertPairingPartial(assets, requestedClass, existing) {
    const merged = {
      boot: assets.boot ?? existing.boot,
      binding: assets.binding ?? existing.binding,
      board: assets.board ?? existing.board,
    };
    if (merged.boot && merged.binding && merged.board) {
      assertPairing(merged, requestedClass);
      return;
    }
    if (merged.board && !gradeSatisfies(requestedClass, merged.board.class)) {
      throw new AppError('grade_below_booking', `板级 ${merged.board.class} 低于订单请求等级 ${requestedClass}`);
    }
    if (merged.boot && merged.binding) {
      const compatible = store.pairings.some((row) => row.boot_class === merged.boot.class
        && row.binding_class === merged.binding.class
        && (!merged.board || row.board_class === merged.board.class));
      if (!compatible) {
        throw new AppError('incompatible_kit', `鞋 ${merged.boot.class} 与固定器 ${merged.binding.class} 没有相容供货配对`);
      }
    }
  }

  // 订单当前生效的整套（按位置取最新交接的器材；已回库待检件仍占据该位置）。
  function currentKitAssets(bookingId) {
    const result = { boot: null, binding: null, board: null };
    for (const handoff of store.handoffs.filter((h) => h.booking === bookingId && !h.superseded_by)) {
      const asset = requireAsset(handoff.asset);
      if (['prepared', 'accepted', 'return_received'].includes(handoff.state)) {
        result[asset.kind] = asset;
      }
    }
    return result;
  }

  function assertPairing(assets, requestedClass) {
    const pairing = findPairing(store.pairings, assets.boot.class, assets.binding.class, assets.board.class);
    if (!pairing) {
      throw new AppError(
        'incompatible_kit',
        `鞋 ${assets.boot.class} / 固定器 ${assets.binding.class} / 板 ${assets.board.class} 不在同一供货配对内`
      );
    }
    if (!gradeSatisfies(requestedClass, assets.board.class)) {
      throw new AppError(
        'grade_below_booking',
        `板级 ${assets.board.class} 低于订单请求等级 ${requestedClass}`
      );
    }
    return pairing;
  }

  function assertNoBlockers(assets, booking, at) {
    const blockers = {};
    for (const asset of Object.values(assets).filter(Boolean)) {
      const reasons = assetBlockers(store, asset, booking, at);
      if (reasons.length) blockers[asset.id] = reasons;
    }
    if (Object.keys(blockers).length) {
      throw new AppError('asset_unavailable', '存在不能组成新套的器材', blockers);
    }
  }

  function acceptedOfferCovering(bookingId, assetIds) {
    const wanted = new Set(assetIds);
    return store.offers.find((offer) => offer.booking === bookingId
      && offer.state === 'accepted'
      && assetIds.every((id) => offerEntries(offer).includes(id))
      && [...wanted].size === assetIds.length) ?? null;
  }

  // ---- 写命令 -------------------------------------------------------------

  /** 选套/锁套：为预订时段把三件器材登记为 prepared，占用到订单时段。 */
  function lockKit({ booking, at, assets: assetIds }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    const assets = resolveAssets(assetIds);
    if (!assets.boot || !assets.binding || !assets.board) {
      throw new AppError('bad_kit', '锁套必须给出鞋、固定器、板各一件');
    }
    assertPairing(assets, bookingRow.requested_class);
    assertNoBlockers(assets, bookingRow, at);

    const created = [];
    for (const asset of Object.values(assets)) {
      const existing = currentHandoff(store, booking, asset.id);
      if (existing && existing.state === 'prepared') {
        created.push(existing); // 幂等：同一订单重复锁同一件不重复占用
        continue;
      }
      if (existing) {
        throw new AppError('handoff_state_conflict', `器材 ${asset.id} 已处于 ${existing.state}，不能重新锁套`, {
          handoff: existing.id,
        });
      }
      const handoff = {
        id: nextId(store, 'handoff'),
        booking,
        asset: asset.id,
        shop: asset.shop,
        state: 'prepared',
        fact_at: at,
        superseded_by: null,
      };
      store.handoffs.push(handoff);
      created.push(handoff);
    }
    return { locked: created.map((h) => ({ id: h.id, asset: h.asset, state: h.state })) };
  }

  /** 待领取阶段改尺码/换件：支持整套或按位置换；旧 prepared 事实作废，新件继续待领。 */
  function changePreparedKit({ booking, at, return_assets, take_assets, offer = null }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    const next = resolveAssets(take_assets);
    const oldAssets = resolveAssets(return_assets);

    // 换入与换出必须覆盖相同的位置。
    const positions = (group) => ['boot', 'binding', 'board'].filter((kind) => group[kind]);
    if (positions(next).join(',') !== positions(oldAssets).join(',')) {
      throw new AppError('position_mismatch', '换入与换出器材的位置必须一一对应');
    }

    const oldHandoffs = {};
    for (const asset of positions(oldAssets).map((kind) => oldAssets[kind])) {
      const handoff = openHandoff(booking, asset.id);
      if (handoff.state !== 'prepared') {
        throw new AppError('handoff_state_conflict', `器材 ${asset.id} 已被领取，待领取换件不适用；请走交回+替换确认`, {
          handoff: handoff.id,
        });
      }
      oldHandoffs[asset.kind] = handoff;
    }

    // 用换入件替换对应位置后，整组仍须落在同一供货配对且不降级。
    const existing = currentKitAssets(booking);
    assertPairingPartial(next, bookingRow.requested_class, existing);

    const resultingBoard = next.board ?? existing.board;
    const gradeUp = resultingBoard
      ? boardLevel(resultingBoard.class) > boardLevel(bookingRow.requested_class)
      : false;
    let offerRow = null;
    if (gradeUp) {
      if (!offer) throw new AppError('offer_required', '升级到更高板级必须提供已接受的柜台报价');
      offerRow = requireRecord(store.offers, offer, '报价');
      if (offerRow.booking !== booking || offerRow.state !== 'accepted') {
        throw new AppError('offer_not_accepted', `报价 ${offer} 未被该订单租客接受`);
      }
      if (!take_assets.every((id) => offerEntries(offerRow).includes(id))) {
        throw new AppError('offer_mismatch', '报价条目不覆盖拟换入的全部器材');
      }
    }
    assertNoBlockers(next, bookingRow, at);

    const superseded = [];
    const supersededOffers = new Set();
    for (const handoff of Object.values(oldHandoffs)) {
      handoff.superseded_by = `replaced@${at}`;
      superseded.push(handoff.id);
      // 若旧交接来自某条已接受报价，该报价的承诺随换件一并失效，避免继续占用。
      if (handoff.via_offer) supersededOffers.add(handoff.via_offer);
    }
    for (const offerId of supersededOffers) {
      const stale = store.offers.find((o) => o.id === offerId && o.state === 'accepted');
      if (stale) stale.state = 'superseded';
    }
    const created = [];
    for (const asset of positions(next).map((kind) => next[kind])) {
      const handoff = {
        id: nextId(store, 'handoff'),
        booking,
        asset: asset.id,
        shop: asset.shop,
        state: 'prepared',
        fact_at: at,
        superseded_by: null,
      };
      store.handoffs.push(handoff);
      created.push(handoff);
      addDepositForNewAsset(bookingRow, asset, offerRow, at);
    }
    return {
      superseded_handoffs: superseded,
      prepared: created.map((h) => ({ id: h.id, asset: h.asset, state: h.state })),
      offer: offerRow?.id ?? null,
    };
  }

  function addDepositForNewAsset(bookingRow, asset, offerRow, at) {
    if (store.deposits.some((d) => d.booking === bookingRow.id && d.asset === asset.id)) return;
    // 平级换件没有新报价：沿用原套押金安排，逐件上限在报价路径另行约定。
    if (!offerRow) return;
    if (!offerRow.deposit_caps?.[asset.id]) {
      throw new AppError('deposit_cap_missing', `新件 ${asset.id} 缺少本次签借的逐件押金上限约定`);
    }
    const caps = Object.values(offerRow.deposit_caps);
    const total = caps.reduce((sum, cents) => sum + cents, 0);
    if (total > bookingRow.deposit_cents) {
      throw new AppError('deposit_cap_exceeds_booking', `报价逐件押金合计 ${total} 超过订单押金 ${bookingRow.deposit_cents}`);
    }
    store.deposits.push({
      id: nextId(store, 'movement').replace('M', 'F'),
      booking: bookingRow.id,
      asset: asset.id,
      cents: offerRow.deposit_caps[asset.id],
      agreed_at: at,
      via_offer: offerRow.id,
    });
  }

  /** 领用：把 prepared 交接事实确认为 accepted；可逐件领，关场门店不得领用。 */
  function pickUp({ booking, at, shop, assets: assetIds }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    assertShopOpen(shop, at);
    const confirmed = [];
    for (const id of assetIds) {
      const handoff = openHandoff(booking, id);
      if (handoff.state !== 'prepared') {
        throw new AppError('handoff_state_conflict', `器材 ${id} 当前为 ${handoff.state}，不能领用`, {
          handoff: handoff.id,
        });
      }
      if (handoff.shop !== shop) {
        throw new AppError('wrong_shop', `器材 ${id} 备在 ${handoff.shop}，不能由 ${shop} 发放`);
      }
      handoff.state = 'accepted';
      handoff.fact_at = at;
      confirmed.push({ id: handoff.id, asset: id, state: 'accepted' });
    }
    return { accepted: confirmed };
  }

  /** 归还：由实际接收实物的门店核验并登记；可记录该件跨店扣留的押金。 */
  function registerReturn({ booking, at, shop, assets: assetIds, withheld = {} }) {
    requireIsoAt(at);
    requireBooking(booking);
    // 先把状态与押金上限全部校验通过，再统一落事实，避免扣留失败造成部分归还。
    const plans = [];
    for (const id of assetIds) {
      const handoff = openHandoff(booking, id);
      if (handoff.state !== 'accepted') {
        throw new AppError('handoff_state_conflict', `器材 ${id} 当前为 ${handoff.state}，只有已领用件可归还`, {
          handoff: handoff.id,
        });
      }
      let cents = null;
      if (Object.prototype.hasOwnProperty.call(withheld, id)) {
        cents = withheld[id];
        const deposit = latestDeposit(booking, id);
        if (!deposit) throw new AppError('not_found', `器材 ${id} 没有逐件押金约定`);
        if (!Number.isInteger(cents) || cents < 0) {
          throw new AppError('bad_request', '扣留金额必须是非负整数分');
        }
        const totals = movementTotals(booking, id);
        if (totals.held - totals.released + cents > deposit.cents) {
          throw new AppError('deposit_cap_exceeded', `器材 ${id} 扣留将超过本次签借押金上限 ${deposit.cents}`);
        }
      }
      plans.push({ handoff, id, cents });
    }
    const received = [];
    for (const plan of plans) {
      plan.handoff.state = 'return_received';
      plan.handoff.fact_at = at;
      plan.handoff.received_shop = shop;
      received.push({ id: plan.handoff.id, asset: plan.id, state: 'return_received', received_shop: shop });
      if (plan.cents !== null) {
        holdDeposit(booking, plan.id, plan.cents, at, '跨店归还扣留');
      }
    }
    return { return_received: received };
  }

  function movementTotals(bookingId, assetId) {
    const movements = assetMovements(bookingId, assetId);
    return {
      held: movements.filter((m) => m.kind === 'held').reduce((sum, m) => sum + m.cents, 0),
      released: movements.filter((m) => m.kind === 'released').reduce((sum, m) => sum + m.cents, 0),
    };
  }

  function holdDeposit(bookingId, assetId, cents, at, reason) {
    const deposit = latestDeposit(bookingId, assetId);
    if (!deposit) throw new AppError('not_found', `器材 ${assetId} 没有逐件押金约定`);
    if (!Number.isInteger(cents) || cents < 0) throw new AppError('bad_request', '扣留金额必须是非负整数分');
    const totals = movementTotals(bookingId, assetId);
    if (totals.held - totals.released + cents > deposit.cents) {
      throw new AppError('deposit_cap_exceeded', `器材 ${assetId} 扣留将超过本次签借押金上限 ${deposit.cents}`);
    }
    const movement = {
      id: nextId(store, 'movement'),
      deposit: deposit.id,
      kind: 'held',
      cents,
      reason,
      at,
    };
    store.depositMovements.push(movement);
    return movement;
  }

  /** 已领件替换的现场确认：交回事实与替换件领用事实必须都已存在，逐件对应。 */
  function confirmExchange({ booking, at, pairs }) {
    requireIsoAt(at);
    requireBooking(booking);
    if (!Array.isArray(pairs) || pairs.length === 0) {
      throw new AppError('bad_request', 'pairs 必须是非空数组');
    }
    const links = [];
    for (const pair of pairs) {
      // 两类缺失分别报错：缺交回事实优先，避免把客户手上的原件误结为已回库。
      const returned = currentHandoff(store, booking, pair.return_asset);
      if (!returned || returned.state !== 'return_received') {
        throw new AppError('return_missing', `原件 ${pair.return_asset} 尚无交回核验事实，不能确认替换`);
      }
      const replacement = currentHandoff(store, booking, pair.take_asset);
      if (!replacement || replacement.state !== 'accepted') {
        throw new AppError('pickup_missing', `替换件 ${pair.take_asset} 尚未现场领用确认`);
      }
      const oldAsset = requireAsset(pair.return_asset);
      const newAsset = requireAsset(pair.take_asset);
      if (oldAsset.kind !== newAsset.kind) {
        throw new AppError('position_mismatch', `替换必须同位置：${oldAsset.kind} 不能换成 ${newAsset.kind}`);
      }
      links.push({
        return_handoff: returned.id,
        pickup_handoff: replacement.id,
        position: oldAsset.kind,
        at,
      });
    }
    return { exchanges: links };
  }

  /** 维护检修关闭：回库件经检验确认完成后才能再次承诺；可带归责结论。 */
  function closeInspection({ booking, at, asset, responsibility = null }) {
    requireIsoAt(at);
    const handoff = openHandoff(booking, asset);
    if (handoff.state !== 'return_received') {
      throw new AppError('handoff_state_conflict', `器材 ${asset} 当前为 ${handoff.state}，无回库待检事实`);
    }
    handoff.state = 'inspection_closed';
    handoff.fact_at = at;
    handoff.inspection_responsibility = responsibility;
    const damage = openDamageOn(store, asset);
    if (damage && responsibility) {
      store.damageResolutions.push({
        id: nextId(store, 'resolution'),
        damage: damage.id,
        asset,
        responsibility,
        at,
      });
    }
    return { id: handoff.id, asset, state: 'inspection_closed' };
  }

  /** 门店报故障：只停用这一件，不影响同型号其他件。 */
  function reportFault({ at, asset, reason }) {
    requireIsoAt(at);
    requireAsset(asset);
    const open = store.faults.find((f) => f.asset === asset && !f.cleared_at);
    if (open) return { id: open.id, asset, state: 'open' };
    const fault = { id: nextId(store, 'fault'), asset, reason, reported_at: at, cleared_at: null };
    store.faults.push(fault);
    return { id: fault.id, asset, state: 'open' };
  }

  function clearFault({ at, asset }) {
    requireIsoAt(at);
    const fault = store.faults.find((f) => f.asset === asset && !f.cleared_at);
    if (!fault) throw new AppError('not_found', `器材 ${asset} 没有未关闭的故障登记`);
    fault.cleared_at = at;
    return { id: fault.id, asset, state: 'cleared' };
  }

  /** 维护方登记序列号复查批次（仅阻止新套承诺，不撤回既有交接）。 */
  function addMaintenanceHold({ id, serial_from, serial_to, action = 'inspect', notified_at }) {
    requireIsoAt(notified_at, 'notified_at');
    if (store.maintenance.some((row) => row.id === id)) {
      throw new AppError('duplicate_id', `维护批次 ${id} 已存在`);
    }
    const row = { id, serial_from, serial_to, action, notified_at };
    store.maintenance.push(row);
    return row;
  }

  /** 柜台临时升级报价：登记剩余时段租金与逐件押金上限，等待租客答复。 */
  function makeOffer({ booking, at, entries, rent_cents, deposit_caps }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    const ids = entries.split(',').map((value) => value.trim());
    const assets = resolveAssets(ids);
    if (!assets.boot || !assets.binding || !assets.board) {
      throw new AppError('bad_kit', '报价必须覆盖鞋、固定器、板各一件');
    }
    assertPairing(assets, bookingRow.requested_class);
    if (!Number.isInteger(rent_cents) || rent_cents < 0) {
      throw new AppError('bad_request', 'rent_cents 必须是非负整数分');
    }
    const caps = {};
    let capTotal = 0;
    for (const id of ids) {
      const cents = deposit_caps?.[id];
      if (!Number.isInteger(cents) || cents < 0) {
        throw new AppError('bad_request', `报价缺少器材 ${id} 的逐件押金上限`);
      }
      caps[id] = cents;
      capTotal += cents;
    }
    // 报价自身合法性（配对、押金范围）先核对；实际占用在租客接受时再次确认，
    // 因为待复报价与租客确认是两个不同来源事实。
    if (capTotal > bookingRow.deposit_cents) {
      throw new AppError('deposit_cap_exceeds_booking', `押金上限合计 ${capTotal} 超过订单押金 ${bookingRow.deposit_cents}`);
    }
    assertNoBlockers(assets, bookingRow, at);
    const offer = {
      id: nextId(store, 'movement').replace('M', 'O'),
      booking,
      entries: ids.join(','),
      rent_cents,
      deposit_caps: caps,
      state: 'pending',
      at,
    };
    store.offers.push(offer);
    return offer;
  }

  /** 租客答复报价；接受时再次核对占用与押金上限，接受后该套才构成承诺。 */
  function decideOffer({ offer, at, decision }) {
    requireIsoAt(at);
    const offerRow = requireRecord(store.offers, offer, '报价');
    if (!['accepted', 'rejected'].includes(decision)) {
      throw new AppError('bad_request', 'decision 只能是 accepted 或 rejected');
    }
    if (offerRow.state === decision) return { id: offer, state: decision };
    if (offerRow.state !== 'pending') {
      throw new AppError('offer_state_conflict', `报价已答复为 ${offerRow.state}，不能更改`);
    }
    if (decision === 'accepted') {
      const bookingRow = requireBooking(offerRow.booking);
      const ids = offerEntries(offerRow);
      const assets = resolveAssets(ids);
      assertPairing(assets, bookingRow.requested_class);
      assertNoBlockers(assets, bookingRow, at);
      const capTotal = Object.values(offerRow.deposit_caps ?? {}).reduce((sum, cents) => sum + cents, 0);
      if (capTotal > bookingRow.deposit_cents) {
        throw new AppError('deposit_cap_exceeds_booking', '报价押金上限超过订单押金');
      }
      // 为尚无约定的新件建立本次签借的逐件押金上限。
      for (const asset of Object.values(assets)) {
        addDepositForNewAsset(bookingRow, asset, offerRow, at);
      }
      // 接受即承诺：物化为 prepared 交接，进入备板/待领与占用判定。
      for (const asset of Object.values(assets)) {
        const existing = currentHandoff(store, offerRow.booking, asset.id);
        if (existing) continue;
        store.handoffs.push({
          id: nextId(store, 'handoff'),
          booking: offerRow.booking,
          asset: asset.id,
          shop: asset.shop,
          state: 'prepared',
          fact_at: at,
          superseded_by: null,
          via_offer: offerRow.id,
        });
      }
    }
    offerRow.state = decision;
    offerRow.decided_at = at;
    return { id: offer, state: decision };
  }

  /** 关场后的订单去向：换场（remaining 全部在目标店可承诺）或终止剩余租借。 */
  function closureDecision({ booking, at, decision, target_shop = null }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    const bookedShop = bookingRow.shop;
    if (!isShopClosed(store.closures, bookedShop, at)) {
      throw new AppError('shop_open', `下单门店 ${bookedShop} 当前未关场，无需关场决策`);
    }
    const undelivered = store.handoffs
      .filter((h) => h.booking === booking && !h.superseded_by && h.state === 'prepared')
      .map((h) => requireAsset(h.asset));

    const row = {
      id: nextId(store, 'decision'),
      booking,
      at,
      decision,
      target_shop: null,
      remaining: undelivered.map((asset) => asset.id),
    };

    if (decision === 'relocate') {
      if (!target_shop) throw new AppError('bad_request', '换场必须给出 target_shop');
      assertShopOpen(target_shop, at);
      const blockers = {};
      for (const asset of undelivered) {
        const candidate = store.equipment.find(
          (item) => item.id === asset.id && item.shop === target_shop
        );
        if (!candidate) {
          blockers[asset.id] = [{ code: 'not_at_shop', detail: `该件不在 ${target_shop}` }];
          continue;
        }
        const reasons = assetBlockers(store, candidate, bookingRow, at);
        if (reasons.length) blockers[asset.id] = reasons;
      }
      if (Object.keys(blockers).length) {
        throw new AppError('relocate_blocked', '目标店无法承接全部余件', blockers);
      }
      for (const handoff of store.handoffs) {
        if (handoff.booking === booking && !handoff.superseded_by && handoff.state === 'prepared') {
          handoff.shop = target_shop;
        }
      }
      row.target_shop = target_shop;
    } else if (decision === 'terminate') {
      // 终止只取消尚未确认收到的余件承诺，已领用/已回库事实原样保留。
      for (const handoff of store.handoffs) {
        if (handoff.booking === booking && !handoff.superseded_by && handoff.state === 'prepared') {
          handoff.superseded_by = `terminated@${at}`;
        }
      }
    } else {
      throw new AppError('bad_request', 'decision 只能是 relocate 或 terminate');
    }
    store.bookingDecisions.push(row);
    return row;
  }

  /** 晚到的现场照片/检修结论：更正划痕责任；正常磨损解除该件押金冻结。 */
  function resolveDamage({ damage, at, responsibility }) {
    requireIsoAt(at);
    const damageRow = requireRecord(store.damage, damage, '损坏报告');
    if (!['renter', 'wear'].includes(responsibility)) {
      throw new AppError('bad_request', 'responsibility 只能是 renter 或 wear');
    }
    if (store.damageResolutions.some((r) => r.damage === damage)) {
      throw new AppError('already_resolved', `损坏报告 ${damage} 已有归责结论`);
    }
    const resolution = { id: nextId(store, 'resolution'), damage, asset: damageRow.asset, responsibility, at };
    store.damageResolutions.push(resolution);
    return resolution;
  }

  /** 释放单件押金；争议未结清或超过逐件上限时拒绝，不影响其他件。 */
  function releaseDeposit({ booking, at, asset, cents }) {
    requireIsoAt(at);
    const deposit = latestDeposit(booking, asset);
    if (!deposit) throw new AppError('not_found', `订单 ${booking} 中器材 ${asset} 没有押金约定`);
    const dispute = openDamageOn(store, asset);
    if (dispute) {
      throw new AppError('damage_dispute_open', `器材 ${asset} 的划痕争议 ${dispute.id} 未结清，押金不能释放`);
    }
    if (!Number.isInteger(cents) || cents <= 0) throw new AppError('bad_request', '释放金额必须是正整数分');
    const totals = movementTotals(booking, asset);
    if (totals.released + cents > deposit.cents - totals.held) {
      throw new AppError('deposit_cap_exceeded', `器材 ${asset} 可释放余额不足（上限 ${deposit.cents}，已扣留 ${totals.held}）`);
    }
    const movement = {
      id: nextId(store, 'movement'),
      deposit: deposit.id,
      kind: 'released',
      cents,
      reason: '押金释放',
      at,
    };
    store.depositMovements.push(movement);
    return movement;
  }

  // ---- 查询 ----------------------------------------------------------------

  function availability({ booking, at, shop = null }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    return {
      booking,
      at,
      requested_class: bookingRow.requested_class,
      kits: candidateKits(store, bookingRow, at, shop),
    };
  }

  /** 门店视图：尚欠交付、待退/待检、转送维护，以及不能继续承诺的理由。 */
  function shopView({ shop, at }) {
    requireIsoAt(at);
    const owedDelivery = [];
    const awaitingReturn = [];
    const inspection = [];
    // 同一件器材在同一订单可能有多条历史交接（如跨店归还），视图按件取最新生效事实。
    const latestByAsset = new Map();
    for (const handoff of sortedFeed(store.handoffs.filter((h) => !h.superseded_by), 'fact_at')) {
      latestByAsset.set(`${handoff.booking}:${handoff.asset}`, handoff);
    }
    for (const handoff of latestByAsset.values()) {
      const asset = requireAsset(handoff.asset);
      const bookingRow = requireBooking(handoff.booking);
      const entry = {
        booking: handoff.booking,
        customer: bookingRow.customer,
        asset: handoff.asset,
        kind: asset.kind,
        handoff: handoff.id,
        fact_at: handoff.fact_at,
      };
      if (handoff.state === 'prepared' && handoff.shop === shop) owedDelivery.push(entry);
      if (handoff.state === 'accepted') awaitingReturn.push({ ...entry, holder_shop: handoff.shop });
      if (handoff.state === 'return_received' && (handoff.received_shop ?? handoff.shop) === shop) {
        const reasons = [];
        const fault = store.faults.find((f) => f.asset === handoff.asset && !f.cleared_at);
        if (fault) reasons.push({ code: 'fault_open', detail: `故障 ${fault.id} 待处理` });
        const holds = activeMaintenanceHolds(store.maintenance, asset.serial, at);
        for (const hold of holds) reasons.push({ code: 'maintenance_hold', detail: `维护批次 ${hold.id} 复查中` });
        const dispute = openDamageOn(store, handoff.asset);
        if (dispute) reasons.push({ code: 'damage_dispute', detail: `损坏争议 ${dispute.id} 待归责` });
        inspection.push({ ...entry, reasons });
      }
    }

    const blockedAssets = [];
    for (const asset of store.equipment) {
      if (asset.shop !== shop) continue;
      const reasons = [];
      const fault = store.faults.find((f) => f.asset === asset.id && !f.cleared_at);
      if (fault) reasons.push({ code: 'fault', detail: `故障 ${fault.id}：${fault.reason}` });
      for (const hold of activeMaintenanceHolds(store.maintenance, asset.serial, at)) {
        reasons.push({ code: 'maintenance_hold', detail: `维护批次 ${hold.id} 覆盖序列号 ${hold.serial_from}–${hold.serial_to}` });
      }
      if (reasons.length) blockedAssets.push({ asset: asset.id, serial: asset.serial, reasons });
    }

    return {
      shop,
      at,
      closed: isShopClosed(store.closures, shop, at),
      owed_delivery: owedDelivery,
      awaiting_return: awaitingReturn,
      awaiting_inspection: inspection,
      blocked_assets: blockedAssets,
    };
  }

  /** 租客视图：同一订单下还欠什么、哪项费用等确认、下一步去哪取。 */
  function renterView({ booking, at }) {
    requireIsoAt(at);
    const bookingRow = requireBooking(booking);
    const items = [];
    // 同一订单同一件只展示最新生效交接（如 S01：先 accepted 后跨店 return_received）。
    const latestByAsset = new Map();
    for (const handoff of sortedFeed(store.handoffs.filter((h) => h.booking === booking && !h.superseded_by), 'fact_at')) {
      latestByAsset.set(handoff.asset, handoff);
    }
    for (const handoff of latestByAsset.values()) {
      const asset = requireAsset(handoff.asset);
      const deposit = latestDeposit(booking, handoff.asset);
      const totals = deposit ? movementTotals(booking, handoff.asset) : null;
      const dispute = openDamageOn(store, handoff.asset);
      items.push({
        asset: asset.id,
        kind: asset.kind,
        class: asset.class,
        state: handoff.state,
        shop: handoff.received_shop ?? handoff.shop,
        deposit: deposit && {
          id: deposit.id,
          cap_cents: deposit.cents,
          held_cents: totals.held,
          released_cents: totals.released,
          frozen_by_dispute: Boolean(dispute),
        },
        damage: dispute ? { id: dispute.id, reported_at: dispute.reported_at } : null,
      });
    }

    const feesAwaiting = [];
    for (const offer of store.offers.filter((o) => o.booking === booking)) {
      if (offer.state === 'pending') {
        feesAwaiting.push({
          kind: 'counter_offer',
          id: offer.id,
          rent_cents: offer.rent_cents,
          entries: offerEntries(offer),
          note: '临时升级报价等待租客确认价格与押金范围',
        });
      }
    }
    for (const item of items) {
      if (item.damage) {
        feesAwaiting.push({
          kind: 'damage_dispute',
          id: item.damage.id,
          asset: item.asset,
          note: '划痕责任待检修结论确认，相关押金暂停释放',
        });
      }
    }

    const nextPickup = store.handoffs
      .filter((h) => h.booking === booking && !h.superseded_by && h.state === 'prepared')
      .map((h) => ({ asset: h.asset, shop: h.shop }));

    const decision = [...store.bookingDecisions]
      .filter((d) => d.booking === booking)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null;

    return {
      booking,
      customer: bookingRow.customer,
      at,
      requested_class: bookingRow.requested_class,
      items,
      fees_awaiting_confirmation: feesAwaiting,
      next_pickup: nextPickup,
      closure_decision: decision && {
        decision: decision.decision,
        target_shop: decision.target_shop,
        at: decision.at,
      },
    };
  }

  return {
    lockKit,
    changePreparedKit,
    pickUp,
    registerReturn,
    confirmExchange,
    closeInspection,
    reportFault,
    clearFault,
    addMaintenanceHold,
    makeOffer,
    decideOffer,
    closureDecision,
    resolveDamage,
    releaseDeposit,
    availability,
    shopView,
    renterView,
  };
}

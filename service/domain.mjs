// 纯领域规则：不碰 HTTP、不写存储，全部为可单测的判定函数。
// 时间一律半开区间 [from, to)；金额为整数分。

export class AppError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

export function requireIsoAt(value, field = 'at') {
  if (typeof value !== 'string' || !ISO.test(value) || Number.isNaN(Date.parse(value))) {
    throw new AppError('bad_time', `${field} 必须是带时区的 ISO 时间`, { field });
  }
  return value;
}

/** 序列号按厂牌前缀比较：前缀相同且尾部都是数字时按数值区间，否则按字符串区间。 */
export function serialInRange(serial, serialFrom, serialTo) {
  if (serial === serialFrom || serial === serialTo) return true;
  const split = (value) => {
    const match = /^(.*?)(\d+)$/.exec(value);
    return match ? { prefix: match[1], numeric: Number(match[2]), raw: value } : { prefix: '', numeric: null, raw: value };
  };
  const target = split(serial);
  const from = split(serialFrom);
  const to = split(serialTo);
  if (from.prefix !== to.prefix || target.prefix !== from.prefix) {
    return serial >= serialFrom && serial <= serialTo;
  }
  if (target.numeric === null || from.numeric === null || to.numeric === null) {
    return serial >= serialFrom && serial <= serialTo;
  }
  return target.numeric >= from.numeric && target.numeric <= to.numeric;
}

/** 两个半开时段是否重叠。 */
export function windowsOverlap(fromA, toA, fromB, toB) {
  return Date.parse(fromA) < Date.parse(toB) && Date.parse(fromB) < Date.parse(toA);
}

/** 板级等级（L1、L2 …），数字越大等级越高。 */
export function boardLevel(boardClass) {
  const match = /^L(\d+)$/.exec(boardClass ?? '');
  if (!match) throw new AppError('bad_class', `无法识别的板级等级: ${boardClass}`);
  return Number(match[1]);
}

/** 三件器材的类别是否来自同一供货配对行。 */
export function findPairing(pairings, bootClass, bindingClass, boardClass) {
  return pairings.find(
    (row) => row.boot_class === bootClass
      && row.binding_class === bindingClass
      && row.board_class === boardClass
  ) ?? null;
}

/** 新套板级不得低于订单请求等级；同等级可直接配，更高等级须另有已接受报价。 */
export function gradeSatisfies(requestedClass, offeredClass) {
  return boardLevel(offeredClass) >= boardLevel(requestedClass);
}

export function isShopClosed(closures, shop, at) {
  const t = Date.parse(at);
  return closures.some((row) => row.shop === shop
    && row.event === 'no_rentals'
    && Date.parse(row.begin) <= t
    && t < Date.parse(row.end));
}

/**
 * 维护通知在 at 时点是否仍对该序列号生效。
 * release 批次按相同厂牌区间抵消之前的 inspect 通知（复查完成、恢复可承诺）。
 */
export function activeMaintenanceHolds(maintenanceRows, serial, at) {
  const t = Date.parse(at);
  const relevant = maintenanceRows
    .filter((row) => serialInRange(serial, row.serial_from, row.serial_to)
      && Date.parse(row.notified_at) <= t)
    .sort((a, b) => Date.parse(a.notified_at) - Date.parse(b.notified_at));
  const active = [];
  for (const row of relevant) {
    if (row.action === 'release') {
      active.length = 0;
    } else {
      active.push(row);
    }
  }
  return active;
}

function latestOpenHandoff(handoffs, bookingId, assetId) {
  const rows = handoffs
    .filter((h) => h.booking === bookingId && h.asset === assetId && !h.superseded_by)
    .sort((a, b) => Date.parse(b.fact_at) - Date.parse(a.fact_at));
  return rows[0] ?? null;
}

/**
 * 计算一件器材在 at 时点对某订单的可承诺状态。
 * reasons 为空即可用于组成新套；任一原因都只能阻止“新承诺”，不溯及既有交接。
 */
export function assetBlockers(store, asset, booking, at) {
  const reasons = [];
  const fault = store.faults.find((f) => f.asset === asset.id && !f.cleared_at);
  if (fault) reasons.push({ code: 'fault', detail: `门店已报故障（${fault.id}）` });

  const holds = activeMaintenanceHolds(store.maintenance, asset.serial, at);
  for (const hold of holds) {
    reasons.push({ code: 'maintenance_hold', detail: `维护批次 ${hold.id} 要求复查序列号 ${hold.serial_from}–${hold.serial_to}` });
  }

  // 注意：门店关场只阻止在该店的发放动作（见 app.pickUp），不构成器材级不可承诺理由，
  // 否则已备好待领的余件会被错误标记。

  for (const handoff of store.handoffs) {
    if (handoff.asset !== asset.id || handoff.superseded_by) continue;
    if (handoff.booking === booking.id) continue;
    const other = store.bookings.find((b) => b.id === handoff.booking);
    if (!other || !windowsOverlap(booking.use_from, booking.use_to, other.use_from, other.use_to)) continue;
    if (handoff.state === 'prepared' || handoff.state === 'accepted') {
      reasons.push({ code: 'committed', detail: `已被订单 ${handoff.booking} 占用（交接 ${handoff.id}）` });
    } else if (handoff.state === 'return_received') {
      reasons.push({ code: 'awaiting_inspection', detail: `已回库待检修（交接 ${handoff.id}），检修关闭前不能再承诺` });
    }
  }

  // 已接受报价在备板事实生成前同样构成占用；若已物化为交接事实则不重复列理由。
  const alreadyCommitted = reasons.some((reason) => reason.code === 'committed');
  if (!alreadyCommitted) {
    for (const offer of store.offers) {
      if (offer.state !== 'accepted' || offer.booking === booking.id) continue;
      if (!offerEntries(offer).includes(asset.id)) continue;
      const other = store.bookings.find((b) => b.id === offer.booking);
      if (other && windowsOverlap(booking.use_from, booking.use_to, other.use_from, other.use_to)) {
        reasons.push({ code: 'committed', detail: `已被订单 ${offer.booking} 的已接受报价 ${offer.id} 占用` });
      }
    }
  }
  return reasons;
}

export function offerEntries(offer) {
  return offer.entries.split(',').map((value) => value.trim()).filter(Boolean);
}

function sortByTime(rows, field) {
  return [...rows].sort((a, b) => Date.parse(a[field]) - Date.parse(b[field]));
}

/** 一件器材当前对某订单的交接事实（取最新未作废一条）。 */
export function currentHandoff(store, bookingId, assetId) {
  return latestOpenHandoff(store.handoffs, bookingId, assetId);
}

/** 枚举某订单在 at 时点可组成的整套候选；shop 给定时只看该店可取的件。 */
export function candidateKits(store, booking, at, shop = null) {
  const kits = [];
  const boots = store.equipment.filter((e) => e.kind === 'boot' && (!shop || e.shop === shop));
  const bindings = store.equipment.filter((e) => e.kind === 'binding' && (!shop || e.shop === shop));
  const boards = store.equipment.filter((e) => e.kind === 'board' && (!shop || e.shop === shop));
  for (const boot of boots) {
    for (const binding of bindings) {
      for (const board of boards) {
        const pairing = findPairing(store.pairings, boot.class, binding.class, board.class);
        if (!pairing) continue;
        if (!gradeSatisfies(booking.requested_class, board.class)) continue;
        const blockers = Object.fromEntries(
          [boot, binding, board]
            .map((asset) => [asset.id, assetBlockers(store, asset, booking, at)])
            .filter(([, list]) => list.length > 0)
        );
        kits.push({
          pairing_id: pairing.id,
          board_class: board.class,
          grade_upgrade: boardLevel(board.class) > boardLevel(booking.requested_class),
          pickup_shop: shop ?? undefined,
          assets: { boot: boot.id, binding: binding.id, board: board.id },
          available: Object.keys(blockers).length === 0,
          blockers,
        });
      }
    }
  }
  return kits;
}

/** 未结清的划痕争议：检修结论晚到前，只锁住对应件的押金。 */
export function openDamageOn(store, assetId) {
  return store.damage.find((d) => d.asset === assetId
    && d.record_kind === 'scratch_dispute'
    && !store.damageResolutions.some((r) => r.damage === d.id));
}

export function sortedFeed(rows, field) {
  return sortByTime(rows, field);
}

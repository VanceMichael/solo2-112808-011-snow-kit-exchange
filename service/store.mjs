// 事实存储：启动时从本地演练资料（samples/）载入既有事实，
// 运行期所有命令只追加事实，不改写来源记录；superseded_by 仅标记旧交接事实失效。
import { readFile } from 'node:fs/promises';
import { AppError } from './domain.mjs';

const FEED_NAMES = [
  'equipment',
  'pairing',
  'booking',
  'handoffs',
  'maintenance',
  'closures',
  'asset_deposits',
  'damage_reports',
  'counter_offers',
];

export async function loadSamples(sampleDir) {
  const tables = {};
  for (const name of FEED_NAMES) {
    const content = await readFile(new URL(`${name}.json`, sampleDir));
    tables[name] = JSON.parse(content);
  }
  return tables;
}

export function createStore(tables) {
  const store = {
    equipment: structuredClone(tables.equipment),
    pairings: structuredClone(tables.pairing),
    bookings: structuredClone(tables.booking),
    handoffs: structuredClone(tables.handoffs),
    maintenance: structuredClone(tables.maintenance),
    closures: structuredClone(tables.closures),
    deposits: structuredClone(tables.asset_deposits).map((row) => ({
      id: row.id,
      booking: row.booking,
      asset: row.asset,
      cents: row.cents,
      // 来源表没有约定时点，回退到订单起租时点参与排序。
      agreed_at: tables.booking.find((b) => b.id === row.booking)?.use_from ?? null,
    })),
    damage: structuredClone(tables.damage_reports),
    offers: structuredClone(tables.counter_offers),
    // 运行期追加的事实
    faults: [],
    damageResolutions: [],
    depositMovements: [],
    bookingDecisions: [],
    nextSeq: 1,
  };

  // 已接受报价属于承诺事实：物化为 prepared 交接，使备板/待领视图与占用判定一致。
  // 待复报价不物化，接受答复时才承诺。
  for (const offer of store.offers.filter((row) => row.state === 'accepted')) {
    for (const assetId of offer.entries.split(',').map((value) => value.trim())) {
      const exists = store.handoffs.some(
        (h) => h.booking === offer.booking && h.asset === assetId && !h.superseded_by
      );
      if (exists) continue;
      const asset = store.equipment.find((item) => item.id === assetId);
      store.handoffs.push({
        id: `H-${offer.id}-${assetId}`,
        booking: offer.booking,
        asset: assetId,
        shop: asset?.shop ?? null,
        state: 'prepared',
        fact_at: offer.at,
        superseded_by: null,
        via_offer: offer.id,
      });
    }
  }
  return store;
}

const PREFIXES = {
  handoff: 'H',
  fault: 'G',
  resolution: 'D',
  movement: 'M',
  decision: 'B',
};

export function nextId(store, kind) {
  const prefix = PREFIXES[kind] ?? 'X';
  const id = `${prefix}${100 + store.nextSeq}`;
  store.nextSeq += 1;
  return id;
}

export function requireRecord(rows, id, label) {
  const row = rows.find((item) => item.id === id);
  if (!row) throw new AppError('not_found', `${label} ${id} 不存在`, { id });
  return row;
}

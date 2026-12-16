const tolerance = 1e-9;

function reject(message) {
  throw Object.assign(new Error(message), { statusCode: 422 });
}

function groupKey(carton) {
  return JSON.stringify([
    carton.brand,
    carton.segment,
    carton.shipping,
    carton.gsp,
  ]);
}

export function generateMoves(cartons) {
  const groups = new Map();
  for (const carton of cartons) {
    const key = groupKey(carton);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(carton);
  }

  const moves = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.fill - a.fill || a.hu.localeCompare(b.hu));
    const remaining = new Map();
    const donors = new Set();
    const packed = new Set();
    for (const carton of group) {
      for (const line of carton.lines)
        remaining.set(line.contentId, line.quantity);
    }

    for (const destination of group) {
      if (destination.fill >= 100 || donors.has(destination.hu)) continue;
      let fill = destination.fill;
      const proposal = [];
      const skus = new Set(destination.lines.map((line) => line.sku));
      const candidates = [];
      for (const source of [...group].reverse()) {
        if (
          source === destination ||
          packed.has(source.hu) ||
          source.fill >= 85
        )
          continue;
        for (const line of source.lines) candidates.push({ source, line });
      }
      candidates.sort(
        (a, b) => Number(skus.has(b.line.sku)) - Number(skus.has(a.line.sku)),
      );
      for (const { source, line } of candidates) {
        const available = remaining.get(line.contentId);
        const ideal = ((100 - fill) * line.full) / 100;
        const capacity = Math.floor(
          ((120 - fill + tolerance) * line.full) / 100,
        );
        const quantity = Math.min(available, Math.round(ideal), capacity);
        if (quantity <= 0) continue;
        proposal.push({
          sourceHU: source.hu,
          destinationHU: destination.hu,
          sourceDesk: source.desk,
          destinationDesk: destination.desk,
          contentId: line.contentId,
          sku: line.sku,
          po: line.po,
          available: line.quantity,
          quantity,
        });
        fill += (quantity * 100) / line.full;
        if (fill >= 100 - tolerance) break;
      }
      if (!proposal.length || fill < 85 - tolerance) continue;
      packed.add(destination.hu);
      for (const move of proposal) {
        remaining.set(
          move.contentId,
          remaining.get(move.contentId) - move.quantity,
        );
        donors.add(move.sourceHU);
        moves.push(move);
      }
    }
  }
  return moves;
}

export function previewMoves(cartons, moves) {
  if (!Array.isArray(moves) || !moves.length)
    reject("Select at least one move.");
  const byHU = new Map(cartons.map((carton) => [carton.hu, carton]));
  const destinations = new Set(moves.map((move) => move?.destinationHU));
  const baseline = {};
  const rows = [];
  const transfers = [];
  for (const [index, move] of moves.entries()) {
    const source = byHU.get(move?.sourceHU);
    const dest = byHU.get(move?.destinationHU);
    const fail = (message) => reject(`Row ${index + 1}: ${message}`);
    if (!source || !dest || destinations.has(source.hu))
      fail("Choose separate active source and destination cartons.");
    if (groupKey(source) !== groupKey(dest))
      fail("Brand, segment, shipping and GSP must match.");
    for (const carton of [source, dest]) {
      baseline[carton.hu] ??= {
        quantity: carton.quantity,
        group: groupKey(carton),
        versions: carton.lines.map(({ contentId, version }) => ({
          contentId,
          version,
        })),
      };
    }
    const line = source.lines.find((item) => item.contentId === move.contentId);
    const quantity = move.quantity;
    if (
      !line ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > line.quantity
    )
      fail(
        "The move exceeds the pieces available on this source line or has an invalid quantity.",
      );
    line.quantity -= quantity;
    source.quantity -= quantity;
    dest.quantity += quantity;
    dest.fill += (quantity * 100) / line.full;
    if (dest.fill > 120 + tolerance) fail("Destination exceeds 120% fill.");
    rows.push({
      sourceHU: source.hu,
      destinationHU: dest.hu,
      po: line.po,
      sku: line.sku,
      quantity,
      sourceAfter: source.quantity,
      destinationAfter: dest.quantity,
      fillAfter: Number(dest.fill.toFixed(2)),
    });
    transfers.push({
      sourceHU: source.hu,
      destinationHU: dest.hu,
      expectedSourceQty: source.quantity + quantity,
      expectedDestinationQty: dest.quantity - quantity,
      lines: [{ contentId: line.contentId, quantity }],
    });
  }
  for (const hu of destinations) {
    if (byHU.get(hu).fill < 85 - tolerance)
      reject(`Destination ${hu} finishes below 85%. Review its moves.`);
  }
  return { rows, transfers, baseline };
}

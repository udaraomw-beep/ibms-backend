import express from "express";
import { connectDB } from "../config/db.js";
import { previewMixing } from "../services/mixing.service.js";
import {
  makePlanPreview,
  savePlan,
  openPlan,
} from "../services/savedMixingPlan.service.js";

import { confirmPacked } from "../services/confirmPacked.service.js";

const router = express.Router();

const MIN_FILL = 85;
const MAX_FILL = 120;
const TARGET_FILL = 100;
const EPSILON = 0.0000000001;

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "Mixing plan trials are enabled only for IBMS_TEST_DB.",
    });
  }

  next();
});

function sendError(res, error) {
  const status = error.statusCode || 500;

  if (status >= 500) {
    console.error("Mixing plan error:", error.message);
  }

  return res.status(status).json({
    status: "error",
    message:
      status >= 500 ? "Unable to prepare the mixing plan." : error.message,
  });
}

function inputError(message) {
  const error = new Error(message);
  error.statusCode = 422;
  return error;
}

async function loadCandidates() {
  const pool = await connectDB();

  const result = await pool.request().query(`
    SELECT
      v.handling_unit_id AS hu,
      v.brand,
      v.stock_segment,
      v.shipping_method,
      v.gsp,
      v.current_quantity,
      v.desk_location_name AS desk,
      CAST(c.id AS VARCHAR(20)) AS content_id,
      c.production_order,
      c.sku,
      c.quantity,
      c.standard_full_quantity
    FROM dbo.v_operational_stock AS v
    INNER JOIN dbo.hu_contents AS c
      ON c.hu_stock_id = v.id
    WHERE v.status = 'ACTIVE'
      AND v.contents_status = 'READY'
      AND v.current_quantity > 0
      AND v.current_quantity = v.contents_quantity
      AND v.shipping_method IN ('AIR', 'SEA')
      AND v.po_count = 1
      AND c.quantity > 0
    ORDER BY v.handling_unit_id, c.id;
  `);

  const cartons = new Map();

  for (const row of result.recordset) {
    if (!cartons.has(row.hu)) {
      cartons.set(row.hu, {
        hu: row.hu,
        desk: row.desk,
        brand: row.brand,
        segment: row.stock_segment,
        shipping: row.shipping_method,
        gsp: row.gsp,
        po: row.production_order,
        quantity: Number(row.current_quantity),
        fill: 0,
        lines: [],
        usable: true,
      });
    }

    const carton = cartons.get(row.hu);
    const quantity = Number(row.quantity);
    const full = Number(row.standard_full_quantity);

    if (
      !row.sku?.trim() ||
      !row.production_order?.trim() ||
      row.production_order !== carton.po ||
      !Number.isSafeInteger(quantity) ||
      quantity <= 0 ||
      !Number.isSafeInteger(full) ||
      full <= 0
    ) {
      carton.usable = false;
      continue;
    }

    carton.fill += (quantity / full) * 100;
    carton.lines.push({
      contentId: row.content_id,
      sku: row.sku,
      quantity,
      full,
    });
  }

  return [...cartons.values()].filter((carton) => {
    const fields = [
      carton.brand,
      carton.segment,
      carton.shipping,
      carton.gsp,
      carton.po,
    ];

    return (
      carton.usable &&
      fields.every((field) => String(field ?? "").trim() !== "") &&
      carton.lines.reduce((sum, line) => sum + line.quantity, 0) ===
        carton.quantity
    );
  });
}

// Each suggested move takes one SKU line from one physical source.
// Choose a whole-piece move closest to 100%. On equal fill, prefer
// the move that empties the source.
function bestMove(source, destination) {
  let best = null;

  for (const line of source.lines) {
    const ideal = ((TARGET_FILL - destination.fill) * line.full) / 100;

    const quantities = new Set(
      [Math.floor(ideal), Math.ceil(ideal)].map((quantity) =>
        Math.min(line.quantity, Math.max(1, quantity)),
      ),
    );

    for (const quantity of quantities) {
      const after = destination.fill + (quantity / line.full) * 100;
      const distance = Math.abs(TARGET_FILL - after);
      const empties = quantity === source.quantity;

      if (after < MIN_FILL - EPSILON || after > MAX_FILL + EPSILON) continue;

      // Avoid moving pieces into an already usable destination if
      // that would take it farther away from the target.
      if (distance >= TARGET_FILL - destination.fill - EPSILON) continue;

      if (
        !best ||
        distance < best.distance - EPSILON ||
        (Math.abs(distance - best.distance) <= EPSILON &&
          empties &&
          !best.empties)
      ) {
        best = { line, quantity, distance, empties };
      }
    }
  }

  return best;
}

function generateMoves(cartons) {
  const groups = new Map();

  for (const carton of cartons) {
    const key = JSON.stringify([
      carton.brand,
      carton.segment,
      carton.shipping,
      carton.gsp,
      carton.po,
    ]);

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(carton);
  }

  const moves = [];

  for (const group of groups.values()) {
    // Fill the fullest incomplete destination first.
    group.sort((a, b) => b.fill - a.fill || a.hu.localeCompare(b.hu));
    const used = new Set();

    for (const destination of group) {
      if (used.has(destination.hu) || destination.fill >= TARGET_FILL) continue;

      let selected = null;

      for (const source of group) {
        if (
          source.hu === destination.hu ||
          used.has(source.hu) ||
          source.fill >= MIN_FILL
        ) {
          continue;
        }

        const candidate = bestMove(source, destination);
        if (!candidate) continue;

        if (
          !selected ||
          candidate.distance < selected.distance - EPSILON ||
          (Math.abs(candidate.distance - selected.distance) <= EPSILON &&
            candidate.empties &&
            !selected.empties)
        ) {
          selected = { ...candidate, source };
        }
      }

      if (!selected) continue;

      used.add(selected.source.hu);
      used.add(destination.hu);

      moves.push({
        sourceHU: selected.source.hu,
        destinationHU: destination.hu,
        sourceDesk: selected.source.desk,
        destinationDesk: destination.desk,
        contentId: selected.line.contentId,
        sku: selected.line.sku,
        po: selected.source.po,
        available: selected.line.quantity,
        quantity: selected.quantity,
      });
    }
  }

  return moves;
}

router.get("/generate", async (req, res) => {
  try {
    const cartons = await loadCandidates();

    res.json({
      status: "success",
      data: generateMoves(cartons),
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/preview", async (req, res) => {
  try {
    const moves = req.body?.moves;

    if (!Array.isArray(moves) || moves.length === 0) {
      throw inputError("Select at least one move to preview.");
    }

    const used = new Set();
    const rows = [];
    const transfers = [];

    for (const [index, move] of moves.entries()) {
      if (
        !move ||
        typeof move.sourceHU !== "string" ||
        typeof move.destinationHU !== "string" ||
        !/^\d{20}$/.test(move.sourceHU) ||
        !/^\d{20}$/.test(move.destinationHU) ||
        move.sourceHU === move.destinationHU ||
        used.has(move.sourceHU) ||
        used.has(move.destinationHU)
      ) {
        throw inputError(`Row ${index + 1}: each HU must appear only once.`);
      }

      used.add(move.sourceHU);
      used.add(move.destinationHU);

      // Re-read actual stock and use the same validation as manual mixing.
      const preview = await previewMixing({
        sourceHU: move.sourceHU,
        destinationHU: move.destinationHU,
        lines: [{ contentId: move.contentId, quantity: move.quantity }],
      });

      if (!preview.valid) {
        throw inputError(`Row ${index + 1}: ${preview.errors.join(" ")}`);
      }

      // The manual workflow permits partial completion. This printed
      // plan is for destinations that reach the completion range.
      if (
        preview.warnings.some((warning) => warning.includes("below the 85%")) ||
        preview.destination.fillAfter < MIN_FILL
      ) {
        throw inputError(
          `Row ${index + 1}: the destination would be below 85%. ` +
            "Increase the quantity or exclude this row.",
        );
      }

      const line = preview.movements[0];

      // Preserve the reviewed quantities and content versions for the
      // future Confirm packed step.
      transfers.push(preview.transferPayload);

      rows.push({
        sourceHU: preview.source.hu,
        destinationHU: preview.destination.hu,
        po: line.productionOrder,
        sku: line.sku,
        quantity: line.transferredQuantity,
        sourceAfter: preview.source.quantityAfter,
        destinationAfter: preview.destination.quantityAfter,
        fillAfter: preview.destination.fillAfter,
      });
    }

    res.json(makePlanPreview(rows, transfers));
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/save", async (req, res) => {
  try {
    const plan = await savePlan(req.body?.previewTicket);
    res.json(plan);
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/saved/:planId", async (req, res) => {
  try {
    const plan = await openPlan(req.params.planId);
    res.json(plan);
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/saved/:planId/confirm-packed", async (req, res) => {
  try {
    const result = await confirmPacked(req.params.planId);
    res.json({ status: "success", ...result });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;

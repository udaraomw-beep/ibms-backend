import express from "express";
import { connectDB, sql } from "../config/db.js";
import { generateMoves, previewMoves } from "../services/planAllocation.js";
import {
  makePlanPreview,
  savePlan,
  openPlan,
} from "../services/savedMixingPlan.service.js";
import { confirmPacked } from "../services/confirmPacked.service.js";

const router = express.Router();

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

async function loadCandidates() {
  const pool = await connectDB();

  const result = await pool.request().query(`
    IF DB_NAME() <> N'IBMS_TEST_DB'
      THROW 51000, 'Test database required.', 1;

    SELECT
      v.handling_unit_id AS hu,
      v.brand,
      v.stock_segment,
      v.shipping_method,
      v.gsp,
      v.current_quantity,
      v.desk_location_name AS desk,
      CAST(c.id AS VARCHAR(20)) AS content_id,
      CAST(
        '0x' + CONVERT(varchar(16), CONVERT(binary(8), c.content_version), 2)
        AS varchar(18)
      ) AS version,
      c.production_order,
      c.sku,
      c.quantity,
      c.standard_full_quantity
    FROM dbo.v_operational_stock AS v
    INNER JOIN dbo.hu_contents AS c ON c.hu_stock_id = v.id
    WHERE v.status = 'ACTIVE'
      AND v.contents_status = 'READY'
      AND v.current_quantity > 0
      AND v.current_quantity = v.contents_quantity
      AND v.shipping_method IN ('AIR', 'SEA')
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
      po: row.production_order,
      version: row.version,
      quantity,
      full,
    });
  }

  return [...cartons.values()].filter((carton) => {
    const fields = [carton.brand, carton.segment, carton.shipping, carton.gsp];

    return (
      carton.usable &&
      fields.every((field) => String(field ?? "").trim() !== "") &&
      carton.lines.reduce((sum, line) => sum + line.quantity, 0) ===
        carton.quantity
    );
  });
}

router.get("/generate", async (req, res) => {
  try {
    const cartons = await loadCandidates();
    res.json({ status: "success", data: generateMoves(cartons) });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/preview", async (req, res) => {
  try {
    const { rows, transfers, baseline } = previewMoves(
      await loadCandidates(),
      req.body?.moves,
    );

    res.json(makePlanPreview(rows, transfers, baseline));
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

router.get("/saved", async (req, res) => {
  try {
    const pool = await connectDB();

    const result = await pool.request().query(`
      IF DB_NAME() <> N'IBMS_TEST_DB'
        THROW 51000, 'Test database required.', 1;

      SELECT
        p.plan_id AS planId,
        p.saved_at AS savedAt,
        counts.moves,
        counts.pieces
      FROM dbo.mixing_plans AS p
      CROSS APPLY (
        SELECT COUNT(*) AS moves, SUM(quantity) AS pieces
        FROM OPENJSON(p.snapshot_json, '$.data')
        WITH (quantity int '$.quantity')
      ) AS counts
      WHERE p.plan_status = 'SAVED'
        AND p.completed_at IS NULL
      ORDER BY p.saved_at DESC, p.plan_id;
    `);

    res.json({ status: "success", data: result.recordset });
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

router.delete("/saved/:planId", async (req, res) => {
  const { planId } = req.params;

  if (!uuidPattern.test(planId)) {
    return res.status(400).json({
      status: "error",
      message: "Invalid plan ID. Refresh the saved plans list.",
    });
  }

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("planId", sql.UniqueIdentifier, planId).query(`
        IF DB_NAME() <> N'IBMS_TEST_DB'
          THROW 51000, 'Test database required.', 1;

        DELETE FROM dbo.mixing_plans
        OUTPUT deleted.plan_id AS planId
        WHERE plan_id = @planId
          AND plan_status = 'SAVED'
          AND completed_at IS NULL;
      `);

    if (!result.recordset?.length) {
      return res.status(409).json({
        status: "error",
        message:
          "This plan is no longer awaiting packing. Click Refresh list to see the current plans.",
      });
    }

    return res.json({
      status: "success",
      planId: result.recordset[0].planId,
    });
  } catch (error) {
    console.error("Delete saved mixing plan failed:", error.message);

    return res.status(500).json({
      status: "error",
      message:
        "Could not verify the deletion. Refresh the saved plans list before retrying.",
    });
  }
});

export default router;

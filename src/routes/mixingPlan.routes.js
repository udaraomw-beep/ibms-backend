import express from "express";

import { connectDB } from "../config/db.js";
import { generateMoves, previewMoves } from "../services/planAllocation.js";
import {
  makePlanPreview,
  savePlan,
  openPlan,
} from "../services/savedMixingPlan.service.js";
import { confirmPacked } from "../services/confirmPacked.service.js";

const router = express.Router();

// Older test databases can run saved plans by name.
// Fresh databases created by Setup_IBMS_Vavuniya.sql have the installation marker.
const checkPlanDatabaseSql = `
  IF DB_NAME() NOT IN (N'IBMS_TEST_DB', N'IBMS_TEST_DB_2')
     AND NOT EXISTS (
       SELECT 1
       FROM sys.extended_properties
       WHERE class = 0
         AND name = N'IBMS.Installation'
         AND CONVERT(nvarchar(32), value) = N'IBMS'
     )
  BEGIN
    THROW 51000, 'An installed IBMS database is required.', 1;
  END;
`;

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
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
    ${checkPlanDatabaseSql}

    SELECT
      v.handling_unit_id AS hu,
      v.brand,
      v.stock_segment,
      v.shipping_method,
      v.gsp,
      v.current_quantity,
      v.desk_location_name AS desk,
      CAST(c.id AS varchar(20)) AS content_id,
      CAST(
        '0x' + CONVERT(varchar(16), CONVERT(binary(8), c.content_version), 2)
        AS varchar(18)
      ) AS version,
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

// GET /api/mixing-plans/generate
router.get("/generate", async (req, res) => {
  try {
    const cartons = await loadCandidates();

    return res.json({
      status: "success",
      data: generateMoves(cartons),
    });
  } catch (error) {
    return sendError(res, error);
  }
});

// POST /api/mixing-plans/preview
router.post("/preview", async (req, res) => {
  try {
    const cartons = await loadCandidates();
    const { rows, transfers, baseline } = previewMoves(
      cartons,
      req.body?.moves,
    );

    return res.json(makePlanPreview(rows, transfers, baseline));
  } catch (error) {
    return sendError(res, error);
  }
});

// POST /api/mixing-plans/save
router.post("/save", async (req, res) => {
  try {
    const plan = await savePlan(req.body?.previewTicket);
    return res.json(plan);
  } catch (error) {
    return sendError(res, error);
  }
});

// GET /api/mixing-plans/saved
router.get("/saved", async (req, res) => {
  try {
    const pool = await connectDB();

    const result = await pool.request().query(`
      ${checkPlanDatabaseSql}

      SELECT
        p.plan_id AS planId,
        p.saved_at AS savedAt,
        counts.moves,
        counts.pieces
      FROM dbo.mixing_plans AS p
      CROSS APPLY (
        SELECT
          COUNT(*) AS moves,
          SUM(quantity) AS pieces
        FROM OPENJSON(p.snapshot_json, '$.data')
        WITH (quantity int '$.quantity')
      ) AS counts
      WHERE p.plan_status = 'SAVED'
      ORDER BY p.saved_at DESC, p.plan_id;
    `);

    return res.json({
      status: "success",
      data: result.recordset,
    });
  } catch (error) {
    return sendError(res, error);
  }
});

// GET /api/mixing-plans/saved/:planId
router.get("/saved/:planId", async (req, res) => {
  try {
    const plan = await openPlan(req.params.planId);
    return res.json(plan);
  } catch (error) {
    return sendError(res, error);
  }
});

// POST /api/mixing-plans/saved/:planId/confirm-packed
router.post("/saved/:planId/confirm-packed", async (req, res) => {
  try {
    const result = await confirmPacked(req.params.planId, req.user?.id);

    return res.json({
      status: "success",
      ...result,
    });
  } catch (error) {
    return sendError(res, error);
  }
});

export default router;

import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();
const huPattern = /^\d{20}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validHU(value) {
  return typeof value === "string" && huPattern.test(value);
}

function validId(value) {
  return typeof value === "string" && uuidPattern.test(value);
}

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "HU-Out requires IBMS_TEST_DB.",
    });
  }

  next();
});

function sendError(res, error) {
  const code = Number(error.number ?? error.originalError?.info?.number);

  if (code === 54401) {
    return res.status(409).json({
      status: "error",
      code,
      message:
        "Carton contents do not match the queued pieces. Refresh the queue and review the carton.",
    });
  }

  const known =
    (code >= 54000 && code <= 54011) ||
    (code >= 54100 && code <= 54108) ||
    (code >= 54200 && code <= 54204) ||
    (code >= 54300 && code <= 54303);

  if (!known) {
    console.error("HU-Out failed:", error);
    return res.status(500).json({
      status: "error",
      message: "HU-Out could not verify the operation. Refresh the queue.",
    });
  }

  let status = 409;
  if ([54000, 54100, 54200, 54300].includes(code)) status = 403;
  if ([54003, 54102, 54201, 54301].includes(code)) status = 400;
  if ([54004, 54007].includes(code)) status = 404;
  if ([54002, 54103].includes(code)) status = 503;

  return res.status(status).json({
    status: "error",
    code,
    message: error.message,
  });
}

function firstRow(result) {
  const row = result.recordset?.[0];
  if (!row) throw new Error("HU-Out procedure returned no result.");
  return row;
}

router.get("/queue", async (req, res) => {
  try {
    const pool = await connectDB();
    const result = await pool.request().query(`
      IF DB_NAME() <> N'IBMS_TEST_DB'
        THROW 54000, 'HU-Out requires IBMS_TEST_DB.', 1;

      SELECT
        b.batch_id,
        i.queue_entry_id,
        i.handling_unit_id,
        i.pieces,
        i.fill_percentage,
        i.desk_location_name,
        i.scanned_at
      FROM dbo.hu_out_batches AS b
      JOIN dbo.hu_out_items AS i ON i.batch_id = b.batch_id
      WHERE b.batch_status = 'OPEN'
      ORDER BY i.scanned_at DESC, i.hu_stock_id DESC;
    `);

    res.json({ status: "success", data: result.recordset });
  } catch (error) {
    sendError(res, error);
  }
});

// One call checks all stickers collected so far for the current box.
router.post("/resolve", async (req, res) => {
  const { labels, chosenHU = null } = req.body ?? {};

  if (
    !Array.isArray(labels) ||
    labels.length === 0 ||
    !labels.every(validHU) ||
    (chosenHU !== null && !validHU(chosenHU))
  ) {
    return res.status(400).json({
      status: "error",
      message: "Scan a complete 20-digit HU label.",
    });
  }

  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input(
        "labels",
        sql.NVarChar(sql.MAX),
        JSON.stringify([...new Set(labels)]),
      )
      .input("chosen_hu", sql.VarChar(30), chosenHU)
      .execute("dbo.usp_hu_out_resolve_labels");

    const row = firstRow(result);

    if (row.scan_result === "WAITING") {
      const options = JSON.parse(row.complete_options || "[]");
      return res.json({
        status: "success",
        data: {
          scan_result: "WAITING",
          message: row.message,
          completeOptions: options.map((option) => option.hu),
        },
      });
    }

    res.json({ status: "success", data: row });
  } catch (error) {
    sendError(res, error);
  }
});

// Preserve the previous endpoint for existing clients using migration 014.
router.post("/scan", async (req, res) => {
  const hu = typeof req.body?.hu === "string" ? req.body.hu.trim() : "";
  const labels = req.body?.labels;

  if (!validHU(hu)) {
    return res.status(400).json({
      status: "error",
      code: 54003,
      message: "Scan the complete 20-digit HU number.",
    });
  }

  if (
    labels !== undefined &&
    (!Array.isArray(labels) || labels[0] !== hu || !labels.every(validHU))
  ) {
    return res.status(400).json({
      status: "error",
      code: 54201,
      message: "Scan the destination HU first when using this endpoint.",
    });
  }

  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input("hu", sql.VarChar(30), hu)
      .input(
        "labels",
        sql.NVarChar(sql.MAX),
        labels === undefined ? null : JSON.stringify([...new Set(labels)]),
      )
      .execute("dbo.usp_hu_out_scan_carton");

    res.json({ status: "success", data: firstRow(result) });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/return", async (req, res) => {
  const { hu, batchId, queueEntryId } = req.body ?? {};

  if (!validHU(hu) || !validId(batchId) || !validId(queueEntryId)) {
    return res.status(400).json({
      status: "error",
      message: "Refresh the queue and select the carton to return.",
    });
  }

  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input("hu", sql.VarChar(30), hu)
      .input("batch_id", sql.UniqueIdentifier, batchId)
      .input("queue_entry_id", sql.UniqueIdentifier, queueEntryId)
      .execute("dbo.usp_return_queued_hu");

    res.json({ status: "success", data: firstRow(result) });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/send", async (req, res) => {
  const { batchId, expectedCount } = req.body ?? {};

  if (
    !validId(batchId) ||
    !Number.isInteger(expectedCount) ||
    expectedCount < 1 ||
    expectedCount > 2147483647
  ) {
    return res.status(400).json({
      status: "error",
      message: "Refresh and review the batch before sending.",
    });
  }

  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input("action", sql.VarChar(10), "SEND")
      .input("batch_id", sql.UniqueIdentifier, batchId)
      .input("expected_count", sql.Int, expectedCount)
      .execute("dbo.usp_hu_out");

    res.json({ status: "success", data: firstRow(result) });
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/sent-carton-contents", async (req, res) => {
  const batchId = String(req.query.batchId ?? "").trim();
  const hu = String(req.query.hu ?? "").trim();

  const validBatch =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!validBatch.test(batchId) || !/^\d{20}$/.test(hu)) {
    return res.status(400).json({
      status: "error",
      message: "Select a sent carton from Stock Sent History.",
    });
  }

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("batch_id", sql.UniqueIdentifier, batchId)
      .input("hu", sql.VarChar(30), hu).query(`
        SET NOCOUNT ON;

        IF DB_NAME() <> N'IBMS_TEST_DB'
          THROW 54000, 'HU-Out requires IBMS_TEST_DB.', 1;

        SELECT
          item.handling_unit_id AS carton_hu,
          item.batch_id,
          item.pieces AS carton_pieces,
          saved.origin_hu,
          saved.production_order,
          saved.sku,
          saved.pieces AS line_pieces
        FROM dbo.hu_out_items AS item
        JOIN dbo.hu_out_batches AS batch
          ON batch.batch_id = item.batch_id
        LEFT JOIN dbo.hu_out_sent_contents AS saved
          ON saved.batch_id = item.batch_id
         AND saved.carton_stock_id = item.hu_stock_id
        WHERE item.batch_id = @batch_id
          AND item.handling_unit_id = @hu
          AND batch.batch_status = 'SENT'
        ORDER BY
          CASE WHEN saved.origin_hu = item.handling_unit_id THEN 0 ELSE 1 END,
          saved.origin_hu;
      `);

    const rows = result.recordset;
    if (!rows.length) {
      return res.status(404).json({
        status: "error",
        message: "This carton was not found in the selected sent batch.",
      });
    }

    const first = rows[0];

    return res.json({
      status: "success",
      data: {
        cartonHU: first.carton_hu,
        batchId: first.batch_id,
        pieces: first.carton_pieces,
        lines: rows
          .filter((row) => row.origin_hu !== null)
          .map((row) => ({
            originHU: row.origin_hu,
            po: row.production_order,
            sku: row.sku,
            pieces: row.line_pieces,
          })),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/daily-report", async (req, res) => {
  const day = String(req.query.date ?? "").trim();

  if (!/^20\d{2}-\d{2}-\d{2}$/.test(day)) {
    return res.status(400).json({
      status: "error",
      message: "Select a valid report date.",
    });
  }

  const parsed = new Date(`${day}T00:00:00Z`);

  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== day
  ) {
    return res.status(400).json({
      status: "error",
      message: "Select a valid calendar date.",
    });
  }

  try {
    const pool = await connectDB();

    const result = await pool.request().input("day", sql.VarChar(10), day)
      .query(`
        SET NOCOUNT ON;

        IF DB_NAME() <> N'IBMS_TEST_DB'
          THROW 54000, 'HU-Out requires IBMS_TEST_DB.', 1;

        -- sent_at is stored as UTC. Sri Lanka midnight is 18:30 UTC
        -- on the previous calendar day.
        DECLARE @local_day date = CONVERT(date, @day, 23);
        DECLARE @start_utc datetime2(3) =
          DATEADD(minute, -330, CONVERT(datetime2(3), @local_day));
        DECLARE @end_utc datetime2(3) = DATEADD(day, 1, @start_utc);

        SELECT
          b.batch_id,
          CONVERT(char(8), DATEADD(minute, 330, b.sent_at), 108) AS sent_time,
          i.handling_unit_id AS carton_hu,
          i.pieces AS carton_pieces,
          i.fill_percentage,
          stock.stock_segment AS report_segment,
          stock.gsp AS report_gsp,
          stock.tpp AS report_tpp,
          stock.shipping_method AS report_shipping,
          d.origin_hu,
          d.production_order,
          d.sku,
          d.pieces AS line_pieces
        FROM dbo.hu_out_batches AS b
        JOIN dbo.hu_out_items AS i
          ON i.batch_id = b.batch_id
        LEFT JOIN dbo.hu_stock AS stock
          ON stock.id = i.hu_stock_id
        LEFT JOIN dbo.hu_out_sent_contents AS d
          ON d.batch_id = i.batch_id
         AND d.carton_stock_id = i.hu_stock_id
        WHERE b.batch_status = 'SENT'
          AND b.sent_at >= @start_utc
          AND b.sent_at < @end_utc
        ORDER BY
          b.sent_at,
          b.batch_id,
          i.handling_unit_id,
          CASE WHEN d.origin_hu = i.handling_unit_id THEN 0 ELSE 1 END,
          d.origin_hu;
      `);

    const byCarton = new Map();
    const batches = new Set();
    let totalPieces = 0;
    let contentLines = 0;

    for (const row of result.recordset) {
      const key = `${row.batch_id}/${row.carton_hu}`;
      let carton = byCarton.get(key);

      if (!carton) {
        carton = {
          batchId: row.batch_id,
          sentTime: row.sent_time,
          hu: row.carton_hu,
          pieces: Number(row.carton_pieces),
          fill: Number(row.fill_percentage),
          segment: row.report_segment,
          gsp: row.report_gsp,
          tpp: row.report_tpp,
          shipping: row.report_shipping,
          lines: [],
        };

        byCarton.set(key, carton);
        batches.add(carton.batchId);
        totalPieces += carton.pieces;
      }

      if (row.origin_hu !== null) {
        carton.lines.push({
          hu: row.origin_hu,
          po: row.production_order,
          sku: row.sku,
          pieces: Number(row.line_pieces),
        });
        contentLines += 1;
      }
    }

    return res.json({
      status: "success",
      date: day,
      summary: {
        cartons: byCarton.size,
        batches: batches.size,
        pieces: totalPieces,
        contentLines,
      },
      cartons: [...byCarton.values()],
    });
  } catch (error) {
    return sendError(res, error);
  }
});

export default router;

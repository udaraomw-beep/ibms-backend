import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();

const huPattern = /^\d{20}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "HU-Out is enabled only for IBMS_TEST_DB.",
    });
  }

  next();
});

function sendError(res, error) {
  const entries = [
    error,
    error.originalError,
    error.originalError?.info,
    error.originalError?.cause,
    ...(error.precedingErrors ?? []),
  ];

  const code = entries
    .filter(Boolean)
    .map((entry) => Number(entry.number ?? entry.info?.number))
    .find(
      (value) =>
        (value >= 54000 && value <= 54011) ||
        (value >= 54100 && value <= 54108),
    );

  if (code === undefined) {
    console.error("HU-Out failed:", error);
    return res.status(500).json({
      status: "error",
      message: "HU-Out could not verify the operation. Refresh the queue.",
    });
  }

  let status = 409;
  if ([54000, 54100].includes(code)) status = 403;
  if ([54003, 54102].includes(code)) status = 400;
  if ([54004, 54007].includes(code)) status = 404;
  if ([54002, 54103].includes(code)) status = 503;

  return res.status(status).json({
    status: "error",
    code,
    message: error.message,
  });
}

router.get("/queue", async (req, res) => {
  try {
    const pool = await connectDB();
    const result = await pool.request().query(`
      IF DB_NAME() <> N'IBMS_TEST_DB'
        THROW 54000, 'HU-Out requires IBMS_TEST_DB.', 1;

      SELECT b.batch_id, i.queue_entry_id, i.handling_unit_id,
             i.pieces, i.fill_percentage, i.desk_location_name,
             i.scanned_at
      FROM dbo.hu_out_batches AS b
      INNER JOIN dbo.hu_out_items AS i ON i.batch_id = b.batch_id
      WHERE b.batch_status = 'OPEN'
      ORDER BY i.scanned_at DESC, i.hu_stock_id DESC;
    `);

    res.json({ status: "success", data: result.recordset });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/scan", async (req, res) => {
  const hu = typeof req.body?.hu === "string" ? req.body.hu.trim() : "";

  if (!huPattern.test(hu)) {
    return res.status(400).json({
      status: "error",
      code: 54003,
      message: "Enter the complete 20-digit HU as text.",
    });
  }

  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input("action", sql.VarChar(10), "SCAN")
      .input("hu", sql.VarChar(30), hu)
      .execute("dbo.usp_hu_out");

    res.json({ status: "success", data: result.recordset[0] });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/return", async (req, res) => {
  const { hu, batchId, queueEntryId } = req.body ?? {};

  if (
    typeof hu !== "string" ||
    !huPattern.test(hu) ||
    typeof batchId !== "string" ||
    !uuidPattern.test(batchId) ||
    typeof queueEntryId !== "string" ||
    !uuidPattern.test(queueEntryId)
  ) {
    return res.status(400).json({
      status: "error",
      message: "Refresh the queue and select the HU you want to return.",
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

    res.json({ status: "success", data: result.recordset[0] });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/send", async (req, res) => {
  const { batchId, expectedCount } = req.body ?? {};

  if (
    typeof batchId !== "string" ||
    !uuidPattern.test(batchId) ||
    !Number.isInteger(expectedCount) ||
    expectedCount < 1 ||
    expectedCount > 2147483647
  ) {
    return res.status(400).json({
      status: "error",
      message: "Refresh and review the current batch before sending.",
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

    res.json({ status: "success", data: result.recordset[0] });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;

import { randomUUID } from "node:crypto";
import { connectDB, sql } from "../config/db.js";

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function failure(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export async function confirmPacked(rawId) {
  const planId = String(rawId ?? "").trim();

  if (!uuidPattern.test(planId)) {
    throw failure(400, "Enter the full Plan ID printed on the sheet.");
  }

  const pool = await connectDB();
  const tx = new sql.Transaction(pool);
  let active = false;
  let committing = false;

  tx.on("rollback", () => {
    active = false;
  });

  try {
    await tx.begin();
    active = true;

    // Lock this plan until its stock changes and completion status commit.
    const lookup = await tx.request().input("id", sql.UniqueIdentifier, planId)
      .query(`
        IF DB_NAME() <> N'IBMS_TEST_DB'
          THROW 51000, 'Packed-plan testing requires IBMS_TEST_DB.', 1;

        SELECT plan_status, completed_at, snapshot_json
        FROM dbo.mixing_plans WITH (UPDLOCK, HOLDLOCK)
        WHERE plan_id = @id;
      `);

    const plan = lookup.recordset[0];

    if (!plan) {
      throw failure(404, "Saved plan was not found.");
    }

    if (plan.plan_status === "COMPLETED") {
      await tx.commit();
      active = false;

      return {
        planId,
        planStatus: "COMPLETED",
        completedAt: plan.completed_at,
        alreadyCompleted: true,
      };
    }

    const snapshot = JSON.parse(plan.snapshot_json);

    if (
      plan.plan_status !== "SAVED" ||
      snapshot.formatVersion !== 1 ||
      !Array.isArray(snapshot.transfers) ||
      !Array.isArray(snapshot.data) ||
      snapshot.transfers.length === 0 ||
      snapshot.transfers.length !== snapshot.data.length
    ) {
      throw failure(409, "This plan has no usable saved transfer snapshot.");
    }

    for (const [index, move] of snapshot.transfers.entries()) {
      // Each move uses the quantities and content versions saved at preview.
      // tx.request() keeps every move inside the same plan transaction.
      const result = await tx
        .request()
        .input("request_id", sql.UniqueIdentifier, randomUUID())
        .input("source_hu", sql.NVarChar(30), move.sourceHU)
        .input("destination_hu", sql.NVarChar(30), move.destinationHU)
        .input("expected_source_qty", sql.Int, move.expectedSourceQty)
        .input("expected_destination_qty", sql.Int, move.expectedDestinationQty)
        .input(
          "expected_contents",
          sql.NVarChar(sql.MAX),
          JSON.stringify(move.expectedContents),
        )
        .input("lines", sql.NVarChar(sql.MAX), JSON.stringify(move.lines))
        .input(
          "comments",
          sql.NVarChar(500),
          `Packed plan ${planId}, move ${index + 1}`,
        )
        .execute("dbo.usp_transfer_hu_contents");

      if (!result.recordset?.[0]) {
        throw new Error("The transfer procedure returned no result.");
      }
    }

    const updated = await tx.request().input("id", sql.UniqueIdentifier, planId)
      .query(`
        DECLARE @finished TABLE (
          completed_at datetime2(3)
        );

        UPDATE dbo.mixing_plans
        SET plan_status = 'COMPLETED',
            completed_at = SYSUTCDATETIME()
        OUTPUT inserted.completed_at INTO @finished (completed_at)
        WHERE plan_id = @id AND plan_status = 'SAVED';

        SELECT completed_at FROM @finished;
      `);

    if (!updated.recordset[0]) {
      throw new Error("The plan status could not be updated.");
    }

    committing = true;
    await tx.commit();
    active = false;

    return {
      planId,
      planStatus: "COMPLETED",
      completedAt: updated.recordset[0].completed_at,
      alreadyCompleted: false,
    };
  } catch (error) {
    if (active) {
      try {
        await tx.rollback();
      } catch {
        // A procedure error or a lost connection can end the transaction.
      }
    }

    if (committing) {
      throw failure(
        503,
        "Confirmation could not be verified. Open this Plan ID again to check its status.",
      );
    }

    if (error.statusCode) throw error;

    const number = Number(error.number ?? error.originalError?.info?.number);

    if ([53010, 53019].includes(number)) {
      throw failure(
        409,
        "Stock changed since this plan was previewed. Check the physical cartons and current stock before making a replacement plan.",
      );
    }

    if (number === 1205 || number === 53007) {
      throw failure(503, "Stock is busy. Reopen the same Plan ID and retry.");
    }

    if (number >= 53001 && number <= 53029) {
      throw failure(
        409,
        `The mixing procedure rejected the plan: ${error.message}`,
      );
    }

    throw error;
  }
}

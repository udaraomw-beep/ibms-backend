import { randomUUID } from "node:crypto";
import { connectDB, sql } from "../config/db.js";

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// connectDB() selects the database configured by DB_DATABASE.
// The Vavuniya installer creates the IBMS.Installation marker.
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

function failure(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function lockedCarton(tx, hu) {
  const result = await tx.request().input("hu", sql.NVarChar(30), hu).query(`
      DECLARE @id bigint;

      SELECT @id = id
      FROM dbo.hu_stock WITH (UPDLOCK, HOLDLOCK)
      WHERE handling_unit_id = @hu;

      SELECT
        current_quantity,
        brand,
        stock_segment,
        shipping_method,
        gsp,
        status
      FROM dbo.hu_stock
      WHERE id = @id;

      SELECT
        CONVERT(varchar(20), id) AS contentId,
        CAST(
          '0x' + CONVERT(varchar(16), CONVERT(binary(8), content_version), 2)
          AS varchar(18)
        ) AS version
      FROM dbo.hu_contents WITH (UPDLOCK, HOLDLOCK)
      WHERE hu_stock_id = @id
      ORDER BY id;
    `);

  return {
    stock: result.recordsets[0][0],
    versions: result.recordsets[1],
  };
}

async function verifyBaseline(tx, snapshot) {
  await tx.request().query(`
    DECLARE @result int;

    EXEC @result = sys.sp_getapplock
      @Resource = 'IBMS_MIXING_OPERATION',
      @LockMode = 'Exclusive',
      @LockOwner = 'Transaction',
      @LockTimeout = 10000;

    IF @result < 0
      THROW 53007, 'Mixing system is busy. Retry later.', 1;
  `);

  const hus = new Set(
    snapshot.transfers.flatMap((move) => [move.sourceHU, move.destinationHU]),
  );

  for (const hu of [...hus].sort()) {
    const expected = snapshot.baseline?.[hu];
    const { stock, versions } = await lockedCarton(tx, hu);

    if (
      !expected ||
      !stock ||
      stock.status !== "ACTIVE" ||
      stock.current_quantity !== expected.quantity ||
      JSON.stringify([
        stock.brand,
        stock.stock_segment,
        stock.shipping_method,
        stock.gsp,
      ]) !== expected.group ||
      !Array.isArray(expected.versions) ||
      versions.length !== expected.versions.length ||
      versions.some(
        (line, index) =>
          line.contentId !== expected.versions[index]?.contentId ||
          line.version !== expected.versions[index]?.version,
      )
    ) {
      throw failure(
        409,
        `HU ${hu} changed after preview. Review current stock before packing.`,
      );
    }
  }
}

export async function confirmPacked(rawId, actorId) {
  // File 1 passes req.user?.id from the authenticated session.
  if (!Number.isInteger(actorId) || actorId < 1 || actorId > 2147483647) {
    throw failure(401, "Please sign in before confirming a packed plan.");
  }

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

    // A second confirmation of this Plan ID waits for the first to finish.
    const lookup = await tx.request().input("id", sql.UniqueIdentifier, planId)
      .query(`
        ${checkPlanDatabaseSql}

        SELECT
          plan_status,
          completed_at,
          snapshot_json
        FROM dbo.mixing_plans WITH (UPDLOCK, HOLDLOCK)
        WHERE plan_id = @id;
      `);

    const plan = lookup.recordset[0];

    if (!plan) {
      throw failure(404, "Saved plan was not found.");
    }

    // Return before executing transfers or writing history on a retry.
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
      ![1, 2].includes(snapshot?.formatVersion) ||
      !Array.isArray(snapshot.transfers) ||
      !Array.isArray(snapshot.data) ||
      snapshot.transfers.length === 0 ||
      snapshot.transfers.length !== snapshot.data.length
    ) {
      throw failure(409, "This plan has no usable saved transfer snapshot.");
    }

    if (snapshot.formatVersion === 2) {
      await verifyBaseline(tx, snapshot);
    }

    for (const [index, move] of snapshot.transfers.entries()) {
      let expectedContents = move.expectedContents;

      if (snapshot.formatVersion === 2) {
        // Earlier moves in this plan may have changed the content versions.
        const source = await lockedCarton(tx, move.sourceHU);
        const destination = await lockedCarton(tx, move.destinationHU);
        expectedContents = [...source.versions, ...destination.versions];
      }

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
          JSON.stringify(expectedContents),
        )
        .input("lines", sql.NVarChar(sql.MAX), JSON.stringify(move.lines))
        .input(
          "comments",
          sql.NVarChar(500),
          `Packed plan ${planId}, move ${index + 1}`,
        )
        .execute("dbo.usp_transfer_hu_contents");

      // The procedure returns the SQL bigint ID as text.
      const transactionId = result.recordset?.[0]?.transaction_id;

      if (
        typeof transactionId !== "string" ||
        !/^[1-9]\d{0,18}$/.test(transactionId)
      ) {
        throw new Error(
          "The transfer procedure did not return a valid transaction ID.",
        );
      }

      // The linked transaction details hold the actual HUs and pieces moved.
      await tx
        .request()
        .input("planId", sql.UniqueIdentifier, planId)
        .input("moveNumber", sql.Int, index + 1)
        .input("transactionId", sql.VarChar(19), transactionId).query(`
          INSERT INTO dbo.saved_plan_activity_transfers (
            plan_id,
            move_number,
            transaction_id
          )
          VALUES (
            @planId,
            @moveNumber,
            CONVERT(bigint, @transactionId)
          );
        `);
    }

    // Use the same saved UTC timestamp for the plan and its activity entry.
    const updated = await tx
      .request()
      .input("id", sql.UniqueIdentifier, planId)
      .input("actor", sql.Int, actorId).query(`
        DECLARE @finished TABLE (completed_at datetime2(3));

        UPDATE dbo.mixing_plans
        SET plan_status = 'COMPLETED',
            completed_at = SYSUTCDATETIME()
        OUTPUT inserted.completed_at INTO @finished
        WHERE plan_id = @id
          AND plan_status = 'SAVED';

        INSERT INTO dbo.ibms_activity_history (
          actor_user_id,
          occurred_at_utc,
          action_code,
          confirmed_plan_id
        )
        SELECT
          @actor,
          completed_at,
          'PLAN_CONFIRMED',
          @id
        FROM @finished;

        SELECT completed_at FROM @finished;
      `);

    const completed = updated.recordset[0];

    if (!completed) {
      throw new Error("The plan status could not be updated.");
    }

    committing = true;
    await tx.commit();
    active = false;

    return {
      planId,
      planStatus: "COMPLETED",
      completedAt: completed.completed_at,
      alreadyCompleted: false,
    };
  } catch (error) {
    if (active) {
      try {
        await tx.rollback();
      } catch {
        // SQL Server or a lost connection may already have ended the transaction.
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

    if (number === 51000) {
      throw failure(403, "An installed IBMS database is required.");
    }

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

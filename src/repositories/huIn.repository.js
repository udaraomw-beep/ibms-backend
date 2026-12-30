import { sql, connectDB } from "../config/db.js";
import { initializeHUContents } from "./huContents.repository.js";

export async function findRegisteredHU(hu) {
  const pool = await connectDB();

  const result = await pool.request().input("hu", sql.VarChar(30), hu).query(`
      SELECT
        id,
        handling_unit_id,
        status,
        desk_location_name,
        registered_at
      FROM dbo.hu_stock
      WHERE handling_unit_id = @hu;
    `);

  return result.recordset[0] || null;
}

export async function registerHURecord(data, context) {
  const pool = await connectDB();
  const transaction = new sql.Transaction(pool);
  let started = false;
  let rolledBack = false;

  transaction.on("rollback", () => {
    rolledBack = true;
  });

  try {
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    started = true;

    let desk = null;

    if (data.deskLocationId !== null) {
      const deskResult = await new sql.Request(transaction).input(
        "deskId",
        sql.Int,
        data.deskLocationId,
      ).query(`
          SELECT id, location_name
          FROM dbo.desk_locations
          WHERE id = @deskId AND is_active = 1;
        `);

      desk = deskResult.recordset[0];

      if (!desk) {
        throw Object.assign(new Error("Desk location is no longer active."), {
          statusCode: 400,
        });
      }
    }

    const existing = await new sql.Request(transaction).input(
      "hu",
      sql.VarChar(30),
      data.hu,
    ).query(`
        SELECT id
        FROM dbo.hu_stock WITH (UPDLOCK, HOLDLOCK)
        WHERE handling_unit_id = @hu;
      `);

    if (existing.recordset.length) {
      throw Object.assign(new Error("This HU has already been registered."), {
        statusCode: 409,
      });
    }

    const stockRequest = new sql.Request(transaction);

    stockRequest
      .input("hu", sql.VarChar(30), data.hu)
      .input("productionOrder", sql.VarChar(30), data.productionOrder)
      .input("sku", sql.NVarChar(100), data.sku)
      .input("description", sql.NVarChar(255), data.description)
      .input("brand", sql.NVarChar(30), data.brand)
      .input("segment", sql.VarChar(20), data.stockSegment)
      .input("material", sql.NVarChar(100), data.material)
      .input("batch", sql.VarChar(30), data.batch)
      .input("gsp", sql.VarChar(10), data.gsp)
      .input("tpp", sql.VarChar(10), data.tpp)
      .input("shippingMethod", sql.VarChar(20), data.shippingMethod)
      .input("sourceQuantity", sql.Int, data.quantity)
      .input("currentQuantity", sql.Int, data.quantity)
      .input("fullQuantity", sql.Int, data.fullQuantity)
      .input("mesLocation", sql.NVarChar(50), data.mesLocation)
      .input("deskId", sql.Int, desk?.id ?? null)
      .input("deskName", sql.NVarChar(100), desk?.location_name ?? null)
      .input("status", sql.VarChar(20), data.status);

    let stockResult;

    try {
      stockResult = await stockRequest.query(`
        INSERT INTO dbo.hu_stock (
          handling_unit_id,
          production_order,
          sku,
          description,
          brand,
          stock_segment,
          material_number,
          batch_number,
          gsp,
          tpp,
          shipping_method,
          source_quantity,
          current_quantity,
          full_quantity,
          mes_location,
          desk_location_id,
          desk_location_name,
          status
        )
        OUTPUT INSERTED.*
        VALUES (
          @hu,
          @productionOrder,
          @sku,
          @description,
          @brand,
          @segment,
          @material,
          @batch,
          @gsp,
          @tpp,
          @shippingMethod,
          @sourceQuantity,
          @currentQuantity,
          @fullQuantity,
          @mesLocation,
          @deskId,
          @deskName,
          @status
        );
      `);
    } catch (error) {
      const code = Number(error.number ?? error.originalError?.info?.number);

      if (code === 2601 || code === 2627) {
        throw Object.assign(new Error("This HU has already been registered."), {
          statusCode: 409,
        });
      }

      throw error;
    }

    const stock = stockResult.recordset[0];

    if (stock.status === "ACTIVE") {
      await initializeHUContents(transaction, stock.id);
    }

    await new sql.Request(transaction)
      .input("hu", sql.VarChar(30), data.hu)
      .input("actorUserId", sql.Int, context.actorUserId)
      .input(
        "registrationBatchId",
        sql.UniqueIdentifier,
        context.registrationBatchId,
      ).query(`
        DECLARE @insertedHistory TABLE (id bigint NOT NULL);

        INSERT INTO dbo.hu_in_history (
          hu_stock_id,
          handling_unit_id,
          desk_location_id,
          desk_location_name,
          brand,
          sku,
          quantity,
          full_quantity,
          registered_at
        )
        OUTPUT INSERTED.id INTO @insertedHistory (id)
        SELECT
          id,
          handling_unit_id,
          desk_location_id,
          desk_location_name,
          brand,
          sku,
          current_quantity,
          full_quantity,
          registered_at
        FROM dbo.hu_stock
        WHERE handling_unit_id = @hu;

        IF (SELECT COUNT(*) FROM @insertedHistory) <> 1
            THROW 51618, 'Expected exactly one new HU-In history row.', 1;

        DECLARE @historyId bigint = (SELECT id FROM @insertedHistory);

        EXEC dbo.usp_ibms_record_hu_in_activity
          @registration_batch_id = @registrationBatchId,
          @actor_user_id = @actorUserId,
          @hu_in_history_id = @historyId;
      `);

    await transaction.commit();
    started = false;
    return stock;
  } catch (error) {
    if (started && !rolledBack) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("HU-In rollback failed:", rollbackError.message);
      }
    }

    const code = Number(error.number ?? error.originalError?.info?.number);

    if (code === 51612) {
      throw Object.assign(
        new Error("An active signed-in account is required to register HUs."),
        { statusCode: 403 },
      );
    }

    throw error;
  }
}

export async function findHUInHistory(page = 1, limit = 50) {
  const pool = await connectDB();
  const offset = (page - 1) * limit;

  const result = await pool
    .request()
    .input("offset", sql.Int, offset)
    .input("limit", sql.Int, limit).query(`
      SELECT
        id,
        handling_unit_id,
        desk_location_name,
        brand,
        sku,
        quantity,
        full_quantity,
        registered_at
      FROM dbo.hu_in_history
      ORDER BY registered_at DESC, id DESC
      OFFSET @offset ROWS
      FETCH NEXT @limit ROWS ONLY;

      SELECT COUNT(*) AS total
      FROM dbo.hu_in_history;
    `);

  return {
    records: result.recordsets[0],
    total: result.recordsets[1][0].total,
    page,
    limit,
  };
}

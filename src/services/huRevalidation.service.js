import { sql, connectDB } from "../config/db.js";
import { initializeHUContents } from "../repositories/huContents.repository.js";
import { lookupHU } from "./hu.service.js";

function serviceError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalized(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

export async function revalidateReviewHU(input) {
  const hu = typeof input === "string" ? input.trim() : "";

  if (!/^\d{20}$/.test(hu)) {
    throw serviceError(400, "Enter a valid 20-digit HU number.");
  }

  const pool = await connectDB();
  const transaction = new sql.Transaction(pool);
  let transactionOpen = false;

  transaction.on("rollback", () => {
    transactionOpen = false;
  });

  try {
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    transactionOpen = true;

    const stockResult = await transaction
      .request()
      .input("hu", sql.VarChar(30), hu).query(`
        SELECT
          CONVERT(varchar(20), id) AS stock_id,
          status,
          production_order,
          sku,
          source_quantity,
          current_quantity
        FROM dbo.hu_stock WITH (UPDLOCK, HOLDLOCK)
        WHERE handling_unit_id = @hu;
      `);

    const stock = stockResult.recordset[0];

    if (!stock) {
      throw serviceError(404, "This HU has no stock registration.");
    }

    if (stock.status !== "PENDING_REVIEW") {
      throw serviceError(
        409,
        `This HU has status ${stock.status}. Only Review HUs can be revalidated.`,
      );
    }

    const details = await lookupHU(hu, transaction);
    const validation = details.validation;

    if (!validation || !Array.isArray(validation.warnings)) {
      throw serviceError(500, "The HU lookup returned incomplete validation.");
    }

    const warnings = [...validation.warnings];

    if (
      validation.validQuantity !== true ||
      validation.validFullQuantity !== true ||
      validation.productionVerified !== true ||
      validation.compatibilityFieldsAvailable !== true
    ) {
      if (warnings.length === 0) {
        warnings.push("The HU did not pass every registration check.");
      }
    }

    // A changed source quantity or stock balance needs separate reconciliation.
    if (
      stock.current_quantity <= 0 ||
      stock.source_quantity !== stock.current_quantity ||
      details.quantity !== stock.source_quantity
    ) {
      warnings.push(
        "The source and stock quantities do not agree, or the HU is empty.",
      );
    }

    if (
      normalized(stock.production_order) !==
        normalized(details.productionOrder) ||
      normalized(stock.sku) !== normalized(details.sku)
    ) {
      warnings.push(
        "The source production order or SKU differs from the registered HU.",
      );
    }

    if (warnings.length > 0) {
      await transaction.rollback();
      transactionOpen = false;

      return {
        hu,
        status: "PENDING_REVIEW",
        activated: false,
        currentQuantity: stock.current_quantity,
        warnings,
      };
    }

    // Protect existing carton contents and any pieces sent to another carton.
    const contentsResult = await transaction
      .request()
      .input("stockId", sql.BigInt, stock.stock_id)
      .input("hu", sql.VarChar(30), hu).query(`
        IF EXISTS (
          SELECT 1
          FROM dbo.mixing_transaction_details
          WHERE source_hu = @hu OR destination_hu = @hu
        )
        OR EXISTS (
          SELECT 1
          FROM dbo.hu_contents
          WHERE origin_stock_id = @stockId AND hu_stock_id <> @stockId
        )
        BEGIN
          SELECT CAST(1 AS bit) AS has_mixing_history;
        END
        ELSE
        BEGIN
          SELECT CAST(0 AS bit) AS has_mixing_history;
        END;

        SELECT
          CASE WHEN origin_stock_id = @stockId THEN 1 ELSE 0 END AS own_line,
          production_order,
          sku,
          quantity
        FROM dbo.hu_contents WITH (UPDLOCK, HOLDLOCK)
        WHERE hu_stock_id = @stockId;
      `);

    if (contentsResult.recordsets[0][0].has_mixing_history) {
      throw serviceError(
        409,
        "This HU has participated in mixing. Review its movement history before changing it.",
      );
    }

    const lines = contentsResult.recordsets[1];

    if (lines.length > 0) {
      const line = lines[0];

      if (
        lines.length !== 1 ||
        line.own_line !== 1 ||
        line.quantity !== stock.current_quantity ||
        normalized(line.production_order) !==
          normalized(stock.production_order) ||
        normalized(line.sku) !== normalized(stock.sku)
      ) {
        throw serviceError(
          409,
          "The existing contents do not match the original HU. Revalidation was stopped.",
        );
      }
    }

    const update = await transaction
      .request()
      .input("stockId", sql.BigInt, stock.stock_id)
      .input("brand", sql.NVarChar(30), details.brand)
      .input("segment", sql.VarChar(20), details.stockSegment)
      .input("material", sql.NVarChar(100), details.material)
      .input("batch", sql.VarChar(30), details.batch)
      .input("gsp", sql.VarChar(10), details.gsp)
      .input("tpp", sql.VarChar(10), details.tpp)
      .input("shipping", sql.VarChar(20), details.shippingMethod)
      .input("fullQuantity", sql.Int, details.fullQuantity).query(`
        UPDATE dbo.hu_stock
        SET brand = @brand,
            stock_segment = @segment,
            material_number = @material,
            batch_number = @batch,
            gsp = @gsp,
            tpp = @tpp,
            shipping_method = @shipping,
            full_quantity = @fullQuantity,
            status = 'ACTIVE',
            updated_at = SYSUTCDATETIME()
        WHERE id = @stockId
          AND status = 'PENDING_REVIEW';

        SELECT @@ROWCOUNT AS updated_count;
      `);

    if (update.recordset[0].updated_count !== 1) {
      throw serviceError(
        409,
        "The HU registration changed. Refresh and retry.",
      );
    }

    if (lines.length === 0) {
      await initializeHUContents(transaction, stock.stock_id);
    } else {
      // Mixing uses the FULL quantity stored on the content line.
      await transaction
        .request()
        .input("stockId", sql.BigInt, stock.stock_id)
        .input("fullQuantity", sql.Int, details.fullQuantity).query(`
          UPDATE dbo.hu_contents
          SET standard_full_quantity = @fullQuantity
          WHERE hu_stock_id = @stockId
            AND origin_stock_id = @stockId;
        `);
    }

    await transaction
      .request()
      .input("stockId", sql.BigInt, stock.stock_id)
      .input("hu", sql.VarChar(30), hu)
      .input("quantity", sql.Int, stock.current_quantity).query(`
        INSERT INTO dbo.hu_revalidation_history (
          hu_stock_id,
          handling_unit_id,
          previous_status,
          new_status,
          quantity,
          revalidated_at
        )
        VALUES (
          @stockId,
          @hu,
          'PENDING_REVIEW',
          'ACTIVE',
          @quantity,
          SYSUTCDATETIME()
        );
      `);

    await transaction.commit();
    transactionOpen = false;

    return {
      hu,
      status: "ACTIVE",
      activated: true,
      currentQuantity: stock.current_quantity,
      warnings: [],
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error(
          "HU revalidation rollback failed:",
          rollbackError.message,
        );
      }
    }

    throw error;
  }
}

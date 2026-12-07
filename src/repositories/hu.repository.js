
import { sql, connectDB } from "../config/db.js";

// Retrieve main HU information
export async function findMesHU(hu) {
  const pool = await connectDB();

  const result = await pool
    .request()
    .input("hu", sql.VarChar(30), hu)
    .query(`
      SELECT *
      FROM dbo.source_mes
      WHERE handling_unit_id = @hu
    `);

  return result.recordset[0] || null;
}

// Retrieve brand information
export async function findMesBrand(hu) {
  const pool = await connectDB();

  const result = await pool
    .request()
    .input("hu", sql.VarChar(30), hu)
    .query(`
      SELECT
        handling_unit_id,
        production_order,
        sku,
        brand
      FROM dbo.source_mesb
      WHERE handling_unit_id = @hu
    `);

  return result.recordset[0] || null;
}

// Retrieve production order information
export async function findProductionOrder(order) {
  if (!order) return null;

  const pool = await connectDB();

  const result = await pool
    .request()
    .input("order", sql.VarChar(30), order)
    .query(`
      SELECT *
      FROM dbo.source_cos
      WHERE production_order = @order
    `);

  return result.recordset[0] || null;
}

// Retrieve GSP and TPP information
export async function findBatchDetails(material, batch) {
  if (!material || !batch) return [];

  const pool = await connectDB();

  const result = await pool
    .request()
    .input("material", sql.NVarChar(100), material)
    .input("batch", sql.VarChar(30), batch)
    .query(`
      SELECT
        material_number,
        plant,
        batch_number,
        gsp,
        tpp
      FROM dbo.source_bmb
      WHERE material_number = @material
        AND batch_number = @batch
    `);

  return result.recordset;
}

// Retrieve matching STO records
export async function findSTORecords(material, segment) {
  if (!material || !segment) return [];

  const pool = await connectDB();

  const result = await pool
    .request()
    .input("material", sql.NVarChar(100), material)
    .input("segment", sql.VarChar(20), segment)
    .query(`
      SELECT
        purchase_document,
        item_number,
        material_number,
        route,
        requirement_segment,
        po_quantity,
        delivered_quantity,
        delivery_date,
        deletion_indicator_raw,

        CASE
          WHEN po_quantity IS NULL
            OR delivered_quantity IS NULL
          THEN NULL

          WHEN po_quantity > delivered_quantity
          THEN po_quantity - delivered_quantity

          ELSE 0
        END AS outstanding_quantity

      FROM dbo.source_sto

      WHERE material_number = @material
        AND requirement_segment = @segment

      ORDER BY
        delivery_date,
        purchase_document,
        item_number
    `);

  return result.recordset;
}

import { sql, connectDB } from "../config/db.js";

async function createRequest(transaction) {
  if (transaction) {
    return new sql.Request(transaction);
  }

  const pool = await connectDB();
  return pool.request();
}

export async function findMesHU(hu, transaction) {
  const request = await createRequest(transaction);

  const result = await request.input("hu", sql.VarChar(30), hu).query(`
      SELECT *
      FROM dbo.source_mes
      WHERE handling_unit_id = @hu
    `);

  return result.recordset[0] || null;
}

export async function findMesBrand(hu, transaction) {
  const request = await createRequest(transaction);

  const result = await request.input("hu", sql.VarChar(30), hu).query(`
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

export async function findProductionOrder(order, transaction) {
  if (!order) return null;

  const request = await createRequest(transaction);

  const result = await request.input("order", sql.VarChar(30), order).query(`
      SELECT *
      FROM dbo.source_cos
      WHERE production_order = @order
    `);

  return result.recordset[0] || null;
}

export async function findBatchDetails(material, batch, transaction) {
  if (!material || !batch) return [];

  const request = await createRequest(transaction);

  const result = await request
    .input("material", sql.NVarChar(100), material)
    .input("batch", sql.VarChar(30), batch).query(`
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

export async function findSTORecords(material, segment, transaction) {
  if (!material || !segment) return [];

  const request = await createRequest(transaction);

  const result = await request
    .input("material", sql.NVarChar(100), material)
    .input("segment", sql.VarChar(20), segment).query(`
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
          WHEN po_quantity IS NULL OR delivered_quantity IS NULL
            THEN NULL
          WHEN po_quantity > delivered_quantity
            THEN po_quantity - delivered_quantity
          ELSE 0
        END AS outstanding_quantity
      FROM dbo.source_sto
      WHERE material_number = @material
        AND requirement_segment = @segment
      ORDER BY delivery_date, purchase_document, item_number
    `);

  return result.recordset;
}

import express from "express";
import { connectDB } from "../config/db.js";

const router = express.Router();

router.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    const pool = await connectDB();

    const result = await pool.request().query(`
      SELECT
        v.handling_unit_id,
        v.brand,
        v.stock_segment,
        v.shipping_method,
        v.gsp,
        v.desk_location_name,
        v.current_quantity,
        v.fill_percentage,
        v.fill_cm3,
        c.production_order,
        c.sku,
        SUM(CONVERT(BIGINT, c.quantity)) AS sku_quantity
      FROM dbo.v_operational_stock AS v
      INNER JOIN dbo.hu_contents AS c
        ON c.hu_stock_id = v.id
      WHERE v.status = 'ACTIVE'
        AND v.contents_status = 'READY'
        AND v.current_quantity > 0
        AND v.current_quantity = v.contents_quantity
        AND v.fill_percentage BETWEEN 85 AND 120
        AND c.quantity > 0
      GROUP BY
        v.handling_unit_id,
        v.brand,
        v.stock_segment,
        v.shipping_method,
        v.gsp,
        v.desk_location_name,
        v.current_quantity,
        v.fill_percentage,
        v.fill_cm3,
        c.production_order,
        c.sku
      ORDER BY
        v.desk_location_name,
        v.brand,
        v.handling_unit_id,
        c.production_order,
        c.sku;
    `);

    const cartons = new Map();

    for (const row of result.recordset) {
      const hu = row.handling_unit_id;

      if (!cartons.has(hu)) {
        cartons.set(hu, {
          hu,
          brand: row.brand,
          segment: row.stock_segment,
          shipping: row.shipping_method,
          gsp: row.gsp,
          desk: row.desk_location_name,
          quantity: Number(row.current_quantity),
          fill: Number(row.fill_percentage),
          cm3: row.fill_cm3 == null ? null : Number(row.fill_cm3),
          contents: [],
        });
      }

      cartons.get(hu).contents.push({
        po: row.production_order,
        sku: row.sku,
        quantity: Number(row.sku_quantity),
      });
    }

    res.json({
      status: "success",
      generatedAt: new Date().toISOString(),
      data: Array.from(cartons.values()),
    });
  } catch (error) {
    console.error("Mergeable list failed:", error.message);

    res.status(500).json({
      status: "error",
      message: "Unable to load the daily Mergeable list.",
    });
  }
});

export default router;


import {
  sql,
  connectDB,
} from "../config/db.js";

// Find a registered desk by scanned QR text
export async function findLocationByQR(qrValue) {
  const pool = await connectDB();

  const result = await pool
    .request()
    .input(
      "qrValue",
      sql.NVarChar(200),
      qrValue
    )
    .query(`
      SELECT
        id,
        location_name,
        qr_value,
        is_active
      FROM dbo.desk_locations
      WHERE qr_value = @qrValue
    `);

  return result.recordset[0] || null;
}

// Retrieve available desk locations
export async function findActiveLocations() {
  const pool = await connectDB();

  const result = await pool.request().query(`
    SELECT
      id,
      location_name
    FROM dbo.desk_locations
    WHERE is_active = 1
    ORDER BY location_name
  `);

  return result.recordset;
}

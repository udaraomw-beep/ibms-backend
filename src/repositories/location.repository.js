import { sql, connectDB } from "../config/db.js";

export async function findLocationByQR(qrValue) {
  const pool = await connectDB();

  const result = await pool
    .request()
    .input("qrValue", sql.NVarChar(200), qrValue)
    .execute("dbo.resolve_hu_in_desk");

  return result.recordset[0] || null;
}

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

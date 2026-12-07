
import "dotenv/config";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const authType = process.env.DB_AUTH_TYPE || "windows";

if (!["windows", "sql"].includes(authType)) {
  throw new Error("Invalid DB_AUTH_TYPE");
}

const isWindows = authType === "windows";

const sql = isWindows
  ? require("mssql/msnodesqlv8")
  : require("mssql");

const server = process.env.DB_SERVER || "localhost";
const database = process.env.DB_DATABASE || "IBMS_DB";
const port = process.env.DB_PORT;
const instance = process.env.DB_INSTANCE;

const encrypt = process.env.DB_ENCRYPT !== "false";

const trustCertificate =
  process.env.DB_TRUST_SERVER_CERTIFICATE === "true";

if (port && instance) {
  throw new Error("Use DB_PORT or DB_INSTANCE, not both");
}

let config;

// Windows Authentication
if (isWindows) {
  const driver =
    process.env.DB_ODBC_DRIVER ||
    "ODBC Driver 18 for SQL Server";

  let serverAddress = server;

  if (instance) {
    serverAddress = `${server}\\${instance}`;
  } else if (port) {
    serverAddress = `tcp:${server},${port}`;
  }

  const connectionString = [
    `Driver={${driver}}`,
    `Server=${serverAddress}`,
    `Database=${database}`,
    "Trusted_Connection=Yes",
    `Encrypt=${encrypt ? "Yes" : "No"}`,
    `TrustServerCertificate=${trustCertificate ? "Yes" : "No"}`,
  ].join(";") + ";";

  config = {
    server,
    database,
    connectionString,

    options: {
      trustedConnection: true,
    },
  };
}

// SQL Server Authentication
else {
  config = {
    server,
    database,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,

    options: {
      encrypt,
      trustServerCertificate: trustCertificate,
    },
  };

  if (port) {
    config.port = Number(port);
  }

  if (instance) {
    config.options.instanceName = instance;
  }
}

// Connection pool settings
config.pool = {
  max: 10,
  min: 0,
  idleTimeoutMillis: 30000,
};

config.connectionTimeout = 15000;
config.requestTimeout = 30000;

let poolPromise;

// Connect to SQL Server
export function connectDB() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(config)
      .connect()
      .then((pool) => {
        console.log("SQL Server connected successfully");
        console.log(`Database: ${database}`);
        console.log(`Authentication: ${authType}`);

        return pool;
      })
      .catch((error) => {
        poolPromise = undefined;

        console.error(
          "Database connection failed:",
          error.message
        );

        throw error;
      });
  }

  return poolPromise;
}

// Close database connection
export async function closeDB() {
  if (poolPromise) {
    const pool = await poolPromise;
    await pool.close();
    poolPromise = undefined;
  }
}

export { sql };

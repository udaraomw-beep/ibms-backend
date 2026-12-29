import "dotenv/config";

import express from "express";
import cors from "cors";
import helmet from "helmet";

// =========================================
// DATABASE CONFIGURATION
// =========================================

import { connectDB, closeDB } from "./config/db.js";

// =========================================
// EXISTING ROUTES
// =========================================

import syncRoutes from "./routes/sync.routes.js";

import huRoutes from "./routes/hu.routes.js";

import configRoutes from "./routes/config.routes.js";

import locationRoutes from "./routes/location.routes.js";

import huInRoutes from "./routes/huIn.routes.js";

import stockRoutes from "./routes/stock.routes.js";

import mergeableRoutes from "./routes/mergeable.routes.js";

import mixingPlanRoutes from "./routes/mixingPlan.routes.js";

// =========================================
// NEW MIXING ROUTES
// =========================================

import mixingRoutes from "./routes/mixing.routes.js";

import huOutRoutes from "./routes/huOut.routes.js";

import stockSentHistoryRoutes from "./routes/stockSentHistory.routes.js";

import reportsRoutes from "./routes/reports.routes.js";

// =========================================
// AUTOMATIC SYNCHRONIZATION
// =========================================

import { startAutoSync, stopAutoSync } from "./jobs/autoSync.job.js";

import deskSettingsRoutes from "./routes/deskSettings.routes.js";

// =========================================
// APPLICATION CONFIGURATION
// =========================================

const app = express();

const PORT = Number(process.env.PORT || 5000);

const HOST = process.env.HOST || "127.0.0.1";

const NODE_ENV = process.env.NODE_ENV || "development";

const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

let server = null;

let shuttingDown = false;

// =========================================
// SECURITY MIDDLEWARE
// =========================================

app.use(helmet());

app.disable("x-powered-by");

app.use(
  cors({
    origin: FRONTEND_URL,

    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],

    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// =========================================
// REQUEST BODY PARSING
// =========================================

app.use("/api/mixing-plans/save", express.json({ limit: "5mb" }));

app.use(
  express.json({
    limit: "2mb",
  }),
);

app.use(
  express.urlencoded({
    extended: true,

    limit: "2mb",
  }),
);

// =========================================
// ROOT ENDPOINT
// =========================================

app.get("/", (req, res) => {
  res.json({
    status: "success",

    message: "Omegaline IBMS Backend is running.",

    environment: NODE_ENV,
  });
});

// =========================================
// APPLICATION HEALTH
// =========================================

app.get("/api/health", (req, res) => {
  res.json({
    status: "success",

    message: "IBMS API is healthy.",

    environment: NODE_ENV,

    timestamp: new Date().toISOString(),

    uptime: process.uptime(),
  });
});

// =========================================
// DATABASE HEALTH
// =========================================

app.get(
  "/api/health/database",

  async (req, res) => {
    try {
      const pool = await connectDB();

      await pool.request().query("SELECT 1 AS connected");

      res.json({
        status: "success",

        message: "SQL Server connection is healthy.",

        database: process.env.DB_DATABASE,

        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      console.error("Database health check failed:", error.message);

      res.status(503).json({
        status: "error",

        message: "Database connection is unavailable.",
      });
    }
  },
);

// =========================================
// EXISTING API ROUTES
// =========================================

app.use("/api/sync", syncRoutes);

app.use("/api/hu", huRoutes);

app.use("/api/config", configRoutes);

app.use("/api/locations", locationRoutes);

app.use("/api/hu-in", huInRoutes);

app.use("/api/stock", stockRoutes);

// =========================================
// NEW MIXING API ROUTES
// =========================================

app.use("/api/mixing", mixingRoutes);

//================================
app.use("/api/mergeable", mergeableRoutes);
//================================
app.use("/api/hu-out", huOutRoutes);
//================================
app.use("/api/stock-history", stockSentHistoryRoutes);
//================================
app.use("/api/reports", reportsRoutes);
//================================
app.use("/api/mixing-plans", mixingPlanRoutes);
//=================================
app.use("/api/settings", deskSettingsRoutes);

//==================================

// =========================================
// 404 HANDLER
// =========================================

app.use((req, res) => {
  res.status(404).json({
    status: "error",

    message: "API endpoint not found.",

    path: req.originalUrl,
  });
});

// =========================================
// GLOBAL ERROR HANDLER
// =========================================

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  console.error("Application error:", error.message);

  if (error.type === "entity.parse.failed") {
    return res.status(400).json({
      status: "error",

      message: "Invalid JSON request body.",
    });
  }

  if (error.type === "entity.too.large") {
    return res.status(413).json({
      status: "error",

      message: "Request body is too large.",
    });
  }

  const statusCode =
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode <= 599
      ? error.statusCode
      : 500;

  return res.status(statusCode).json({
    status: "error",

    message: statusCode === 500 ? "Internal server error." : error.message,
  });
});

// =========================================
// START SERVER
// =========================================

async function startServer() {
  try {
    if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
      throw new Error("Invalid backend PORT configuration.");
    }

    await connectDB();

    server = app.listen(PORT, HOST, () => {
      console.log("==================================");

      console.log("OMEGALINE IBMS BACKEND");

      console.log(`Environment: ${NODE_ENV}`);

      console.log(`Server: http://${HOST}:${PORT}`);

      console.log(`Database: ${process.env.DB_DATABASE}`);

      console.log("Mixing API: /api/mixing");

      console.log("==================================");

      try {
        startAutoSync();
      } catch (error) {
        console.error("Automatic sync startup failed:", error.message);

        void shutdown("AUTO_SYNC_ERROR", 1);
      }
    });

    server.on(
      "error",

      (error) => {
        console.error("Server error:", error.message);

        void shutdown("SERVER_ERROR", 1);
      },
    );
  } catch (error) {
    console.error("Unable to start backend:", error.message);

    await shutdown("STARTUP_ERROR", 1);
  }
}

// =========================================
// GRACEFUL SHUTDOWN
// =========================================

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log(`Shutdown requested: ${signal}`);

  try {
    // Stop scheduling additional sync work.

    await stopAutoSync();

    // Wait for active HTTP requests.

    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    }

    await closeDB();

    console.log("Backend shutdown completed.");

    process.exit(exitCode);
  } catch (error) {
    console.error("Shutdown error:", error.message);

    process.exit(1);
  }
}

// =========================================
// PROCESS SIGNALS
// =========================================

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

// =========================================
// INITIALIZE APPLICATION
// =========================================

startServer();

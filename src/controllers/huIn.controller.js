
import {
  registerHU,
  registerBulkHUs,
  getHUInHistory,
} from "../services/huIn.service.js";

// =========================================
// 1. SINGLE HU REGISTRATION
// =========================================

export async function createHUIn(req, res) {
  try {
    const result = await registerHU(
      req.body || {}
    );

    res.status(201).json({
      status: "success",
      message: result.message,
      data: result.stock,
      warnings: result.warnings,
    });

  } catch (error) {
    console.error(
      "HU-In registration failed:",
      error.message
    );

    res.status(error.statusCode || 500).json({
      status: "error",

      message: error.statusCode
        ? error.message
        : "Unable to register HU.",
    });
  }
}

// =========================================
// 2. BULK HU REGISTRATION
// =========================================

export async function createBulkHUIn(req, res) {
  try {
    const result = await registerBulkHUs(
      req.body || {}
    );

    // Batch request processed.
    // Individual HU outcomes are in results.
    res.status(200).json(result);

  } catch (error) {
    console.error(
      "Bulk HU-In registration failed:",
      error.message
    );

    res.status(error.statusCode || 500).json({
      status: "error",

      message: error.statusCode
        ? error.message
        : "Unable to process HU registration batch.",
    });
  }
}

// =========================================
// 3. HU-IN HISTORY
// =========================================

export async function getHistory(req, res) {
  try {
    const result = await getHUInHistory(
      req.query
    );

    res.json({
      status: "success",

      data: result.records,

      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,

        totalPages: Math.ceil(
          result.total / result.limit
        ),
      },
    });

  } catch (error) {
    console.error(
      "HU-In history failed:",
      error.message
    );

    res.status(error.statusCode || 500).json({
      status: "error",

      message: error.statusCode
        ? error.message
        : "Unable to retrieve HU-In history.",
    });
  }
}

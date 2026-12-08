import {
  getStock,
  getStockFilters,
  getStockSummary,
} from "../services/stock.service.js";

// =========================================
// OMEGALINE IBMS
// ACTIVE STOCK CONTROLLER
// =========================================

// =========================================
// COMMON ERROR RESPONSE
// =========================================

function handleStockError(res, error) {
  console.error("Active Stock API error:", {
    message: error.message,
    code: error.code,
    number: error.number,
  });

  const statusCode =
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode <= 599
      ? error.statusCode
      : 500;

  return res.status(statusCode).json({
    status: "error",

    code: statusCode === 500 ? "INTERNAL_ERROR" : error.code || "REQUEST_ERROR",

    message:
      statusCode === 500 ? "Unable to retrieve active stock." : error.message,
  });
}

// =========================================
// GET PAGINATED ACTIVE STOCK
// =========================================

export async function getActiveStock(req, res) {
  try {
    const result = await getStock(req.query);

    return res.status(200).json({
      status: "success",

      data: result.records,

      summary: result.summary,

      pagination: result.pagination,
    });
  } catch (error) {
    return handleStockError(res, error);
  }
}

// =========================================
// GET STOCK FILTER OPTIONS
// =========================================

export async function getActiveStockFilters(req, res) {
  try {
    const data = await getStockFilters();

    return res.status(200).json({
      status: "success",

      data,
    });
  } catch (error) {
    return handleStockError(res, error);
  }
}

// =========================================
// GET OVERALL STOCK SUMMARY
// =========================================

export async function getActiveStockSummary(req, res) {
  try {
    const data = await getStockSummary();

    return res.status(200).json({
      status: "success",

      data,
    });
  } catch (error) {
    return handleStockError(res, error);
  }
}

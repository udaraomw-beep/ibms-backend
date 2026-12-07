
import {
  getStock,
  getFilterOptions,
  getStockSummary,
} from "../services/stock.service.js";

// =========================================
// 1. GET ACTIVE STOCK
// =========================================

export async function getStockList(req, res) {
  try {
    const result = await getStock(
      req.query
    );

    res.json({
      status: "success",

      data: result.records,

      summary: result.summary,

      pagination: result.pagination,
    });

  } catch (error) {
    console.error(
      "Stock retrieval failed:",
      error.message
    );

    res.status(error.statusCode || 500).json({
      status: "error",

      message: error.statusCode
        ? error.message
        : "Unable to retrieve stock.",
    });
  }
}

// =========================================
// 2. GET FILTER OPTIONS
// =========================================

export async function getFilters(req, res) {
  try {
    const options = await getFilterOptions();

    res.json({
      status: "success",
      data: options,
    });

  } catch (error) {
    console.error(
      "Filter options retrieval failed:",
      error.message
    );

    res.status(500).json({
      status: "error",
      message:
        "Unable to retrieve filter options.",
    });
  }
}

// =========================================
// 3. GET STOCK SUMMARY
// =========================================

export async function getSummary(req, res) {
  try {
    const summary = await getStockSummary();

    res.json({
      status: "success",
      data: summary,
    });

  } catch (error) {
    console.error(
      "Stock summary retrieval failed:",
      error.message
    );

    res.status(500).json({
      status: "error",
      message:
        "Unable to retrieve stock summary.",
    });
  }
}

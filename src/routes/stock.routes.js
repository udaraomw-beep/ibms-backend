import express from "express";

import {
  getActiveStock,
  getActiveStockFilters,
  getActiveStockSummary,
} from "../controllers/stock.controller.js";

// =========================================
// OMEGALINE IBMS
// ACTIVE STOCK ROUTES
// =========================================

const router = express.Router();

// =========================================
// DISABLE OPERATIONAL STOCK CACHING
// =========================================

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  next();
});

// =========================================
// GET STOCK FILTER OPTIONS
// =========================================

router.get(
  "/filters",

  getActiveStockFilters,
);

// =========================================
// GET OVERALL STOCK SUMMARY
// =========================================

router.get(
  "/summary",

  getActiveStockSummary,
);

// =========================================
// GET PAGINATED ACTIVE STOCK
// =========================================

router.get(
  "/",

  getActiveStock,
);

export default router;

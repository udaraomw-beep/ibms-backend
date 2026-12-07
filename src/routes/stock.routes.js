import express from "express";

import {
  getStockList,
  getFilters,
  getSummary,
} from "../controllers/stock.controller.js";

const router = express.Router();

// Active stock with advanced filtering
router.get("/", getStockList);

// Available filter options
router.get("/filters", getFilters);

// Overall stock statistics
router.get("/summary", getSummary);

export default router;
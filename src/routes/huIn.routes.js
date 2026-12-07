import express from "express";

import {
  createHUIn,
  createBulkHUIn,
  getHistory,
} from "../controllers/huIn.controller.js";

const router = express.Router();

// Single HU registration
router.post("/register", createHUIn);

// Bulk HU registration
router.post("/register-bulk", createBulkHUIn);

// HU-In registration history
router.get("/history", getHistory);

export default router;
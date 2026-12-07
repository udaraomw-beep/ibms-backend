import express from "express";

import {
  syncAll,
  syncSingle,
  syncStatus,
} from "../controllers/sync.controller.js";

const router = express.Router();

router.get("/status", syncStatus);

router.post("/all", syncAll);

router.post("/:source", syncSingle);

export default router;
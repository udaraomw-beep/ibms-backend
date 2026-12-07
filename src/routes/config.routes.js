import express from "express";

import {
  getFeatures,
} from "../controllers/config.controller.js";

const router = express.Router();

router.get("/features", getFeatures);

export default router;
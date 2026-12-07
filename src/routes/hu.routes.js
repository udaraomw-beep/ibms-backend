import express from "express";

import { getHU } from "../controllers/hu.controller.js";

const router = express.Router();

router.get("/lookup/:hu", getHU);

export default router;
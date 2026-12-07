import { lookupHU } from "../services/hu.service.js";

// Retrieve combined HU details
export async function getHU(req, res) {
  try {
    const result = await lookupHU(req.params.hu);

    res.json({
      status: "success",
      data: result,
    });

  } catch (error) {
    console.error(
      "HU lookup failed:",
      error.message
    );

    res.status(error.statusCode || 500).json({
      status: "error",

      message: error.statusCode
        ? error.message
        : "Unable to retrieve HU information.",
    });
  }
}
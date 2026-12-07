
import {
  validateDeskLocation,
  getActiveLocations,
} from "../services/location.service.js";

export async function validateLocation(req, res) {
  try {
    const location = await validateDeskLocation(
      req.body?.qrValue
    );

    res.json({
      status: "success",
      data: location,
    });
  } catch (error) {
    console.error(
      "Desk validation failed:",
      error.message
    );

    res.status(error.statusCode || 500).json({
      status: "error",

      message: error.statusCode
        ? error.message
        : "Unable to validate desk location.",
    });
  }
}

export async function getLocations(req, res) {
  try {
    const locations = await getActiveLocations();

    res.json({
      status: "success",
      data: locations,
    });
  } catch (error) {
    console.error(
      "Location retrieval failed:",
      error.message
    );

    res.status(500).json({
      status: "error",
      message: "Unable to retrieve locations.",
    });
  }
}

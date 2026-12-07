import {
  syncSources,
  getSyncStatus,
} from "../services/sync.service.js";

export async function syncAll(req, res) {
  try {
    const result = await syncSources("all");

    res.json(result);
  } catch (error) {
    console.error("Synchronization failed:", error.message);

    res.status(error.statusCode || 500).json({
      status: "error",
      message: "Synchronization failed",
    });
  }
}

export async function syncSingle(req, res) {
  try {
    const result = await syncSources(
      req.params.source.toLowerCase()
    );

    res.json(result);
  } catch (error) {
    console.error("Synchronization failed:", error.message);

    res.status(error.statusCode || 500).json({
      status: "error",
      message: "Synchronization failed",
    });
  }
}

export async function syncStatus(req, res) {
  try {
    res.json(await getSyncStatus());
  } catch (error) {
    console.error("Status check failed:", error.message);

    res.status(500).json({
      status: "error",
      message: "Unable to retrieve synchronization status",
    });
  }
}
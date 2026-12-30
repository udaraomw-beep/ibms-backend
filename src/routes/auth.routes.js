import "dotenv/config";
import express from "express";
import bcrypt from "bcryptjs";
import { randomBytes, createHash } from "node:crypto";
import { rateLimit } from "express-rate-limit";

import { connectDB, sql } from "../config/db.js";

const router = express.Router();

const COOKIE_NAME = "ibms_session";
const SESSION_HOURS = 8;
const SESSION_MS = SESSION_HOURS * 60 * 60 * 1000;

const cookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/api",
};

// Perform a bcrypt check even when the username does not exist.
const dummyPasswordHash = bcrypt.hashSync(randomBytes(32).toString("hex"), 12);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    status: "error",
    message: "Too many login attempts. Please try again in 15 minutes.",
  },
});

function hashToken(token) {
  return createHash("sha256").update(token, "ascii").digest();
}

function readSessionToken(req) {
  const prefix = `${COOKIE_NAME}=`;
  const cookies = (req.headers.cookie || "").split(";");

  for (const item of cookies) {
    const cookie = item.trim();

    if (cookie.startsWith(prefix)) {
      const token = cookie.slice(prefix.length);
      return /^[a-f0-9]{64}$/.test(token) ? token : null;
    }
  }

  return null;
}

function publicUser(row) {
  return {
    id: row.user_id,
    username: row.username,
    role: row.role_code,
    isMainAdmin: Boolean(row.is_main_admin),
    mustChangePassword: Boolean(row.must_change_password),
  };
}

function authenticationRequired(res) {
  res.clearCookie(COOKIE_NAME, cookieOptions);

  return res.status(401).json({
    status: "error",
    message: "Please log in.",
  });
}

function invalidLogin(res) {
  return res.status(401).json({
    status: "error",
    message: "Incorrect username or password, or the account is disabled.",
  });
}

function serverError(res, error) {
  // Do not log the request body, cookies, tokens, or password hashes.
  console.error("IBMS authentication error:", error.code || error.name);

  return res.status(500).json({
    status: "error",
    message: "IBMS could not complete the request. Please try again.",
  });
}

// The existing frontend uses the Vite /api proxy. Browser writes must
// come from its configured origin. Postman and PowerShell can omit Origin.
const frontendOrigin = new URL(
  process.env.FRONTEND_URL || "http://localhost:5173",
).origin;

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (
    req.method === "POST" &&
    req.headers.origin &&
    req.headers.origin !== frontendOrigin
  ) {
    return res.status(403).json({
      status: "error",
      message: "This request did not come from the configured IBMS frontend.",
    });
  }

  return next();
});

// Reuse this middleware later when protecting the stock and admin routes.
// It reads the user's current role and active status on every request.
export async function requireAuth(req, res, next) {
  const token = readSessionToken(req);
  if (!token) return authenticationRequired(res);

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("tokenHash", sql.Binary(32), hashToken(token)).query(`
        SELECT
          u.user_id,
          u.username,
          u.role_code,
          u.is_main_admin,
          u.must_change_password,
          s.expires_at_utc
        FROM dbo.ibms_sessions AS s
        JOIN dbo.ibms_users AS u ON u.user_id = s.user_id
        WHERE s.token_hash = @tokenHash
          AND s.revoked_at_utc IS NULL
          AND s.expires_at_utc > SYSUTCDATETIME()
          AND u.is_active = 1;
      `);

    const row = result.recordset[0];
    if (!row) return authenticationRequired(res);

    req.user = publicUser(row);
    req.authExpiresAt = row.expires_at_utc;
  } catch (error) {
    return serverError(res, error);
  }

  return next();
}

// POST /api/auth/login
// Body: { "username": "...", "password": "..." }
router.post("/login", loginLimiter, async (req, res) => {
  if (!req.is("application/json")) {
    return res.status(415).json({
      status: "error",
      message: "Send the login details as JSON.",
    });
  }

  const username =
    typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = req.body?.password;

  if (
    !username ||
    username.length > 64 ||
    typeof password !== "string" ||
    password.length === 0 ||
    Buffer.byteLength(password, "utf8") > 72
  ) {
    return invalidLogin(res);
  }

  try {
    const pool = await connectDB();

    const lookup = await pool
      .request()
      .input("username", sql.NVarChar(64), username).query(`
        SELECT user_id, password_hash, is_active
        FROM dbo.ibms_users
        WHERE username = @username;
      `);

    const account = lookup.recordset[0];

    const passwordMatches = await bcrypt.compare(
      password,
      account?.password_hash || dummyPasswordHash,
    );

    if (!account || !account.is_active || !passwordMatches) {
      return invalidLogin(res);
    }

    const token = randomBytes(32).toString("hex");
    const previousToken = readSessionToken(req);

    const result = await pool
      .request()
      .input("userId", sql.Int, account.user_id)
      .input("verifiedHash", sql.VarChar(255), account.password_hash)
      .input("tokenHash", sql.Binary(32), hashToken(token))
      .input(
        "previousTokenHash",
        sql.Binary(32),
        previousToken ? hashToken(previousToken) : null,
      )
      .input("sessionHours", sql.Int, SESSION_HOURS).query(`
        SET NOCOUNT ON;
        SET XACT_ABORT ON;

        BEGIN TRY
          BEGIN TRANSACTION;

          -- Recheck the account under lock in case an admin disabled
          -- it or reset its password while bcrypt was running.
          IF NOT EXISTS (
            SELECT 1
            FROM dbo.ibms_users WITH (UPDLOCK, HOLDLOCK)
            WHERE user_id = @userId
              AND is_active = 1
              AND password_hash COLLATE Latin1_General_100_BIN2 = @verifiedHash
          )
          BEGIN
            ROLLBACK TRANSACTION;
            RETURN;
          END;

          DECLARE @now datetime2(3) = SYSUTCDATETIME();
          DECLARE @expires datetime2(3) = DATEADD(hour, @sessionHours, @now);

          -- A new login replaces the previous session in this browser.
          IF @previousTokenHash IS NOT NULL
          BEGIN
            UPDATE dbo.ibms_sessions
            SET revoked_at_utc = @now
            WHERE token_hash = @previousTokenHash
              AND revoked_at_utc IS NULL;
          END;

          INSERT INTO dbo.ibms_sessions (
            user_id, token_hash, created_at_utc, expires_at_utc
          )
          VALUES (@userId, @tokenHash, @now, @expires);

          INSERT INTO dbo.ibms_activity_history (
            actor_user_id, action_code
          )
          VALUES (@userId, 'LOGIN');

          SELECT
            user_id,
            username,
            role_code,
            is_main_admin,
            must_change_password,
            @expires AS expires_at_utc
          FROM dbo.ibms_users
          WHERE user_id = @userId;

          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;
      `);

    const row = result.recordset?.[0];
    if (!row) return invalidLogin(res);

    res.cookie(COOKIE_NAME, token, {
      ...cookieOptions,
      maxAge: SESSION_MS,
    });

    return res.json({
      status: "success",
      user: publicUser(row),
      expiresAt: row.expires_at_utc,
    });
  } catch (error) {
    return serverError(res, error);
  }
});

// GET /api/auth/session
router.get("/session", requireAuth, (req, res) => {
  return res.json({
    status: "success",
    user: req.user,
    expiresAt: req.authExpiresAt,
  });
});

// POST /api/auth/logout
// Safe to call again if the session has already ended.
router.post("/logout", async (req, res) => {
  const token = readSessionToken(req);

  try {
    if (token) {
      const pool = await connectDB();

      await pool.request().input("tokenHash", sql.Binary(32), hashToken(token))
        .query(`
          SET NOCOUNT ON;
          SET XACT_ABORT ON;

          BEGIN TRY
            BEGIN TRANSACTION;

            DECLARE @ended TABLE (user_id int);

            UPDATE dbo.ibms_sessions
            SET revoked_at_utc = SYSUTCDATETIME()
            OUTPUT inserted.user_id INTO @ended (user_id)
            WHERE token_hash = @tokenHash
              AND revoked_at_utc IS NULL;

            INSERT INTO dbo.ibms_activity_history (actor_user_id, action_code)
            SELECT user_id, 'LOGOUT'
            FROM @ended;

            COMMIT TRANSACTION;
          END TRY
          BEGIN CATCH
            IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
            THROW;
          END CATCH;
        `);
    }

    res.clearCookie(COOKIE_NAME, cookieOptions);

    return res.json({
      status: "success",
      message: "Logged out.",
    });
  } catch (error) {
    return serverError(res, error);
  }
});

export default router;

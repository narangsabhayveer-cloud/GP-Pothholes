// A Hole Lot Cleaner - server

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || "AHOLELOTCLEANER123";
const DATABASE_URL = process.env.DATABASE_URL;

const STATUSES = ["Reported", "Under review", "Team assigned", "Repaired"];
const SEVERITIES = ["Small", "Medium", "Large / dangerous"];

/* ------------------------------------------------------------------
   IST DATE HELPER
------------------------------------------------------------------- */

function getISTDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value])
  );

  const date = new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day) + offsetDays
  ));

  return date.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------
   STORAGE
------------------------------------------------------------------- */

let db;

if (DATABASE_URL) {
  const { Pool } = require("pg");

  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes(".render.com")
      ? { rejectUnauthorized: false }
      : false,
  });

  db = {
    async setup() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS reports (
          id BIGINT PRIMARY KEY,
          before_photo TEXT NOT NULL,
          after_photo TEXT NOT NULL DEFAULT '',
          location TEXT NOT NULL,
          area TEXT NOT NULL DEFAULT '',
          severity TEXT NOT NULL DEFAULT 'Medium',
          details TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Reported',
          created TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);

      await pool.query(
        "ALTER TABLE reports ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT ''"
      );

      // Permanent visitor statistics table.
      // This is separate from the pothole reports table.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS daily_visits (
          visit_date DATE PRIMARY KEY,
          total_visits BIGINT NOT NULL DEFAULT 0
        )
      `);
    },

    async getAll() {
      const result = await pool.query(
        "SELECT * FROM reports ORDER BY id DESC"
      );

      return result.rows.map((row) => ({
        id: Number(row.id),
        before: row.before_photo,
        after: row.after_photo,
        location: row.location,
        area: row.area,
        phone: row.phone,
        severity: row.severity,
        details: row.details,
        status: row.status,
        created: row.created,
      }));
    },

    async add(r) {
      await pool.query(
        `INSERT INTO reports
        (id, before_photo, location, area, phone, severity, details, status, created)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          r.id,
          r.before,
          r.location,
          r.area,
          r.phone,
          r.severity,
          r.details,
          r.status,
          r.created,
        ]
      );
    },

    async update(id, status, after) {
      const result = await pool.query(
        `UPDATE reports
         SET status = COALESCE($1, status),
             after_photo = COALESCE($2, after_photo)
         WHERE id = $3`,
        [status, after, id]
      );

      return result.rowCount > 0;
    },

    async remove(id) {
      const result = await pool.query(
        "DELETE FROM reports WHERE id = $1",
        [id]
      );

      return result.rowCount > 0;
    },

    // Add one homepage visit and return the updated daily total.
    async incrementDailyVisitors(date) {
      const result = await pool.query(
        `INSERT INTO daily_visits (visit_date, total_visits)
         VALUES ($1, 1)
         ON CONFLICT (visit_date)
         DO UPDATE SET
           total_visits = daily_visits.total_visits + 1
         RETURNING total_visits`,
        [date]
      );

      return Number(result.rows[0].total_visits);
    },

    // Retrieve a day's saved visitor total.
    async getDailyVisitors(date) {
      const result = await pool.query(
        `SELECT total_visits
         FROM daily_visits
         WHERE visit_date = $1`,
        [date]
      );

      return Number(result.rows[0]?.total_visits || 0);
    },
  };
} else {
  // Fallback storage.
  // On Render, local files may be lost when the service restarts.
  const FILE = path.join(__dirname, "data", "reports.json");
  const VISITS_FILE = path.join(__dirname, "data", "visits.json");

  fs.mkdirSync(path.dirname(FILE), { recursive: true });

  const readList = () =>
    fs.existsSync(FILE)
      ? JSON.parse(fs.readFileSync(FILE, "utf8"))
      : [];

  const writeList = (list) =>
    fs.writeFileSync(FILE, JSON.stringify(list));

  const readVisits = () =>
    fs.existsSync(VISITS_FILE)
      ? JSON.parse(fs.readFileSync(VISITS_FILE, "utf8"))
      : {};

  const writeVisits = (visits) =>
    fs.writeFileSync(VISITS_FILE, JSON.stringify(visits));

  db = {
    async setup() {},

    async getAll() {
      return readList();
    },

    async add(r) {
      const list = readList();
      list.unshift(r);
      writeList(list);
    },

    async update(id, status, after) {
      const list = readList();
      const r = list.find((x) => x.id === id);

      if (!r) return false;

      if (status) r.status = status;
      if (after) r.after = after;

      writeList(list);
      return true;
    },

    async remove(id) {
      const list = readList();
      const remaining = list.filter((x) => x.id !== id);

      writeList(remaining);
      return remaining.length !== list.length;
    },

    async incrementDailyVisitors(date) {
      const visits = readVisits();

      visits[date] = Number(visits[date] || 0) + 1;

      writeVisits(visits);
      return visits[date];
    },

    async getDailyVisitors(date) {
      const visits = readVisits();
      return Number(visits[date] || 0);
    },
  };
}

/* ------------------------------------------------------------------
   DAILY VISITOR REPORT
------------------------------------------------------------------- */

function millisecondsUntilNextISTMidnight() {
  const now = new Date();

  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = Object.fromEntries(
    formatter.formatToParts(now).map((p) => [p.type, p.value])
  );

  const secondsPassed =
    Number(parts.hour) * 3600 +
    Number(parts.minute) * 60 +
    Number(parts.second);

  return (
    (86400 - secondsPassed) * 1000 -
    now.getMilliseconds()
  );
}

function scheduleDailyReport() {
  setTimeout(async () => {
    try {
      const yesterday = getISTDate(-1);
      const total = await db.getDailyVisitors(yesterday);

      console.log(
        `[DAILY REPORT] date=${yesterday} total_visits=${total}`
      );
    } catch (error) {
      console.error("Daily visitor report failed:", error.message);
    }

    scheduleDailyReport();
  }, millisecondsUntilNextISTMidnight());
}

/* ------------------------------------------------------------------
   HELPERS
------------------------------------------------------------------- */

function reply(res, code, data) {
  res.writeHead(code, {
    "Content-Type": "application/json",
  });

  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = "";

    req.on("data", (chunk) => {
      text += chunk;

      if (text.length > 12 * 1024 * 1024) {
        reject(new Error("Upload too large"));
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        resolve(JSON.parse(text || "{}"));
      } catch {
        reject(new Error("Bad request"));
      }
    });

    req.on("error", reject);
  });
}

const isAdmin = (req) =>
  req.headers["x-admin-pass"] === ADMIN_PASS;

const isImage = (text) =>
  typeof text === "string" && text.startsWith("data:image/");

const clean = (text, maxLength) =>
  String(text || "").trim().slice(0, maxLength);

const PAGES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/admin.html": "admin.html",
  "/style.css": "style.css",
  "/common.js": "common.js",
};

const FILE_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
};

/* ------------------------------------------------------------------
   THE SERVER
------------------------------------------------------------------- */

const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];

  // Count every homepage request, including refreshes.
  const isPageView =
    req.method === "GET" &&
    (url === "/" || url === "/index.html");

  try {
    // Save the visit in the database before serving the homepage.
    // A counting failure should not prevent the page from loading.
    if (isPageView) {
      try {
        const date = getISTDate();
        const total = await db.incrementDailyVisitors(date);

        console.log(
          `[VISIT] date=${date} total_visits=${total}`
        );
      } catch (error) {
        console.error(
          "Could not save visitor count:",
          error.message
        );
      }
    }

    // 1. Web pages
    if (req.method === "GET" && PAGES[url]) {
      const file = PAGES[url];

      res.writeHead(200, {
        "Content-Type": FILE_TYPES[path.extname(file)],
      });

      return res.end(
        fs.readFileSync(path.join(__dirname, file))
      );
    }

    // 2. Admin login check
    if (req.method === "POST" && url === "/api/login") {
      const body = await readBody(req);

      if (body.password === ADMIN_PASS) {
        return reply(res, 200, { ok: true });
      }

      return reply(res, 401, {
        error: "Incorrect passcode",
      });
    }

    // 3. Anyone can submit a pothole report
    if (req.method === "POST" && url === "/api/reports") {
      const body = await readBody(req);
      const phone = clean(body.phone, 20);

      if (!isImage(body.before)) {
        return reply(res, 400, {
          error: "A photo is required",
        });
      }

      if (!clean(body.location, 180)) {
        return reply(res, 400, {
          error: "Location is required",
        });
      }

      if (!/^[0-9 +()-]{7,20}$/.test(phone)) {
        return reply(res, 400, {
          error: "A valid phone number is required",
        });
      }

      const report = {
        id: Date.now(),
        before: body.before,
        after: "",
        location: clean(body.location, 180),
        area: clean(body.area, 100),
        phone,
        severity: SEVERITIES.includes(body.severity)
          ? body.severity
          : "Medium",
        details: clean(body.details, 800),
        status: "Reported",
        created: new Date().toISOString(),
      };

      await db.add(report);

      return reply(res, 201, {
        id: report.id,
      });
    }

    // Everything below this line is admin-only.
    const isReportsUrl =
      url === "/api/reports" ||
      /^\/api\/reports\/\d+$/.test(url);

    if (isReportsUrl && !isAdmin(req)) {
      return reply(res, 401, {
        error: "Not authorised",
      });
    }

    // 4. Admin: see all reports
    if (req.method === "GET" && url === "/api/reports") {
      return reply(res, 200, await db.getAll());
    }

    // 5. Admin: change status, add after photo, or delete
    const match = url.match(/^\/api\/reports\/(\d+)$/);

    if (match) {
      const id = Number(match[1]);

      if (req.method === "PATCH") {
        const body = await readBody(req);

        if (body.status && !STATUSES.includes(body.status)) {
          return reply(res, 400, {
            error: "Bad status",
          });
        }

        if (body.after && !isImage(body.after)) {
          return reply(res, 400, {
            error: "Bad image",
          });
        }

        const found = await db.update(
          id,
          body.status || null,
          body.after || null
        );

        return found
          ? reply(res, 200, { ok: true })
          : reply(res, 404, { error: "Report not found" });
      }

      if (req.method === "DELETE") {
        const found = await db.remove(id);

        return found
          ? reply(res, 200, { ok: true })
          : reply(res, 404, { error: "Report not found" });
      }
    }

    return reply(res, 404, {
      error: "Not found",
    });
  } catch (error) {
    console.error(error);

    if (!res.headersSent) {
      reply(res, 400, {
        error: error.message,
      });
    } else {
      res.end();
    }
  }
});

/* ------------------------------------------------------------------
   START SERVER
------------------------------------------------------------------- */

db.setup()
  .then(async () => {
    // Print today's saved count whenever the server starts.
    const today = getISTDate();
    const total = await db.getDailyVisitors(today);

    console.log(
      `[VISITOR SUMMARY] date=${today} total_visits=${total}`
    );

    scheduleDailyReport();

    server.listen(PORT, "0.0.0.0", () => {
      console.log(
        "A Hole Lot Cleaner is running on http://localhost:" + PORT
      );

      console.log(
        "Storage: " +
          (DATABASE_URL
            ? "Postgres"
            : "local file (data/reports.json)")
      );

      console.log(
        "Visitor storage: " +
          (DATABASE_URL ? "Postgres (persistent)" : "local file")
      );
    });
  })
  .catch((error) => {
    console.error("Could not start:", error.message);
    process.exit(1);
  });

 

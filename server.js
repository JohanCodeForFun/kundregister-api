const express = require("express");
const { Pool } = require("pg");
const fs = require("fs");
const YAML = require("yaml");
const { version } = require("./package.json");
const { SQSClient, SendMessageCommand } = require("@aws-sdk/client-sqs");

// All konfiguration kommer utifrån. Inget här vet var koden kör.
const PORT = Number(process.env.PORT ?? 3000);
const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME ?? "labdb",
    user: process.env.DB_USER ?? "labadmin",
    password: process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === "false" ? false : { rejectUnauthorized: false },
});

// Databasen startar om ibland. En vilande anslutning i poolen dör då med ett fel,
// och utan den här raden kraschar hela processen (Node: unhandled 'error' event).
pool.on("error", (err) => console.error("pool:", err.message));

// Kön är konfiguration. Saknas QUEUE_URL skickas inget, så imagen kör även i compose utan kö.
const sqs = new SQSClient({});
const QUEUE_URL = process.env.QUEUE_URL;

const app = express();
app.use(express.json());

// En rad per anrop till stdout: metod, sökväg, status. CloudWatch i ECS, docker logs lokalt.
app.use((req, res, next) => {
    res.on("finish", () => console.log(`${req.method} ${req.path} ${res.statusCode}`));
    next();
});

// Ett id ur URL:en är alltid en sträng. Gör om det, och säg 400 om det inte går.
function parseId(req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ error: `id must be a positive integer, got "${req.params.id}"` });
        return null;
    }
    return id;
}

// Svarar på "lever processen?", inte "mår databasen bra?". Varför: vecka 45.
app.get("/health", (req, res) => {
    res.json({ status: "nytt ok msg", version, commit: process.env.COMMIT });
});

app.get("/customers", async (req, res) => {
    const { rows } = await pool.query(
        "SELECT id, name, created_at FROM customers ORDER BY id"
    );
    res.json(rows);
});

app.get("/customers/:id", async (req, res) => {
    const id = parseId(req, res);
    if (id === null) return;
    const { rows } = await pool.query(
        "SELECT id, name, created_at FROM customers WHERE id = $1",
        [id]
    );
    if (rows.length === 0) {
        return res.status(404).json({ error: `customer ${id} not found` });
    }
    res.json(rows[0]);
});

app.post("/customers", async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) {
        return res.status(400).json({ error: "name is required" });
    }
    const { rows } = await pool.query(
        "INSERT INTO customers (name) VALUES ($1) RETURNING id, name, created_at",
        [name]
    );
    // Spara först, skicka sedan. Samma meddelande som i vecka 43 LAB 2.
    if (QUEUE_URL) {
        await sqs.send(
            new SendMessageCommand({
                QueueUrl: QUEUE_URL,
                MessageBody: JSON.stringify({
                    type: "CustomerCreated",
                    id: rows[0].id,
                    name: rows[0].name,
                    created_at: rows[0].created_at,
                }),
            })
        );
    }
    res.status(201).location(`/customers/${rows[0].id}`).json(rows[0]);
});

app.put("/customers/:id", async (req, res) => {
    const id = parseId(req, res);
    if (id === null) return;
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) {
        return res.status(400).json({ error: "name is required" });
    }
    const { rows } = await pool.query(
        "UPDATE customers SET name = $1 WHERE id = $2 RETURNING id, name, created_at",
        [name, id]
    );
    if (rows.length === 0) {
        return res.status(404).json({ error: `customer ${id} not found` });
    }
    res.json(rows[0]);
});

app.delete("/customers/:id", async (req, res) => {
    const id = parseId(req, res);
    if (id === null) return;
    const { rowCount } = await pool.query("DELETE FROM customers WHERE id = $1", [id]);
    if (rowCount === 0) {
        return res.status(404).json({ error: `customer ${id} not found` });
    }
    res.status(204).end();
});

// Gemensam felhanterare. Måste ha fyra parametrar för att Express ska känna igen den.
app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") {
        return res.status(400).json({ error: "body is not valid JSON" });
    }
    console.error(err);
    res.status(500).json({ error: "internal server error" });
});

const server = app.listen(PORT, () => console.log(`API ${version} lyssnar på port ${PORT}`));

// Containern får SIGTERM när den ska stoppas. Sluta ta emot, stäng poolen, avsluta.
process.on("SIGTERM", () => {
    console.log("SIGTERM: stänger");
    server.close(async () => {
        await pool.end();
        process.exit(0);
    });
});
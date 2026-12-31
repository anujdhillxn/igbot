import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import mongoose from "mongoose";
import accountsRouter from "./routes/account";
import agentsRouter from "./routes/agent";
import reviewRouter from "./routes/review";
import { startMonitorServer } from "./services/monitor";
import { fromOwnPages } from "./services/ownPages";
import { startSchedule } from "./services/schedule";
import { startQueue } from "./services/review/queue";
import { startNotes } from "./services/review/notes";
import { startLoginWatch } from "./services/handoff";
import { isManual, startAllAgents, stopAgent } from "./services/agent";

const app = express();
app.use((req, res, next) => {
    if (fromOwnPages(req)) next();
    else res.status(403).json({ message: "Refused: the request came from another website." });
});
app.use(express.json());
app.locals.agents = {};

// MongoDB holds only the account logins; everything else lives under media/.
mongoose.set("strictQuery", false);
mongoose
    .connect(process.env.DATABASE_URL || "mongodb://0.0.0.0:27017/instabotdb")
    .catch((err) => {
        console.error("Error connecting to DB:", err?.message || err);
        process.exit(1);
    });
mongoose.connection.on("error", (err) => console.error("DB error:", err?.message || err));
mongoose.connection.once("open", () => {
    console.log("Connected to Database");
    if (process.env.AUTO_START_AGENTS !== "false") {
        void startAllAgents(app.locals.agents).catch((e) => console.error("[agent] Auto-start failed:", e));
    }
});

app.use("/accounts", accountsRouter);
app.use("/agents", agentsRouter);
app.use("/review", reviewRouter);
// Review queue plus a live view of each account's browser.
app.get(["/monitor", "/monitor/:username"], (_req, res) =>
    res.sendFile(path.join(__dirname, "../src/public/monitor.html"))
);

const server = http.createServer(app);
startMonitorServer(server, app.locals.agents);
startSchedule(app.locals.agents);
startQueue(app.locals.agents);
startNotes();
startLoginWatch(app.locals.agents, isManual);

const port = Number(process.env.PORT || "5000");
const host = process.env.HOST || "127.0.0.1";
server.listen(port, host, () => console.log(`Server running on http://${host}:${port}`));

let shuttingDown = false;
const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down…`);
    server.close();
    await Promise.allSettled(Object.keys(app.locals.agents).map((u) => stopAgent(app.locals.agents, u)));
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

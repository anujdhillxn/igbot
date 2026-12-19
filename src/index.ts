import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import mongoose from "mongoose";
import accountsRouter from "./routes/account";
import agentsRouter from "./routes/agent";
import reviewRouter from "./routes/review";
import mobileRouter from "./routes/mobile";
import { startMonitorServer } from "./services/monitor";
import { startSchedule } from "./services/schedule";
import { startQueue } from "./services/review/queue";
import { startNotes } from "./services/review/notes";

const app = express();
app.use(express.json());
app.locals.agents = {};

// MongoDB holds only the account logins; everything else lives under media/.
mongoose.set("strictQuery", false);
mongoose.connect(process.env.DATABASE_URL || "mongodb://0.0.0.0:27017/instabotdb");
mongoose.connection.on("error", () => console.error("Error connecting to DB"));
mongoose.connection.once("open", () => console.log("Connected to Database"));

app.use("/accounts", accountsRouter);
app.use("/agents", agentsRouter);
app.use("/review", reviewRouter);
app.use("/mobile", mobileRouter);
// Review queue plus a live view of each account's browser.
app.get(["/monitor", "/monitor/:username"], (_req, res) =>
    res.sendFile(path.join(__dirname, "../src/public/monitor.html"))
);

const server = http.createServer(app);
startMonitorServer(server, app.locals.agents);
startSchedule(app.locals.agents);
startQueue(app.locals.agents);
startNotes();

const port = process.env.PORT || "5000";
server.listen(port, () => console.log(`Server running on port ${port}`));

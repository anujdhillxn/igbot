import { IncomingMessage } from "http";

/**
 * Whether a request is from igbot's own pages or a program (the phone app, curl), not another
 * website open in this computer's browser. Those reach a loopback server too, but the browser
 * says where they're from, and a page can't change that.
 */
export const fromOwnPages = ({ headers, method, socket }: IncomingMessage): boolean => {
    const own = ["127.0.0.1", "localhost"].map((name) => `${name}:${socket.localPort}`);
    // A site whose name was pointed at this computer still sends its own name.
    if (!own.includes(headers.host || "")) return false;
    if (headers.origin !== undefined) return own.some((host) => headers.origin === `http://${host}`);
    const site = headers["sec-fetch-site"];
    if (site === undefined || site === "same-origin" || site === "none") return true;
    // Following a link to igbot in a tab of its own, not in a frame.
    return method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";
};

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface TrashProfile { readonly profileId: string; readonly groupId: string }
export interface TrashRequest {
  readonly operation: "find" | "restore";
  readonly profileId: string;
  readonly groupId?: string;
  readonly page: number;
}
interface TrashResult { http: number; code: number; list?: TrashProfile[] }
const ID = /^[a-zA-Z0-9_-]{1,128}$/;

/** Runs in AdsPower's own logged-in renderer; credentials never leave it. */
export async function requestAdsPowerTrashInPage(input: TrashRequest): Promise<TrashResult> {
  // Keep this function self-contained: its source is sent to the renderer.
  const origins: Record<string, string> = {
    "https://app-global.adspower.net": "https://api-global.adspower.net",
    "https://app.adspower.com": "https://api.adspower.com",
    "https://app.adspower.net": "https://api.adspower.net",
  };
  const base = origins[location.origin];
  if (!base) throw new Error("ADSPOWER_TRASH_ORIGIN_INVALID");
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.profileId) ||
    !["find", "restore"].includes(input.operation) ||
    (input.operation === "restore" && !/^\d+$/.test(input.groupId ?? ""))) {
    throw new Error("ADSPOWER_TRASH_INPUT_INVALID");
  }
  const key = "LOCAL_KEY_IN_WEBSITE";
  const cookie = document.cookie.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${key}=`));
  const token = cookie ? decodeURIComponent(cookie.slice(key.length + 1)) : localStorage.getItem(key);
  if (!token) throw new Error("ADSPOWER_TRASH_LOGIN_REQUIRED");
  const now = Date.now();
  // The server handles its own 30-day retention. Widen timezone boundaries.
  const fields = new URLSearchParams({
    start_time: `${new Date(now - 31 * 86400_000).toISOString().slice(0, 10)} 00:00:00`,
    end_time: `${new Date(now + 86400_000).toISOString().slice(0, 10)} 23:59:59`,
  });
  const headers: Record<string, string> = { Cpl: token };
  let url = `${base}/fbcc/user/`;
  const options: RequestInit = { credentials: "include", headers, redirect: "error", signal: AbortSignal.timeout(15_000) };
  if (input.operation === "find") {
    fields.set("fbcc_user_id", input.profileId);
    fields.set("page", String(input.page));
    fields.set("page_size", "50");
    url += `get-user-del-list?${fields}`;
  } else {
    fields.set("ids", input.profileId);
    fields.set("move_batch_id", input.groupId!);
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    options.method = "POST";
    options.body = fields.toString();
    url += "recovery-user";
  }
  const response = await fetch(url, options);
  const data = await response.json();
  if (!data || typeof data !== "object" || !Number.isInteger(data.code)) {
    throw new Error("ADSPOWER_TRASH_RESPONSE_INVALID");
  }
  const list: TrashProfile[] = [];
  if (input.operation === "find" && data.code === 0) {
    if (!Array.isArray(data.data?.list)) throw new Error("ADSPOWER_TRASH_RESPONSE_INVALID");
    for (const row of data.data.list) {
      if (!row || typeof row.fbcc_user_id !== "string" || typeof row.batch_id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(row.fbcc_user_id) || !/^\d+$/.test(row.batch_id)) {
        throw new Error("ADSPOWER_TRASH_RESPONSE_INVALID");
      }
      list.push({ profileId: row.fbcc_user_id, groupId: row.batch_id });
    }
  }
  // Do not return cookies, account information, proxy credentials or raw errors.
  return {
    http: response.status,
    code: data.code,
    ...(input.operation === "find" && data.code === 0 ? { list } : {}),
  };
}

export class AdsPowerTrashClient {
  readonly #evaluate: (input: TrashRequest) => Promise<unknown>;
  constructor(options: { evaluate?: (input: TrashRequest) => Promise<unknown> } = {}) {
    this.#evaluate = options.evaluate ?? evaluateInAdsPower;
  }
  async findTrashedProfile(profileId: string): Promise<TrashProfile | null> {
    if (!ID.test(profileId)) throw new Error("ADSPOWER_TRASH_INPUT_INVALID");
    const seen = new Set<string>();
    for (let page = 1; page <= 100; page++) {
      const result = checkedResult(await this.#evaluate({ operation: "find", profileId, page }));
      if (!Array.isArray(result.list)) throw new Error("ADSPOWER_TRASH_RESPONSE_INVALID");
      for (const row of result.list) {
        if (!row || typeof row.profileId !== "string" || typeof row.groupId !== "string" ||
          !ID.test(row.profileId) || !/^\d+$/.test(row.groupId) || seen.has(row.profileId)) {
          throw new Error("ADSPOWER_TRASH_RESPONSE_INVALID");
        }
        seen.add(row.profileId);
      }
      const match = result.list.find((row) => row.profileId === profileId);
      if (match) return { profileId, groupId: match.groupId };
      if (result.list.length < 50) return null;
    }
    throw new Error("ADSPOWER_TRASH_PAGINATION_INVALID");
  }
  async restoreProfile(profileId: string, groupId: string): Promise<void> {
    if (!ID.test(profileId) || !/^\d+$/.test(groupId)) throw new Error("ADSPOWER_TRASH_INPUT_INVALID");
    checkedResult(await this.#evaluate({ operation: "restore", profileId, groupId, page: 1 }));
  }
}

function checkedResult(value: unknown): TrashResult {
  if (!value || typeof value !== "object") throw new Error("ADSPOWER_TRASH_RESPONSE_INVALID");
  const result = value as TrashResult;
  if (result.http !== 200 || result.code !== 0) {
    throw new Error(result.code === 1001 ? "ADSPOWER_TRASH_LOGIN_REQUIRED" : "ADSPOWER_TRASH_REQUEST_FAILED");
  }
  return result;
}

/** One short-lived, loopback-only connection per operation. No browser launch or close. */
async function evaluateInAdsPower(input: TrashRequest): Promise<unknown> {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE");
  let port: number;
  try {
    const marker = await readFile(join(appData, "adspower_global", "DevToolsActivePort"), "utf8");
    port = Number(marker.split(/\r?\n/)[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
  } catch { throw new Error("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE"); }
  const base = `http://127.0.0.1:${port}`;
  let targets: unknown;
  try {
    const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(5_000), redirect: "error" });
    if (!response.ok) throw new Error();
    targets = await response.json();
  } catch { throw new Error("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE"); }
  if (!Array.isArray(targets)) throw new Error("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE");
  const matches = targets.filter((t) => t.type === "page" && typeof t.url === "string" &&
    /^https:\/\/(app-global\.adspower\.net|app\.adspower\.com|app\.adspower\.net)\//.test(t.url));
  if (matches.length !== 1) throw new Error("ADSPOWER_TRASH_PAGE_UNAVAILABLE");
  const target = matches[0];
  let socketUrl: URL;
  try { socketUrl = new URL(target.webSocketDebuggerUrl); }
  catch { throw new Error("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE"); }
  if (socketUrl.protocol !== "ws:" || socketUrl.hostname !== "127.0.0.1" ||
    socketUrl.port !== String(port) || socketUrl.username || socketUrl.password ||
    !/^\/devtools\/page\/[a-zA-Z0-9-]+$/.test(socketUrl.pathname) || socketUrl.search || socketUrl.hash) {
    throw new Error("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE");
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(socketUrl);
    let settled = false;
    const finish = (error: string | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(new Error(error)); else resolve(value);
    };
    const timer = setTimeout(() => finish("ADSPOWER_TRASH_TIMEOUT"), 20_000);
    socket.addEventListener("error", () => finish("ADSPOWER_TRASH_BRIDGE_UNAVAILABLE"));
    socket.addEventListener("close", () => finish("ADSPOWER_TRASH_BRIDGE_CLOSED"));
    socket.addEventListener("open", () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
      expression: `(${requestAdsPowerTrashInPage.toString()})(${JSON.stringify(input)})`,
      awaitPromise: true, returnByValue: true,
    } })));
    socket.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id !== 1) return;
        if (message.error || message.result?.exceptionDetails) return finish("ADSPOWER_TRASH_EXECUTION_FAILED");
        finish(null, message.result?.result?.value);
      } catch { finish("ADSPOWER_TRASH_RESPONSE_INVALID"); }
    });
  });
}

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { loadObserveRows, loadProposal, summarize } from "./observe.js";

/**
 * 只读的管理后台接口。
 * 暴露的都是 keeper 采集到的观测数据与建议方案，不包含任何写链能力。
 * 想执行建议，需要人工确认后改变 KEEPER_MODE 或手动发交易。
 */
const OBSERVE_FILE = process.env.OBSERVE_FILE ?? ".keeper-state.json.observe.jsonl";
const PROPOSAL_FILE = process.env.PROPOSAL_FILE ?? ".keeper-state.json.proposal.json";
/** 多金库时用逗号分隔，一次把几个 keeper 的采集结果读进来 */
const OBSERVE_FILES = (process.env.OBSERVE_FILES ?? OBSERVE_FILE)
  .split(",")
  .map((file) => file.trim())
  .filter(Boolean);
const PROPOSAL_FILES = (process.env.PROPOSAL_FILES ?? PROPOSAL_FILE)
  .split(",")
  .map((file) => file.trim())
  .filter(Boolean);
const PORT = Number(process.env.ADMIN_PORT ?? 8787);
const HOST = process.env.ADMIN_HOST ?? "127.0.0.1";
const ALLOW_ORIGIN = process.env.ADMIN_ORIGIN ?? "*";

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": ALLOW_ORIGIN,
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,OPTIONS",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

async function readAllRows() {
  const batches = await Promise.all(OBSERVE_FILES.map((file) => loadObserveRows(file).catch(() => [])));
  return batches
    .flat()
    .sort((a, b) => a.ts - b.ts);
}

async function readAnyProposal() {
  const proposals = await Promise.all(PROPOSAL_FILES.map((file) => loadProposal(file).catch(() => undefined)));
  const live = proposals.filter((item): item is NonNullable<typeof item> => item !== undefined);
  live.sort((a, b) => b.ts - a.ts);
  return live[0];
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === "OPTIONS") {
    json(res, 204, {});
    return;
  }
  if (req.method !== "GET") {
    json(res, 405, { error: "read-only API" });
    return;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  switch (url.pathname) {
    case "/api/health":
      json(res, 200, { ok: true, observe: OBSERVE_FILES, proposal: PROPOSAL_FILES });
      return;

    case "/api/observe": {
      const limit = intParam(url, "limit", 240);
      const rows = await readAllRows();
      const vault = url.searchParams.get("vault")?.toLowerCase();
      const filtered = vault ? rows.filter((row) => row.vault === vault) : rows;
      json(res, 200, { total: filtered.length, rows: filtered.slice(-limit) });
      return;
    }

    case "/api/summary": {
      const limit = intParam(url, "limit", 2_000);
      const rows = await readAllRows();
      const vault = url.searchParams.get("vault")?.toLowerCase();
      const filtered = vault ? rows.filter((row) => row.vault === vault) : rows;
      json(res, 200, summarize(filtered.slice(-limit)));
      return;
    }

    case "/api/proposal": {
      const proposal = await readAnyProposal();
      json(res, 200, proposal ?? { version: 1, empty: true });
      return;
    }

    default:
      json(res, 404, { error: "not found", paths: ["/api/health", "/api/observe", "/api/summary", "/api/proposal"] });
  }
}

export function startAdminServer(): void {
  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      json(res, 500, { error: String(error).slice(0, 200) });
    });
  });
  // 端口被占（例如还有一个残留 keeper）不应该让采集进程一起挂掉
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.log(`AGIC 观测后台 | 端口 ${PORT} 已被占用，本进程不提供后台接口（设 ADMIN=0 可关闭此提示）`);
    } else {
      console.log(`AGIC 观测后台启动失败: ${error.message}`);
    }
  });
  server.listen(PORT, HOST, () => {
    console.log(`AGIC 观测后台 | http://${HOST}:${PORT}/api/summary`);
  });
}

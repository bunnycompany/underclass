import net from "node:net";

export interface HerdrConfig {
  socketEndpoint: string;
  paneId: string;
}

let reportSeq = Date.now() * 1000;

function nextSeq(): number {
  reportSeq += 1;
  return reportSeq;
}

export function getHerdrConfig(): HerdrConfig | null {
  if (process.env.HERDR_ENV !== "1") return null;
  const socketPath = process.env.HERDR_SOCKET_PATH;
  const paneId = process.env.HERDR_PANE_ID;
  if (!socketPath || !paneId) return null;

  const socketEndpoint =
    process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
  return { socketEndpoint, paneId };
}

export function sendHerdrRequest(
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 500,
): Promise<boolean> {
  const config = getHerdrConfig();
  if (!config) return Promise.resolve(false);

  return new Promise((resolve) => {
    let resolved = false;
    let timeout: NodeJS.Timeout | undefined;
    const finish = (val: boolean) => {
      if (resolved) return;
      resolved = true;
      if (timeout) clearTimeout(timeout);
      client.destroy();
      resolve(val);
    };

    timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref?.();

    let client: net.Socket;
    try {
      client = net.createConnection(config.socketEndpoint);
    } catch {
      finish(false);
      return;
    }

    client.on("error", () => finish(false));
    client.on("connect", () => {
      const payload = {
        id: `herdr:under:${Date.now()}:${Math.random().toString(36).slice(2)}`,
        method,
        params,
      };
      try {
        client.write(JSON.stringify(payload) + "\n");
      } catch {
        finish(false);
      }
    });
    client.on("data", () => finish(true));
  });
}

export async function reportHerdrSession(
  agentName: string,
  sessionId?: string,
  sessionPath?: string,
): Promise<void> {
  const config = getHerdrConfig();
  if (!config) return;

  const params: Record<string, unknown> = {
    pane_id: config.paneId,
    source: "herdr:under",
    agent: agentName,
    seq: nextSeq(),
  };
  if (sessionId) {
    params.agent_session_id = sessionId;
  }
  if (sessionPath) {
    params.agent_session_path = sessionPath;
  }

  await sendHerdrRequest("pane.report_agent_session", params);
}

export async function reportHerdrState(
  agentName: string,
  state: "idle" | "working" | "blocked" | "unknown",
  message?: string,
  sessionId?: string,
  sessionPath?: string,
): Promise<void> {
  const config = getHerdrConfig();
  if (!config) return;

  const params: Record<string, unknown> = {
    pane_id: config.paneId,
    source: "herdr:under",
    agent: agentName,
    state,
    seq: nextSeq(),
  };
  if (message) {
    params.message = message;
  }
  if (sessionId) {
    params.agent_session_id = sessionId;
  }
  if (sessionPath) {
    params.agent_session_path = sessionPath;
  }

  await sendHerdrRequest("pane.report_agent", params);
}

export async function releaseHerdrAgent(agentName: string): Promise<void> {
  const config = getHerdrConfig();
  if (!config) return;

  await sendHerdrRequest("pane.release_agent", {
    pane_id: config.paneId,
    source: "herdr:under",
    agent: agentName,
    seq: nextSeq(),
  });
}

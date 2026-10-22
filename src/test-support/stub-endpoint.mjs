/**
 * A stub OpenAI-compatible endpoint that records what `under` actually sends.
 *
 * Six independent verification agents each hand-rolled a copy of this during
 * the 2026-08-07 findings audit, because it is the only way to assert on the
 * WIRE — and the wire is where this repo's worst bug class lives. The unit
 * tests for `ea14e81`'s context guard all passed while the shipped default put
 * `max_completion_tokens: 151` on the wire, because no unit test can know what
 * the tool schemas cost; a captured request body knows.
 *
 * Serves:
 *   GET  /v1/models        -> { data: [{ id }] }                (discovery)
 *   GET  /api/v0/models    -> { data: [{ id, loaded_context_length }] }
 *                             (the LM-Studio-shaped probe `under` uses to learn
 *                              the SERVED context; this is how a test declares
 *                              the window it wants the run to believe)
 *   POST /v1/chat/completions -> SSE stream or JSON, per the request's `stream`
 *
 * Knobs (all per-instance):
 *   contextLength   what /api/v0/models declares
 *   replyText       assistant text to stream back
 *   includeUsage    false = omit usage entirely (the A1 disarm shape)
 *   usage           { prompt_tokens, completion_tokens } when included
 *
 * Records: every completion request body in `requests`, plus a `modelsHits`
 * counter — so a test can assert a refusal happened BEFORE any request.
 */
import { createServer } from "node:http";

export async function startStubEndpoint(opts = {}) {
  const {
    modelId = "stub-model",
    contextLength = 32768,
    replyText = "done.",
    includeUsage = true,
    usage = { prompt_tokens: 4000, completion_tokens: 40 },
  } = opts;

  const state = { requests: [], modelsHits: 0 };

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        state.modelsHits++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: (opts.modelIds ?? [modelId]).map(id => ({ id, ...(opts.owner ? { owned_by: opts.owner } : {}) })) }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/api/v0/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: (opts.modelIds ?? [modelId]).map(id => ({ id, loaded_context_length: contextLength })) }));
        return;
      }
      if (req.method === "POST" && req.url?.includes("/chat/completions")) {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          /* recorded raw below either way */
        }
        state.requests.push(parsed);
        const reply = opts.replyForRequest?.(parsed, state.requests.length) ?? { content: replyText };
        if (reply.httpStatus) {
          res.writeHead(reply.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify(reply.errorBody ?? { error: { message: 'Provider returned error', code: reply.httpStatus } }));
          return;
        }
        const toolCalls = reply.toolCalls;
        const finishReason = toolCalls?.length ? "tool_calls" : "stop";

        if (parsed.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          const chunk = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
          const base = { id: "stub-1", object: "chat.completion.chunk", model: parsed.model, created: 0 };
          chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant" } }] });
          if (reply.content) chunk({ ...base, choices: [{ index: 0, delta: { content: reply.content } }] });
          if (toolCalls?.length) chunk({ ...base, choices: [{ index: 0, delta: {
            tool_calls: toolCalls.map((call, index) => ({ index, ...call })),
          } }] });
          // Deliberately leave an incomplete response open for hard-kill diagnostics tests.
          if (reply.stall) return;
          const finish = () => { chunk({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            ...(includeUsage ? { usage } : {}),
          });
          res.write("data: [DONE]\n\n");
          res.end();
          };
          if (reply.delayMs) {
            const timer = setTimeout(finish, reply.delayMs);
            res.once('close', () => clearTimeout(timer));
          } else finish();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "stub-1",
            object: "chat.completion",
            model: parsed.model,
            choices: [{ index: 0, message: { role: "assistant", content: reply.content ?? null,
              ...(toolCalls?.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finishReason }],
            ...(includeUsage ? { usage } : {}),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    state,
    close: () => new Promise((r) => server.close(r)),
  };
}

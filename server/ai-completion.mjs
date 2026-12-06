import { ApiError } from "./http.mjs";

const reasoningTokens = { none: 0, low: 4096, medium: 8192, high: 16_384, xhigh: 24_576, max: 32_768 };

function openaiRequest(connection, messages, options) {
  return {
    model: connection.model,
    input: messages.map(({ role, content }) => ({ role: role === "system" ? "developer" : role, content })),
    reasoning: { effort: connection.reasoningEffort },
    max_output_tokens: (options.maxTokens ?? 900) + reasoningTokens[connection.reasoningEffort],
    store: false,
    ...(options.json && { text: { format: { type: "json_object" } } })
  };
}

function deepseekRequest(connection, messages, options) {
  return {
    model: connection.model,
    messages,
    temperature: options.temperature ?? 0.2,
    max_tokens: options.maxTokens ?? 900,
    stream: false,
    ...(options.json && { response_format: { type: "json_object" } })
  };
}

function responseText(payload) {
  if (payload?.status !== "completed" || !Array.isArray(payload.output)) return "";
  return payload.output
    .filter(item => item?.type === "message" && item.role === "assistant" && Array.isArray(item.content))
    .flatMap(item => item.content)
    .filter(part => part?.type === "output_text" && typeof part.text === "string")
    .map(part => part.text)
    .join("");
}

export async function requestAiCompletion(connection, messages, options, transport) {
  const { apiKey, label } = connection;
  if (!apiKey) throw new ApiError(503, "NOT_CONFIGURED", "请在连接与设置中填写所选 AI 服务的 API Key。");

  const openai = connection.provider === "openai";
  const endpoint = connection.baseUrl + (openai ? "/responses" : "/chat/completions");
  const parameters = openai ? openaiRequest(connection, messages, options) : deepseekRequest(connection, messages, options);
  const wait = openai && connection.reasoningEffort !== "none"
    ? Math.max(options.timeout || 0, 120_000) : options.timeout || 35_000;
  const timeout = AbortSignal.timeout(wait);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response;
  try {
    response = await transport(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify(parameters),
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      signal
    });
  } catch {
    if (signal.aborted) throw new ApiError(504, "AI_TIMEOUT", label + " 响应超时，请稍后重试。");
    throw new ApiError(502, "AI_UNREACHABLE", "暂时无法连接 " + label + "。");
  }

  if (!response.ok) {
    // Upstream diagnostics can echo credentials or private message text.
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    const message = status === 401 ? label + " 未接受当前 API Key，请在设置中更换。"
      : openai && (status === 403 || status === 404) ? "ChatGPT 无法使用所选模型，请检查 API Key 权限或更换模型。"
      : label + " 请求失败（HTTP " + status + "）。";
    throw new ApiError(502, "AI_UPSTREAM_ERROR", message);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    if (signal.aborted) throw new ApiError(504, "AI_TIMEOUT", label + " 响应超时，请稍后重试。");
    throw new ApiError(502, "INVALID_AI_RESPONSE", label + " 返回了无法解析的内容，请重试。");
  }
  if (openai && payload?.status === "incomplete") {
    throw new ApiError(502, "INCOMPLETE_AI_RESPONSE", "ChatGPT 未完成输出，请重试。");
  }
  const content = openai ? responseText(payload) : payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new ApiError(502, "EMPTY_AI_RESPONSE", label + " 没有返回内容，请重试。");
  }
  if (!options.envelope) return content.trim();
  // Some workspace features also require proof that the provider finished its reply.
  return openai ? { choices: [{ finish_reason: "stop", message: { content } }] } : payload;
}

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { decryptCredential, encryptCredential } from "./credential-crypto.mjs";
import { ApiError, readJson, sendJson } from "./http.mjs";
import { serializeWrite, writePrivateJson } from "./private-json.mjs";

const levels = ["low", "medium", "high", "xhigh", "max"];
const legacyLevels = ["none", "low", "medium", "high", "xhigh"];
const openaiModels = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: levels },
  { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", efforts: levels },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: ["none", ...levels] },
  { id: "gpt-6-luna", label: "GPT-6 Luna", efforts: ["none", ...levels] },
  { id: "gpt-5.4", label: "GPT-5.4", efforts: legacyLevels },
  { id: "gpt-5.4-mini", label: "GPT-5.4 mini", efforts: legacyLevels }
];
const defaultModel = openaiModels[0].id;
const defaultEffort = "medium";
const modelById = new Map(openaiModels.map(model => [model.id, model]));

function createKeyStore(directory, provider, environmentKey, getKey) {
  // Keep the existing DeepSeek file and encryption format on upgrade.
  const file = join(directory, provider + "-key.json");
  let saved = "";
  let unreadable = false;

  function normalize(value) {
    const key = typeof value === "string" ? value.trim() : "";
    if (!/^[!-~]{1,512}$/.test(key)) {
      const code = provider === "deepseek" ? "INVALID_DEEPSEEK_KEY" : "INVALID_AI_KEY";
      throw new ApiError(400, code, "请输入有效的 API Key，密钥中不能有空格或换行。");
    }
    return key;
  }

  return {
    async load() {
      try {
        const envelope = JSON.parse(await readFile(file, "utf8"));
        saved = normalize(decryptCredential(envelope, await getKey()).apiKey);
      } catch (error) {
        unreadable = error.code !== "ENOENT";
      }
    },
    async save(value) {
      const key = normalize(value);
      await serializeWrite(file, async () => {
        await writePrivateJson(file, encryptCredential({ apiKey: key }, await getKey()));
        saved = key;
        unreadable = false;
      });
    },
    async remove() {
      await serializeWrite(file, async () => {
        await rm(file, { force: true });
        saved = "";
        unreadable = false;
      });
    },
    current: () => saved || environmentKey,
    details: () => ({ source: saved ? "settings" : environmentKey ? "environment" : null, unreadable })
  };
}

const invalid = message => new ApiError(400, "INVALID_AI_SETTINGS", message);
const wrongMethod = () => new ApiError(405, "METHOD_NOT_ALLOWED", "此接口不支持当前操作。");

export function createAiSettings({ directory, env, getKey, canEdit }) {
  const keys = {
    deepseek: createKeyStore(directory, "deepseek", env.DEEPSEEK_API_KEY, getKey),
    openai: createKeyStore(directory, "openai", env.OPENAI_API_KEY, getKey)
  };
  const deepseekModel = env.DEEPSEEK_MODEL || "deepseek-chat";
  const deepseekMock = env.DEEPSEEK_MOCK === "1";
  const openaiModel = modelById.has(env.OPENAI_MODEL) ? env.OPENAI_MODEL : defaultModel;
  const file = join(directory, "ai-settings.json");
  let selection = {
    provider: env.AI_PROVIDER === "openai" ? "openai" : "deepseek",
    openaiModel,
    reasoningEffort: modelById.get(openaiModel).efforts.includes(env.OPENAI_REASONING_EFFORT)
      ? env.OPENAI_REASONING_EFFORT : defaultEffort
  };

  function nextSelection(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length ||
        Object.keys(input).some(key => !Object.hasOwn(selection, key))) {
      throw invalid("请选择 AI 服务、模型或推理强度。");
    }
    const next = { ...selection, ...input };
    if (typeof next.provider !== "string" || !Object.hasOwn(keys, next.provider)) throw invalid("请选择 DeepSeek 或 ChatGPT。");
    const model = modelById.get(next.openaiModel);
    if (!model) throw invalid("请选择列表中的 ChatGPT 模型。");
    if (!model.efforts.includes(next.reasoningEffort)) {
      if (Object.hasOwn(input, "reasoningEffort")) throw invalid("该模型不支持所选的推理强度。");
      next.reasoningEffort = defaultEffort;
    }
    return next;
  }

  function status(provider = selection.provider) {
    const openai = provider === "openai";
    const mock = !openai && deepseekMock;
    return {
      provider,
      label: openai ? "ChatGPT" : "DeepSeek",
      configured: mock || Boolean(keys[provider].current()),
      model: openai ? selection.openaiModel : deepseekModel,
      reasoningEffort: openai ? selection.reasoningEffort : null,
      mock
    };
  }

  function snapshot() {
    const deepseek = status("deepseek"), openai = status("openai");
    const editable = canEdit();
    return {
      ai: selection.provider === "openai" ? openai : deepseek,
      aiConfig: {
        editable, openaiModels,
        providers: {
          deepseek: { ...deepseek, ...keys.deepseek.details() },
          openai: { ...openai, ...keys.openai.details() }
        }
      },
      deepseek: { configured: deepseek.configured, model: deepseek.model, mock: deepseek.mock },
      deepseekConfig: { ...keys.deepseek.details(), editable }
    };
  }

  return {
    async load() {
      await Promise.all(Object.values(keys).map(key => key.load()));
      try {
        selection = nextSelection(JSON.parse(await readFile(file, "utf8")));
      } catch {
        // A missing or obsolete settings file uses the deployment defaults.
      }
    },
    snapshot,
    connection() {
      const active = status();
      const baseUrl = active.provider === "openai"
        ? (env.OPENAI_BASE_URL || "https://api.openai.com/v1")
        : (env.DEEPSEEK_BASE_URL || "https://api.deepseek.com");
      return { ...active, baseUrl: baseUrl.replace(/\/+$/, ""), apiKey: keys[active.provider].current() };
    },
    async handle(req, res, path) {
      const endpoint = "/api/integrations/";
      const name = path.startsWith(endpoint) ? path.slice(endpoint.length) : "";
      if (name !== "ai" && !Object.hasOwn(keys, name)) return false;
      if (!canEdit()) {
        throw new ApiError(403, "AI_SETTINGS_FORBIDDEN", "请在本机或登录后的个人工作台中配置 AI。");
      }
      if (name === "ai") {
        if (req.method !== "PUT") throw wrongMethod();
        const input = await readJson(req, 4096);
        await serializeWrite(file, async () => {
          const next = nextSelection(input);
          await writePrivateJson(file, next);
          selection = next;
        });
      } else if (req.method === "PUT") {
        await keys[name].save((await readJson(req, 4096))?.apiKey);
      } else if (req.method === "DELETE") {
        await keys[name].remove();
      } else {
        throw wrongMethod();
      }
      sendJson(res, 200, snapshot());
      return true;
    }
  };
}

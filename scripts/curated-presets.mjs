/**
 * Orbis ships curated presets for reputable first-party model labs, major cloud
 * platforms, top global routers, and standard local inference runtimes only.
 * Commercial API resellers, affiliate/referral links, tool-bound wrappers, and
 * redundant sub-plan clones stay out (ADR-0105).
 */
const referral = /^(?:aff|ref|referrer|referral|rc|ic|ac|invite|invited_by|invitation|channel|track_id|cps_key|ytag)$|^utm_/iu;

/**
 * Explicit allowlist of recognized vendor presets -> canonical display name,
 * top-level UI group, vendor family identity, and variant label.
 *
 * Groups:
 * - "official": Global first-party model labs (Anthropic, OpenAI, Google, xAI, Mistral, Meta, Nous)
 * - "cn_official": Leading CN first-party model labs (DeepSeek, Kimi, Qwen, Volcengine, Zhipu, MiniMax, Tencent, Baidu, Xiaomi, StepFun)
 * - "cloud_router": Major cloud platforms & top inference routers (AWS Bedrock, Azure/Foundry, OpenRouter, SiliconFlow, NVIDIA, Groq, Cloudflare, Vercel)
 * - "local": Standard local inference servers (Ollama, LM Studio, vLLM, llama.cpp)
 */
const catalog = new Map([
  // Official & Global Labs
  ["Claude Official", { name: "Claude 官方订阅", group: "official", familyId: "anthropic", familyName: "Anthropic Claude", variantLabel: "官方订阅" }],
  ["Anthropic API", { name: "Anthropic Claude API", group: "official", familyId: "anthropic", familyName: "Anthropic Claude", variantLabel: "官方 API" }],
  ["OpenAI Official", { name: "OpenAI 官方登录", group: "official", familyId: "openai", familyName: "OpenAI", variantLabel: "ChatGPT 登录" }],
  ["OpenAI API", { name: "OpenAI 官方 API", group: "official", familyId: "openai", familyName: "OpenAI", variantLabel: "API Key" }],
  ["Google Gemini", { name: "Google Gemini", group: "official", familyId: "google", familyName: "Google Gemini", variantLabel: "官方 API" }],
  ["xAI (Grok)", { name: "xAI Grok", group: "official", familyId: "xai", familyName: "xAI Grok", variantLabel: "官方 API" }],
  ["Mistral AI", { name: "Mistral AI", group: "official", familyId: "mistral", familyName: "Mistral AI", variantLabel: "官方 API" }],
  ["Meta Model API", { name: "Meta Llama API", group: "official", familyId: "meta", familyName: "Meta Llama", variantLabel: "官方 API" }],
  ["Nous Research", { name: "Nous Research", group: "official", familyId: "nous", familyName: "Nous Research", variantLabel: "官方 API" }],

  // Leading CN Model Labs
  ["DeepSeek", { name: "DeepSeek", group: "cn_official", familyId: "deepseek", familyName: "DeepSeek 深度求索", variantLabel: "官方 API" }],
  ["Kimi", { name: "Kimi 国内 API", group: "cn_official", familyId: "kimi", familyName: "Kimi 月之暗面", variantLabel: "国内 API" }],
  ["Kimi For Coding", { name: "Kimi For Coding", group: "cn_official", familyId: "kimi", familyName: "Kimi 月之暗面", variantLabel: "Coding 套餐" }],
  ["Kimi Global", { name: "Kimi 国际 API", group: "cn_official", familyId: "kimi", familyName: "Kimi 月之暗面", variantLabel: "国际 API" }],
  ["Kimi For Coding Global", { name: "Kimi For Coding（国际）", group: "cn_official", familyId: "kimi", familyName: "Kimi 月之暗面", variantLabel: "Coding 国际" }],

  ["千问AI平台", { name: "阿里云百炼 · 千问", group: "cn_official", familyId: "qwen", familyName: "阿里云百炼 · 通义千问", variantLabel: "国内标准" }],
  ["千问AI平台 Coding Plan", { name: "阿里云百炼 Coding", group: "cn_official", familyId: "qwen", familyName: "阿里云百炼 · 通义千问", variantLabel: "Coding 套餐" }],
  ["千问AI平台 Token Plan", { name: "阿里云百炼 Token Plan", group: "cn_official", familyId: "qwen", familyName: "阿里云百炼 · 通义千问", variantLabel: "Token 套餐" }],
  ["QwenCloud", { name: "QwenCloud 国际", group: "cn_official", familyId: "qwen", familyName: "阿里云百炼 · 通义千问", variantLabel: "国际标准" }],
  ["QwenCloud For Coding", { name: "QwenCloud Coding（国际）", group: "cn_official", familyId: "qwen", familyName: "阿里云百炼 · 通义千问", variantLabel: "国际 Coding" }],

  ["Volcengine Doubao", { name: "火山方舟 · 豆包", group: "cn_official", familyId: "volcengine", familyName: "字节跳动火山方舟", variantLabel: "标准 API" }],
  ["火山 Coding Plan", { name: "火山方舟 Coding Plan", group: "cn_official", familyId: "volcengine", familyName: "字节跳动火山方舟", variantLabel: "Coding 套餐" }],
  ["火山 Agent Plan", { name: "火山方舟 Agent Plan", group: "cn_official", familyId: "volcengine", familyName: "字节跳动火山方舟", variantLabel: "Agent 套餐" }],
  ["火山Agentplan", { name: "火山方舟 Agent Plan", group: "cn_official", familyId: "volcengine", familyName: "字节跳动火山方舟", variantLabel: "Agent 套餐" }],
  ["BytePlus", { name: "字节跳动 BytePlus", group: "cn_official", familyId: "volcengine", familyName: "字节跳动火山方舟", variantLabel: "BytePlus 国际" }],
  ["字节跳动 BytePlus", { name: "字节跳动 BytePlus", group: "cn_official", familyId: "volcengine", familyName: "字节跳动火山方舟", variantLabel: "BytePlus 国际" }],

  ["Zhipu GLM", { name: "智谱 GLM", group: "cn_official", familyId: "zhipu", familyName: "智谱清言 GLM", variantLabel: "国内 BigModel" }],
  ["Zhipu GLM en", { name: "智谱 Z.ai（国际）", group: "cn_official", familyId: "zhipu", familyName: "智谱清言 GLM", variantLabel: "国际 Z.ai" }],

  ["MiniMax", { name: "MiniMax", group: "cn_official", familyId: "minimax", familyName: "MiniMax", variantLabel: "国内站" }],
  ["MiniMax en", { name: "MiniMax（国际）", group: "cn_official", familyId: "minimax", familyName: "MiniMax", variantLabel: "国际站" }],

  ["Tencent Hunyuan", { name: "腾讯混元 API", group: "cn_official", familyId: "tencent", familyName: "腾讯云混元 · TokenHub", variantLabel: "混元 API" }],
  ["Tencent TokenHub", { name: "腾讯云 TokenHub", group: "cn_official", familyId: "tencent", familyName: "腾讯云混元 · TokenHub", variantLabel: "TokenHub 国内" }],
  ["Tencent Token Plan", { name: "腾讯云 Token Plan", group: "cn_official", familyId: "tencent", familyName: "腾讯云混元 · TokenHub", variantLabel: "国内套餐" }],
  ["Tencent TokenHub (Intl)", { name: "腾讯云 TokenHub（国际）", group: "cn_official", familyId: "tencent", familyName: "腾讯云混元 · TokenHub", variantLabel: "TokenHub 国际" }],
  ["Tencent Token Plan (Intl)", { name: "腾讯云 Token Plan（国际）", group: "cn_official", familyId: "tencent", familyName: "腾讯云混元 · TokenHub", variantLabel: "国际套餐" }],

  ["Baidu Qianfan", { name: "百度智能云千帆", group: "cn_official", familyId: "baidu", familyName: "百度智能云千帆", variantLabel: "标准 API" }],
  ["Baidu Qianfan Coding Plan", { name: "百度千帆 Coding Plan", group: "cn_official", familyId: "baidu", familyName: "百度智能云千帆", variantLabel: "Coding 套餐" }],
  ["Baidu Qianfan Token Plan", { name: "百度千帆 Token Plan", group: "cn_official", familyId: "baidu", familyName: "百度智能云千帆", variantLabel: "Token 套餐" }],

  ["Xiaomi MiMo", { name: "小米 MiMo", group: "cn_official", familyId: "xiaomi", familyName: "小米 MiMo", variantLabel: "标准 API" }],
  ["Xiaomi MiMo Token Plan (China)", { name: "小米 MiMo Token Plan", group: "cn_official", familyId: "xiaomi", familyName: "小米 MiMo", variantLabel: "Token 套餐" }],

  ["StepFun API", { name: "阶跃星辰 API", group: "cn_official", familyId: "stepfun", familyName: "阶跃星辰 StepFun", variantLabel: "标准 API" }],
  ["StepFun", { name: "阶跃星辰 Step Plan", group: "cn_official", familyId: "stepfun", familyName: "阶跃星辰 StepFun", variantLabel: "Step 套餐" }],
  ["StepFun API en", { name: "阶跃星辰 API（国际）", group: "cn_official", familyId: "stepfun", familyName: "阶跃星辰 StepFun", variantLabel: "国际 API" }],
  ["StepFun en", { name: "阶跃星辰 Step Plan（国际）", group: "cn_official", familyId: "stepfun", familyName: "阶跃星辰 StepFun", variantLabel: "国际套餐" }],

  // Major Clouds & Top Inference Routers
  ["AWS Bedrock", { name: "AWS Bedrock", group: "cloud_router", familyId: "bedrock", familyName: "AWS Bedrock", variantLabel: "标准接入" }],
  ["AWS Bedrock (API Key)", { name: "AWS Bedrock（API Key）", group: "cloud_router", familyId: "bedrock", familyName: "AWS Bedrock", variantLabel: "API Key" }],
  ["AWS Bedrock (AKSK)", { name: "AWS Bedrock（AK/SK）", group: "cloud_router", familyId: "bedrock", familyName: "AWS Bedrock", variantLabel: "AK / SK" }],
  ["Azure OpenAI", { name: "Azure OpenAI", group: "cloud_router", familyId: "azure", familyName: "Microsoft Azure / Foundry", variantLabel: "Azure OpenAI" }],
  ["Microsoft Foundry", { name: "Microsoft AI Foundry", group: "cloud_router", familyId: "azure", familyName: "Microsoft Azure / Foundry", variantLabel: "AI Foundry" }],
  ["OpenRouter", { name: "OpenRouter", group: "cloud_router", familyId: "openrouter", familyName: "OpenRouter", variantLabel: "全球路由" }],
  ["SiliconFlow", { name: "硅基流动 SiliconFlow", group: "cloud_router", familyId: "siliconflow", familyName: "硅基流动 SiliconFlow", variantLabel: "国内站" }],
  ["SiliconFlow en", { name: "硅基流动（国际）", group: "cloud_router", familyId: "siliconflow", familyName: "硅基流动 SiliconFlow", variantLabel: "国际站" }],
  ["Nvidia", { name: "NVIDIA NIM", group: "cloud_router", familyId: "nvidia", familyName: "NVIDIA NIM", variantLabel: "Build API" }],
  ["NVIDIA NIM", { name: "NVIDIA NIM", group: "cloud_router", familyId: "nvidia", familyName: "NVIDIA NIM", variantLabel: "Build API" }],
  ["Groq", { name: "Groq", group: "cloud_router", familyId: "groq", familyName: "Groq", variantLabel: "高速推理" }],
  ["Cloudflare AI Gateway", { name: "Cloudflare AI Gateway", group: "cloud_router", familyId: "cloudflare", familyName: "Cloudflare AI Gateway", variantLabel: "网关路由" }],
  ["Vercel AI Gateway", { name: "Vercel AI Gateway", group: "cloud_router", familyId: "vercel", familyName: "Vercel AI Gateway", variantLabel: "网关路由" }],

  // Standard Local Runtimes
  ["Ollama", { name: "Ollama", group: "local", familyId: "ollama", familyName: "Ollama", variantLabel: "本机 11434" }],
  ["LM Studio", { name: "LM Studio", group: "local", familyId: "lmstudio", familyName: "LM Studio", variantLabel: "本机 1234" }],
  ["vLLM", { name: "vLLM", group: "local", familyId: "vllm", familyName: "vLLM", variantLabel: "本机 8000" }],
  ["llama.cpp", { name: "llama.cpp", group: "local", familyId: "llamacpp", familyName: "llama.cpp", variantLabel: "本机 8080" }],
]);

// Canonical lookup also accepts already-localized names so curatedPresets(curatedPresets(x)) is strictly idempotent.
for (const meta of [...catalog.values()]) {
  if (!catalog.has(meta.name)) catalog.set(meta.name, meta);
}

const codexReservedRewrites = new Map([
  ["openai", "openai-api"],
  ["ollama", "ollama-local"],
  ["lmstudio", "lmstudio-local"],
]);

function normalizeCodexToml(preset, meta) {
  if (preset.kind !== "codex" || meta.variantLabel === "ChatGPT 登录") return preset.config;
  const raw = preset.config?.config;
  if (typeof raw !== "string") return preset.config;
  let next = raw;
  for (const [reserved, target] of codexReservedRewrites) {
    next = next
      .replace(new RegExp(`^(\\s*model_provider\\s*=\\s*)"${reserved}"`, "mu"), `$1"${target}"`)
      .replace(new RegExp(`^(\\s*\\[model_providers\\.)(?:${reserved}|"${reserved}")(\\])`, "mu"), `$1${target}$2`);
  }
  return next === raw ? preset.config : { ...preset.config, config: next };
}

function cleanWebsiteUrl(websiteUrl) {
  if (typeof websiteUrl !== "string" || !websiteUrl) return websiteUrl;
  const url = URL.parse(websiteUrl);
  if (!url) return websiteUrl;
  const keys = [...url.searchParams.keys()].filter(key => referral.test(key));
  for (const key of keys) url.searchParams.delete(key);
  return keys.length ? url.toString() : websiteUrl;
}

export function curatedPresets(presets) {
  const seenPerKind = new Set();
  const output = [];
  for (const source of presets) {
    if (!source || source.requiresOAuth === true) continue;
    const meta = catalog.get(source.name);
    if (!meta) continue;
    const dedupeKey = `${source.kind ?? ""}:${meta.familyId}:${meta.variantLabel}`;
    if (seenPerKind.has(dedupeKey)) continue;
    seenPerKind.add(dedupeKey);
    const websiteUrl = cleanWebsiteUrl(source.websiteUrl);
    const config = normalizeCodexToml(source, meta);
    const category = meta.variantLabel === "ChatGPT 登录" || meta.variantLabel === "官方订阅" || source.name === "Nous Research"
      ? "official"
      : meta.group === "local" ? "local"
      : meta.group === "cn_official" ? "cn_official"
      : source.category === "cloud_provider" ? "cloud_provider" : "aggregator";
    output.push({
      ...source,
      name: meta.name,
      category,
      group: meta.group,
      familyId: meta.familyId,
      familyName: meta.familyName,
      variantLabel: meta.variantLabel,
      ...(websiteUrl !== undefined ? { websiteUrl } : {}),
      ...(config !== undefined ? { config } : {}),
    });
  }
  return output;
}

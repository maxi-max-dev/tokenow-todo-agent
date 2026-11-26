import OpenAI from "openai";

export const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  // 默认连 DeepSeek；DEEPSEEK_BASE_URL 可换成其他 OpenAI 兼容服务做本地测试。
  const baseURL = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com";
  return new OpenAI({ apiKey, baseURL });
}

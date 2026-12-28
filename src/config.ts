function env(name: string, fallback = ""): string {
  // allow "VALUE   # comment" style lines copied from .env.example
  return (process.env[name] ?? fallback).split(/\s+#/)[0].trim();
}

export const config = {
  port: Number(env("PORT", "3000")),
  token: env("WHATSAPP_ACCESS_TOKEN"),
  phoneNumberId: env("WHATSAPP_PHONE_NUMBER_ID"),
  wabaId: env("WHATSAPP_BUSINESS_ACCOUNT_ID"),
  publicUrl: env("PUBLIC_URL").replace(/\/+$/, ""),
  resendKey: env("RESEND_API_KEY"),
  mailFrom: env("MAIL_FROM"),
  verifyToken: env("WHATSAPP_VERIFY_TOKEN"),
  appSecret: env("META_APP_SECRET"),
  appId: env("META_APP_ID"),
  graphVersion: env("GRAPH_VERSION", "v21.0"),
  graphBase: env("GRAPH_BASE_URL", "https://graph.facebook.com").replace(/\/+$/, ""),
  adminUser: env("ADMIN_USER", "admin"),
  adminPassword: env("ADMIN_PASSWORD"),
  sessionSecret: env("SESSION_SECRET"),
  anthropicKey: env("ANTHROPIC_API_KEY"),
  anthropicBase: env("ANTHROPIC_BASE_URL", "https://api.anthropic.com").replace(/\/+$/, ""),
  r2Account: env("R2_ACCOUNT_ID"),
  r2Key: env("R2_ACCESS_KEY_ID"),
  r2Secret: env("R2_SECRET_ACCESS_KEY"),
  r2Bucket: env("R2_BUCKET"),
  r2Endpoint: env("R2_ENDPOINT"), // optional, for testing
  aiModel: env("AI_MODEL", "claude-haiku-5-5"),
  autoReply: env("AUTO_REPLY", "off") === "on",
};

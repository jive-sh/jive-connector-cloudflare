import { defineApp } from "convex/server";
import { v } from "convex/values";
import cloudflare from "jive-connector-cloudflare/convex.config.js";

const app = defineApp({
  env: { CONNECTION_KEY: v.optional(v.string()), CLOUDFLARE_API_URL: v.optional(v.string()) },
});
app.use(cloudflare, {
  env: { CONNECTION_KEY: app.env.CONNECTION_KEY, CLOUDFLARE_API_URL: app.env.CLOUDFLARE_API_URL },
});

export default app;

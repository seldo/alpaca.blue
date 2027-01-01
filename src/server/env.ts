import { config } from "dotenv";

// Load .env.local first (matching previous Next.js behavior), then .env.
config({ path: ".env.local" });
config();

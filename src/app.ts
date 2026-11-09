// Wires config, store, calendar and model from environment variables.
import { Agent } from "./agent.ts";
import { calendarFromEnv } from "./calendar/index.ts";
import { env, loadBusinessConfig } from "./config.ts";
import { providerFromEnv } from "./llm/index.ts";
import { Store } from "./store.ts";

export function createApp(log: (msg: string) => void = (m) => console.log(`[agent] ${m}`)): Agent {
  const config = loadBusinessConfig();
  const store = new Store(env("DATA_FILE", "./data/db.json"));
  const calendar = calendarFromEnv(config.timezone);
  const provider = providerFromEnv();
  log(`${config.name} · model ${provider.name}/${provider.model} · calendar ${calendar.name}`);
  return new Agent({ config, store, calendar, provider, log });
}

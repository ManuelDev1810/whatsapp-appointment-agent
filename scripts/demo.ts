// Runs a scripted customer conversation against the configured model and saves the
// transcript to demo/transcript.json. Use `npm run render` to turn it into a phone mockup.
//   LLM_PROVIDER=ollama npm run demo
//   npm run demo -- --en      (English customer, saved to demo/transcript-en.json)
import { mkdirSync, writeFileSync } from "node:fs";
import { Agent } from "../src/agent.ts";
import { LocalCalendar } from "../src/calendar/local.ts";
import { loadBusinessConfig } from "../src/config.ts";
import { providerFromEnv } from "../src/llm/index.ts";
import { Store } from "../src/store.ts";

const english = process.argv.includes("--en");
const script = english
  ? [
      "Hi! How much is a dental cleaning?",
      "Ok. Do you have anything next week in the afternoon?",
      "Thursday at 3 pm works for me",
      "Laura Mejía",
      "Yes, confirm it please",
      "Thanks! Is there parking?",
    ]
  : [
      "Hola buenas, cuánto cuesta una limpieza?",
      "Ok. Tienen algo la semana que viene en la tarde?",
      "El jueves a las 3 me sirve",
      "Laura Mejía",
      "Sí, confírmala",
      "Gracias! Y hay parqueo?",
    ];

const config = loadBusinessConfig();
const store = new Store(null);
const provider = providerFromEnv();
const agent = new Agent({ config, store, calendar: new LocalCalendar(), provider, log: (m) => console.error(`  · ${m}`) });
const customerId = "18095551234";

const transcript: { role: "user" | "assistant"; text: string }[] = [];
console.log(`\n${config.name} · ${provider.name}/${provider.model}\n`);
for (const line of script) {
  console.log(`\x1b[32mcliente>\x1b[0m ${line}`);
  transcript.push({ role: "user", text: line });
  const t0 = Date.now();
  const reply = await agent.handle(customerId, "whatsapp", line, { name: "Laura" });
  console.log(`\x1b[36masistente>\x1b[0m ${reply}   \x1b[2m(${((Date.now() - t0) / 1000).toFixed(1)}s)\x1b[0m\n`);
  transcript.push({ role: "assistant", text: reply });
}

mkdirSync("demo", { recursive: true });
const file = english ? "demo/transcript-en.json" : "demo/transcript.json";
const out = { business: config.name, model: `${provider.name}/${provider.model}`, lang: english ? "en" : "es", at: new Date().toISOString(), transcript, appointments: store.listAppointments({ customerId }) };
writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`saved ${file}`);
